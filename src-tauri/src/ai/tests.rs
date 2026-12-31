use super::failure::AiFailure;
use super::*;
use crate::test_support::{json_response, scripted_http_server, ThreadLogCapture};
use serde_json::json;
use std::io::{Read, Write};

const KEY: &str = "sk-ant-test-0000wxyz";
const MODEL: &str = "claude-sonnet-5-5";
const MODELS: &str = "GET /v1/models?limit=1";
const MESSAGES: &str = "POST /v1/messages";
const OPENAI_MODELS: &str = "GET /models";
const OPENAI_COMPLETIONS: &str = "POST /chat/completions";

fn redirect_response(location: &str) -> String {
    format!(
        "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
}

fn raw_response(status: u16, body: &str) -> String {
    format!(
        "HTTP/1.1 {status} Scripted\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

// The credential a connected session holds: provider, the base every request goes to, the
// model, and the key. Installed directly so a completion test needs no probe round trip.
fn install_credential(session: &AiSession, provider: &'static str, base: &str) {
    *lock_field(&session.credential) = Some(AiCredential {
        provider,
        base: base.to_string(),
        endpoint: Some(base.to_string()),
        model: MODEL.to_string(),
        key: KEY.to_string(),
    });
}

fn connected_session(provider: &'static str, base: &str) -> AiSession {
    let session = AiSession::default();
    install_credential(&session, provider, base);
    session
}

// The whole parameter list of a command that is handed an address and nothing else.
fn takes_only_an_endpoint(params: &str) -> bool {
    let params = params.trim();
    params.strip_suffix(',').unwrap_or(params).trim_end() == "endpoint: String"
}

// The byte guard: ai_connect and ai_local_models are the ONLY commands that name an
// endpoint, and ai_local_models takes nothing else, so it can be handed no key, body or
// session. No other command names a host, endpoint, URL, or base, so page JS has no
// argument through which to move a request off the connected host, and both provider hosts
// are literal constants in this file.
#[test]
fn no_command_takes_a_host_parameter_and_the_host_is_the_fixed_constant() {
    let source = include_str!("../ai.rs");
    let mut signatures = 0;
    let mut local_models = None;
    // The attribute on its own line, so this test's own string literal is not counted.
    for (i, _) in source.match_indices("#[tauri::command]\n") {
        let rest = &source[i..];
        let open = rest.find('(').expect("a command has a parameter list");
        let close = rest[open..]
            .find(')')
            .expect("a command parameter list closes");
        let name = rest[..open].rsplit("fn ").next().unwrap().trim();
        let list = &rest[open + 1..open + close];
        if name == "ai_local_models" {
            local_models = Some(list);
        }
        let params = list.to_ascii_lowercase();
        let allowed = if ["ai_connect", "ai_local_models"].contains(&name) {
            "endpoint"
        } else {
            ""
        };
        for forbidden in ["host", "endpoint", "url", "base"] {
            assert!(
                forbidden == allowed || !params.contains(forbidden),
                "command `{name}` parameters name `{forbidden}`: {params}"
            );
        }
        signatures += 1;
    }
    assert_eq!(signatures, 6, "the six commands");
    assert!(
        local_models.is_some_and(takes_only_an_endpoint),
        "ai_local_models takes exactly an endpoint: {local_models:?}"
    );
    // The same matcher tells the two signatures apart.
    assert!(takes_only_an_endpoint("endpoint: String"));
    assert!(!takes_only_an_endpoint("endpoint: String, key: String"));
    assert!(source.contains("\"https://api.anthropic.com\""));
    assert!(source.contains("\"https://api.openai.com/v1\""));
    // Every client this transport builds goes through ai_client_from, so a loopback base never
    // picks up an environment proxy: the shared `http_client` is not reachable from here.
    let production = source.split("#[cfg(test)]").next().unwrap();
    assert!(
        !production.contains("http_client("),
        "ai.rs builds its clients through ai_client_from"
    );
    assert_eq!(
        production.matches("ai_client(&base)?").count(),
        2,
        "connect and complete each build their client from the connected base"
    );
    assert_eq!(
        production
            .matches("ai_client_from(builder, &base)?")
            .count(),
        1,
        "discovery builds its client from the address it was given"
    );
}

// The endpoint rules in one table, mirroring valid_site's own table in jira/validate/tests.rs: https to
// anywhere, http only to this machine, and never a URL carrying credentials, a query, or a
// fragment. The Err is a kind and never quotes the input.
#[test]
fn endpoint_validation_mirrors_valid_site() {
    for (input, normalised) in [
        (
            "https://openrouter.ai/api/v1",
            "https://openrouter.ai/api/v1",
        ),
        ("https://api.example.com/", "https://api.example.com"),
        ("http://localhost:11434/v1", "http://localhost:11434/v1"),
        ("http://127.0.0.1:1234", "http://127.0.0.1:1234"),
        // The default port normalises away; 127.0.0.0/8 is all loopback.
        ("http://127.4.5.6:80", "http://127.4.5.6"),
        ("http://[::1]:11434", "http://[::1]:11434"),
    ] {
        assert_eq!(
            validate_endpoint(input),
            Ok(normalised.to_string()),
            "{input}"
        );
    }
    for bad in [
        "http://192.168.1.10:11434",          // a LAN host is not this machine
        "http://example.com",                 // plaintext to the internet
        "http://localhost.evil.com",          // suffix spoof
        "http://127.0.0.1.evil.com",          // suffix spoof
        "http://0.0.0.0:11434",               // routable, not loopback
        "ftp://x",                            // not an HTTP scheme at all
        "javascript://localhost/%0Aalert(1)", // a script scheme with a loopback-looking host
    ] {
        assert_eq!(
            validate_endpoint(bad).err(),
            Some(AiFailure::EndpointInsecure),
            "{bad}"
        );
    }
    for bad in [
        "localhost:11434", // no scheme, so no host
        "not a url",
        "https://", // empty host
        "https://ho st",
        "javascript:alert(1)", // a script scheme has no host
        "data:text/html,<script>alert(1)</script>", // a data URL has no host
        &"h".repeat(2049),     // over the length cap
    ] {
        assert_eq!(
            validate_endpoint(bad).err(),
            Some(AiFailure::EndpointMalformed),
            "{bad}"
        );
    }
    for bad in [
        "https://u:SYNTHETIC-CREDENTIAL@host", // credentials the transport would replay
        "https://host/v1?x=1",                 // a smuggled parameter
        "https://host/v1#f",                   // a fragment
    ] {
        assert_eq!(
            validate_endpoint(bad).err(),
            Some(AiFailure::EndpointExtra),
            "{bad}"
        );
    }
}

#[tokio::test]
async fn a_rejected_endpoint_never_reaches_the_wire() {
    let server = scripted_http_server(vec![(
        OPENAI_MODELS.to_string(),
        json_response(200, &json!({ "data": [] })),
    )]);
    let port = server.base.rsplit(':').next().unwrap();
    for (endpoint, kind) in [
        (format!("{}?x=1", server.base), AiFailure::EndpointExtra),
        (
            format!("javascript://127.0.0.1:{port}/"),
            AiFailure::EndpointInsecure,
        ),
        (
            format!("http://0.0.0.0:{port}"),
            AiFailure::EndpointInsecure,
        ),
    ] {
        let session = AiSession::default();
        let result = ai_connect_impl(
            &session,
            OPENAI_API_BASE,
            "openai",
            Some(&endpoint),
            "gpt-5",
            KEY,
        )
        .await;
        assert_eq!(result.err(), Some(kind), "{endpoint}");
        assert!(
            lock_field(&session.credential).is_none(),
            "{endpoint} installed a credential"
        );
    }
    assert!(server.request_lines().is_empty());
}

// A local model server (Ollama, LM Studio) is plain http on this machine: the endpoint is
// accepted, the probe and the completion both go to it on the OpenAI paths, and the status
// the page restores from carries the normalised endpoint and the model, never the key.
#[tokio::test]
async fn a_loopback_http_endpoint_connects_and_completes() {
    let answer = json!({ "choices": [{ "message": { "content": "ok" } }] });
    let server = scripted_http_server(vec![
        (
            OPENAI_MODELS.to_string(),
            json_response(200, &json!({ "data": [] })),
        ),
        (OPENAI_COMPLETIONS.to_string(), json_response(200, &answer)),
    ]);
    let session = AiSession::default();
    let info = ai_connect_impl(
        &session,
        OPENAI_API_BASE,
        "openai",
        Some(&server.base),
        "gpt-5",
        KEY,
    )
    .await
    .expect("a 200 probe connects");
    assert_eq!(info.endpoint.as_deref(), Some(server.base.as_str()));
    assert_eq!(info.model, "gpt-5");
    let result = ai_complete_impl(&session, "openai", &json!({ "model": "gpt-5" })).await;
    assert_eq!(result.ok(), Some(answer));
    assert_eq!(
        server.request_lines(),
        vec![OPENAI_MODELS.to_string(), OPENAI_COMPLETIONS.to_string()]
    );
    let status = serde_json::to_string(&ai_session_status_impl(&session)).unwrap();
    assert!(
        status.contains(&format!("\"endpoint\":\"{}\"", server.base)),
        "{status}"
    );
    assert!(status.contains("\"model\":\"gpt-5\""), "{status}");
    assert!(!status.contains(KEY), "status carries the key: {status}");
}

// Local is the OpenAI shape on this machine: the check and the completion go to the OpenAI paths,
// the key is optional, and the status the page restores from says `local`. Whatever program
// answers on that port is untrusted, so the check gives up on a model list over 1 MiB.
#[tokio::test]
async fn a_local_session_connects_completes_and_bounds_its_model_list() {
    let answer = json!({ "choices": [{ "message": { "content": "ok" } }] });
    let body = json!({
        "model": "qwen3:8b",
        "messages": [{ "role": "user", "content": "hi" }],
        "tools": [{ "type": "function", "function": { "name": "calculate", "parameters": { "type": "object" } } }],
    });
    for (key, auth) in [
        ("", &[][..]),
        ("local-key-0000", &["Bearer local-key-0000"][..]),
    ] {
        let server = scripted_http_server(vec![
            (
                "GET /v1/models".to_string(),
                json_response(200, &json!({ "data": [{ "id": "qwen3:8b" }] })),
            ),
            (
                "POST /v1/chat/completions".to_string(),
                json_response(200, &answer),
            ),
        ]);
        let endpoint = format!("{}/v1", server.base);
        let session = AiSession::default();
        let connected = ai_connect_impl(
            &session,
            ANTHROPIC_API_BASE,
            "local",
            Some(&endpoint),
            "qwen3:8b",
            key,
        )
        .await;
        if let Err(failure) = connected {
            panic!(
                "a local server connects, got {}",
                serde_json::to_string(&failure).unwrap()
            );
        }
        let status = serde_json::to_value(ai_session_status_impl(&session)).unwrap();
        assert_eq!(status["connected"], json!(true));
        assert_eq!(status["provider"], json!("local"));
        assert_eq!(status["endpoint"], json!(endpoint));
        assert_eq!(status["model"], json!("qwen3:8b"));

        let result = ai_complete_impl(&session, "local", &body).await;
        assert_eq!(result, Ok(answer.clone()));
        assert_eq!(
            server.request_lines(),
            vec!["GET /v1/models", "POST /v1/chat/completions"]
        );
        let raw = server.raw_requests();
        for request in &raw {
            let (head, _) = request.split_once("\r\n\r\n").unwrap();
            let authorization: Vec<&str> = head
                .lines()
                .filter_map(|line| line.split_once(':'))
                .filter(|(name, _)| name.eq_ignore_ascii_case("authorization"))
                .map(|(_, value)| value.trim())
                .collect();
            assert_eq!(authorization, auth, "{head}");
            let head = head.to_ascii_lowercase();
            assert!(!head.contains("x-api-key"), "{head}");
            assert!(!head.contains("anthropic-version"), "{head}");
        }
        let (_, sent) = raw[1].split_once("\r\n\r\n").unwrap();
        assert_eq!(serde_json::from_str::<Value>(sent).unwrap(), body);
    }

    // Valid JSON, so only its size can refuse it.
    let oversized = scripted_http_server(vec![(
        "GET /v1/models".to_string(),
        json_response(200, &json!({ "data": [{ "id": "m".repeat(1_048_577) }] })),
    )]);
    let session = AiSession::default();
    let wire = on_the_wire(
        ai_connect_impl(
            &session,
            ANTHROPIC_API_BASE,
            "local",
            Some(&format!("{}/v1", oversized.base)),
            "qwen3:8b",
            "",
        )
        .await,
    );
    assert_eq!(wire, "{\"kind\":\"bad-json\"}");
    assert_eq!(oversized.request_lines(), vec!["GET /v1/models"]);
    assert!(lock_field(&session.credential).is_none());
}

// Local means this machine for https too, lookalike hosts included, and it has no host of its own
// to fall back on: with no address it is refused rather than sent to the fixed base.
#[tokio::test]
async fn a_local_session_refuses_every_address_off_this_machine_before_any_request() {
    let fixed = scripted_http_server(vec![(
        "GET /".to_string(),
        json_response(200, &json!({ "data": [] })),
    )]);
    for (endpoint, kind) in [
        (Some("https://models.invalid/v1"), "endpoint-not-local"),
        (
            Some("https://localhost.models.invalid/v1"),
            "endpoint-not-local",
        ),
        (Some("http://models.invalid"), "endpoint-insecure"),
        (None, "endpoint-malformed"),
    ] {
        let session = AiSession::default();
        let wire = on_the_wire(
            ai_connect_impl(&session, &fixed.base, "local", endpoint, "qwen3:8b", KEY).await,
        );
        assert_eq!(wire, format!("{{\"kind\":\"{kind}\"}}"), "{endpoint:?}");
        assert!(
            lock_field(&session.credential).is_none(),
            "{endpoint:?} installed a credential"
        );
    }
    assert!(fixed.request_lines().is_empty());
}

// What the webview receives for a model list: the answer as the command serialises it.
fn listed<T: Serialize>(result: Result<T, AiFailure>) -> Value {
    match result {
        Ok(models) => serde_json::to_value(models).unwrap(),
        Err(failure) => panic!("expected a model list, got {failure}"),
    }
}

// Finding models sends the chosen server one bare read: no key, no body, and past any proxy the
// environment configures, injected here as in a_loopback_endpoint_bypasses_a_configured_proxy,
// whose control shows the injection is real. The log says it worked and never where.
#[tokio::test]
async fn local_model_discovery_sends_only_a_keyless_request_and_bypasses_a_proxy() {
    let proxy = scripted_http_server(vec![]);
    let server = scripted_http_server(vec![(
        "GET /v1/models".to_string(),
        json_response(
            200,
            &json!({ "data": [{ "id": "first-model" }, { "id": "second-model" }] }),
        ),
    )]);
    let endpoint = format!("{}/v1", server.base);
    let builder = http_client_builder().proxy(reqwest::Proxy::all(proxy.base.as_str()).unwrap());
    let capture = ThreadLogCapture::start();
    let found = listed(ai_local_models_impl(builder, &endpoint).await);
    assert_eq!(
        found,
        json!({ "models": ["first-model", "second-model"], "omitted": false })
    );
    assert_eq!(capture.lines(), vec!["ai local models: ok".to_string()]);
    assert_eq!(server.request_lines(), vec!["GET /v1/models"]);
    let raw = server.raw_requests();
    let (head, body) = raw[0].split_once("\r\n\r\n").unwrap();
    let head = head.to_ascii_lowercase();
    assert!(!head.contains("authorization"), "{head}");
    assert!(!head.contains("x-api-key"), "{head}");
    assert_eq!(body, "", "discovery sends no body");
    assert!(proxy.raw_requests().is_empty(), "nothing reached the proxy");
}

// Discovery keeps Local's own address rules, https and lookalike hosts included, and its log line
// names the refusal and never the host.
#[tokio::test]
async fn local_model_discovery_refuses_every_address_off_this_machine() {
    for (endpoint, kind) in [
        ("https://models.invalid/v1", "endpoint-not-local"),
        ("https://localhost.models.invalid/v1", "endpoint-not-local"),
        ("http://models.invalid", "endpoint-insecure"),
        ("", "endpoint-malformed"),
    ] {
        let capture = ThreadLogCapture::start();
        let wire = on_the_wire(ai_local_models_impl(http_client_builder(), endpoint).await);
        assert_eq!(wire, format!("{{\"kind\":\"{kind}\"}}"), "{endpoint}");
        let lines = capture.lines();
        assert_eq!(lines, vec![format!("ai local models: {kind}")]);
        assert!(lines.iter().all(|l| !l.contains("models.invalid")));
    }
}

// The command itself, not only its implementation: it hands the list back, and a server that
// answers with a redirect is reported rather than followed.
#[tokio::test]
async fn the_local_models_command_returns_the_list_and_never_follows_a_redirect() {
    let list = json_response(
        200,
        &json!({ "data": [{ "id": "qwen3:8b" }, { "id": "llama3.2:3b" }] }),
    );
    let server = scripted_http_server(vec![("GET /v1/models".to_string(), list.clone())]);
    let found = listed(ai_local_models(format!("{}/v1", server.base)).await);
    assert_eq!(
        found,
        json!({ "models": ["qwen3:8b", "llama3.2:3b"], "omitted": false })
    );

    // The second server would answer with a good list, so following the redirect would succeed.
    let elsewhere = scripted_http_server(vec![("GET /v1/models".to_string(), list)]);
    let redirecting = scripted_http_server(vec![(
        "GET /v1/models".to_string(),
        redirect_response(&format!("{}/v1/models", elsewhere.base)),
    )]);
    let wire = on_the_wire(ai_local_models(format!("{}/v1", redirecting.base)).await);
    assert_eq!(wire, "{\"kind\":\"http-status\",\"status\":302}");
    assert_eq!(redirecting.request_lines(), vec!["GET /v1/models"]);
    assert!(elsewhere.raw_requests().is_empty());
}

// A server that answers the model list with `sent`, then keeps the connection open and holds back
// `tail` until the returned sender sends. Dropping the sender ends the thread at any point, so a
// failed test leaves nothing running. The answer declares no length: only counting the bytes read
// can tell that it is too long. A connection asking for anything else is a local port probe.
fn withholding_server(sent: String, tail: &'static str) -> (String, std::sync::mpsc::Sender<()>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let (release, released) = std::sync::mpsc::channel();
    listener.set_nonblocking(true).unwrap();
    std::thread::spawn(move || loop {
        let Ok((mut socket, _)) = listener.accept() else {
            match released.recv_timeout(Duration::from_millis(5)) {
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                _ => return,
            }
        };
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut request = [0_u8; 1024];
        let read = socket.read(&mut request).unwrap_or(0);
        if !request[..read].starts_with(b"GET /v1/models ") {
            continue;
        }
        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n";
        let _ = socket.write_all(format!("{head}{sent}").as_bytes());
        let _ = released.recv();
        let _ = socket.write_all(tail.as_bytes());
        return;
    });
    (base, release)
}

// Discovery gives up on a list over 1 MiB while the server is still sending it. The list would be
// valid once finished, so only its size can refuse it, and waiting for the end would hang.
#[tokio::test]
async fn local_model_discovery_stops_reading_an_oversized_list() {
    let sent = format!("{{\"data\":[{}", "{\"id\":\"first-model\"},".repeat(50_000));
    let tail = "{\"id\":\"last-model\"}]}";
    assert!(sent.len() > 1_048_576, "the part sent is over 1 MiB");
    assert!(serde_json::from_str::<Value>(&format!("{sent}{tail}")).is_ok());
    let (base, release) = withholding_server(sent, tail);
    let endpoint = format!("{base}/v1");
    let result = tokio::time::timeout(
        Duration::from_secs(10),
        ai_local_models_impl(http_client_builder(), &endpoint),
    )
    .await
    .expect("discovery waited for the rest of an oversized list");
    assert_eq!(on_the_wire(result), "{\"kind\":\"bad-json\"}");
    // The server still holds the connection open, so the refusal was not a dropped connection.
    assert!(release.send(()).is_ok(), "the tail was still withheld");
}

// The list comes from whatever program answers on that port: names the app could not send are
// dropped and reported, a repeat is not a loss, and an answer that is no list is a failure.
#[test]
fn a_model_list_is_filtered_and_its_omissions_are_reported() {
    for not_a_list in [json!({}), json!({ "data": { "id": "first-model" } })] {
        assert_eq!(
            on_the_wire(local_model_list(&not_a_list)),
            "{\"kind\":\"bad-json\"}",
            "{not_a_list}"
        );
    }
    for empty in [json!({ "data": [] }), json!({ "data": null })] {
        assert_eq!(
            listed(local_model_list(&empty)),
            json!({ "models": [], "omitted": false }),
            "{empty}"
        );
    }
    let repeated = json!({ "data": [{ "id": "b" }, { "id": "a" }, { "id": "b" }] });
    assert_eq!(
        listed(local_model_list(&repeated)),
        json!({ "models": ["b", "a"], "omitted": false })
    );

    let names: Vec<String> = (1..=201).map(|n| format!("model-{n}")).collect();
    let entries: Vec<Value> = names.iter().map(|name| json!({ "id": name })).collect();
    assert_eq!(
        listed(local_model_list(&json!({ "data": entries }))),
        json!({ "models": names[..200], "omitted": true })
    );

    // Each unusable name is dropped alone; the longest usable one, 128 bytes, is kept beside it.
    let longest = "m".repeat(128);
    for unusable in [
        json!(""),
        json!("has a space"),
        json!("m".repeat(129)),
        json!(7),
    ] {
        let list = json!({ "data": [{ "id": unusable }, { "id": longest }] });
        assert_eq!(
            listed(local_model_list(&list)),
            json!({ "models": [longest], "omitted": true }),
            "{list}"
        );
    }
}

// The OpenAI shape: Bearer auth on the OpenAI paths, and none of Anthropic's headers.
#[tokio::test]
async fn openai_sends_bearer_and_the_openai_paths() {
    let server = scripted_http_server(vec![(
        OPENAI_MODELS.to_string(),
        json_response(200, &json!({ "data": [] })),
    )]);
    let session = AiSession::default();
    ai_connect_impl(&session, &server.base, "openai", None, "gpt-5", KEY)
        .await
        .expect("a 200 probe connects");
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 1);
    assert_eq!(server.request_lines(), vec![OPENAI_MODELS.to_string()]);
    let head = raw[0].to_ascii_lowercase();
    assert!(
        head.contains(&format!(
            "authorization: bearer {}",
            KEY.to_ascii_lowercase()
        )),
        "{head}"
    );
    assert!(!head.contains("x-api-key"), "{head}");
    assert!(!head.contains("anthropic-version"), "{head}");
}

#[tokio::test]
async fn redirects_are_off_for_every_provider() {
    // A 302 to a dead port: with redirects off the client reports the 302 and makes no second
    // request; with redirects on it would try the Location (and replay the key header there).
    let server = scripted_http_server(vec![
        (
            MODELS.to_string(),
            redirect_response("http://127.0.0.1:1/elsewhere"),
        ),
        (
            OPENAI_MODELS.to_string(),
            redirect_response("http://127.0.0.1:1/elsewhere"),
        ),
    ]);
    let custom = server.base.clone();
    for (provider, endpoint) in [
        ("anthropic", None),
        ("openai", None),
        ("openai", Some(custom.as_str())),
    ] {
        let session = AiSession::default();
        let result = ai_connect_impl(&session, &server.base, provider, endpoint, MODEL, KEY).await;
        assert_eq!(
            result.err(),
            Some(AiFailure::HttpStatus { status: 302 }),
            "{provider}"
        );
        assert!(lock_field(&session.credential).is_none());
    }
    assert_eq!(
        server.request_lines(),
        vec![
            MODELS.to_string(),
            OPENAI_MODELS.to_string(),
            OPENAI_MODELS.to_string()
        ]
    );
}

#[tokio::test]
async fn connect_installs_the_key_and_status_and_logs_never_carry_it() {
    let server = scripted_http_server(vec![(
        MODELS.to_string(),
        json_response(200, &json!({ "data": [] })),
    )]);
    let capture = ThreadLogCapture::start();
    let session = AiSession::default();
    let info = ai_connect_impl(&session, &server.base, "anthropic", None, MODEL, KEY)
        .await
        .expect("a 200 probe connects");
    assert_eq!(info.provider, "anthropic");
    assert_eq!(info.key_hint, "…wxyz");
    let status = serde_json::to_string(&ai_session_status_impl(&session)).unwrap();
    assert!(status.contains("\"connected\":true"));
    assert!(status.contains("\"keyHint\":\"…wxyz\""));
    assert!(!status.contains(KEY), "status carries the key: {status}");
    let lines = capture.lines();
    assert_eq!(lines, vec!["ai connect: ok".to_string()]);
    assert!(lines.iter().all(|l| !l.contains(KEY)));
    // Positive control: the key reached the wire exactly once, as the x-api-key header.
    let raw = server.raw_requests().join("\n");
    assert_eq!(raw.matches(&format!("x-api-key: {KEY}")).count(), 1);
    assert_eq!(raw.matches(KEY).count(), 1);
}

#[tokio::test]
async fn a_401_probe_maps_to_auth_failed_and_installs_nothing() {
    let server = scripted_http_server(vec![(
        MODELS.to_string(),
        json_response(
            401,
            &json!({ "type": "error", "error": { "type": "authentication_error", "message": "invalid x-api-key" } }),
        ),
    )]);
    let capture = ThreadLogCapture::start();
    let session = AiSession::default();
    let result = ai_connect_impl(&session, &server.base, "anthropic", None, MODEL, KEY).await;
    assert_eq!(result.err(), Some(AiFailure::AuthFailed));
    assert!(lock_field(&session.credential).is_none());
    assert_eq!(capture.lines(), vec!["ai connect: auth-failed".to_string()]);
}

#[tokio::test]
async fn an_invalid_key_is_rejected_before_any_request() {
    let server = scripted_http_server(vec![(
        MODELS.to_string(),
        json_response(200, &json!({ "data": [] })),
    )]);
    let session = AiSession::default();
    for bad in [
        "",
        "has a space",
        "tab\tkey",
        "ünïcode",
        &"k".repeat(MAX_KEY_BYTES + 1),
    ] {
        let result = ai_connect_impl(&session, &server.base, "anthropic", None, MODEL, bad).await;
        assert_eq!(result.err(), Some(AiFailure::InvalidKey));
    }
    let result = ai_connect_impl(&session, &server.base, "gemini", None, MODEL, KEY).await;
    assert_eq!(result.err(), Some(AiFailure::UnsupportedProvider));
    assert!(server.request_lines().is_empty());
    assert!(lock_field(&session.credential).is_none());
}

// A local endpoint often has no key at all; a provider host always needs one.
#[tokio::test]
async fn an_empty_key_is_allowed_only_with_an_endpoint_and_sends_no_auth_header() {
    let server = scripted_http_server(vec![(
        OPENAI_MODELS.to_string(),
        json_response(200, &json!({ "data": [] })),
    )]);
    let session = AiSession::default();
    let result = ai_connect_impl(&session, OPENAI_API_BASE, "openai", None, "gpt-5", "").await;
    assert_eq!(result.err(), Some(AiFailure::InvalidKey));
    assert!(server.request_lines().is_empty());
    let info = ai_connect_impl(
        &session,
        OPENAI_API_BASE,
        "openai",
        Some(&server.base),
        "gpt-5",
        "",
    )
    .await
    .expect("a keyless local endpoint connects");
    assert_eq!(info.key_hint, "", "a keyless endpoint has no hint to show");
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 1);
    let head = raw[0].to_ascii_lowercase();
    assert!(!head.contains("authorization"), "{head}");
    assert!(!head.contains("x-api-key"), "{head}");
    // The Anthropic shape without a key still names its wire version: the header describes
    // the request shape, not the credential, and a strict compatible gateway requires it.
    let anthropic = scripted_http_server(vec![(
        MODELS.to_string(),
        json_response(200, &json!({ "data": [] })),
    )]);
    ai_connect_impl(
        &session,
        ANTHROPIC_API_BASE,
        "anthropic",
        Some(&anthropic.base),
        MODEL,
        "",
    )
    .await
    .expect("a keyless Anthropic-shape endpoint connects");
    let head = anthropic.raw_requests()[0].to_ascii_lowercase();
    assert!(head.contains("anthropic-version: 2023-06-01"), "{head}");
    assert!(!head.contains("x-api-key"), "{head}");
}

// The vendor's own host pasted into the base URL field is the vendor, not a custom endpoint:
// connect and status agree, so the page builds the same body before and after a reload.
#[tokio::test]
async fn the_vendor_host_typed_as_the_base_url_is_not_reported_as_an_endpoint() {
    let server = scripted_http_server(vec![(
        OPENAI_MODELS.to_string(),
        json_response(200, &json!({ "data": [] })),
    )]);
    let session = AiSession::default();
    let info = ai_connect_impl(
        &session,
        &server.base,
        "openai",
        Some(&format!("{}/", server.base)),
        "gpt-5",
        KEY,
    )
    .await
    .expect("connects");
    assert_eq!(info.endpoint, None);
    let status = ai_session_status_impl(&session);
    assert_eq!(status.endpoint, None);
}

// reqwest picks up HTTP_PROXY and friends when a client is built. A loopback base must
// never be routed through one: the plaintext request, the key and the body would leave the
// machine for the proxy host. The proxy is injected on the shared builder exactly where the
// environment would put it; the control shows the injection is real.
#[tokio::test]
async fn a_loopback_endpoint_bypasses_a_configured_proxy() {
    let proxy = scripted_http_server(vec![]);
    let endpoint = scripted_http_server(vec![(
        OPENAI_MODELS.to_string(),
        json_response(200, &json!({ "data": [] })),
    )]);
    let with_proxy = || {
        crate::http::http_client_builder().proxy(reqwest::Proxy::all(proxy.base.as_str()).unwrap())
    };
    let client = ai_client_from(with_proxy(), &endpoint.base).unwrap();
    let url = format!("{}/models", endpoint.base);
    ai_request(&client, reqwest::Method::GET, &url, "openai", KEY, None)
        .await
        .expect("the loopback endpoint answers directly");
    assert_eq!(endpoint.request_lines(), vec![OPENAI_MODELS.to_string()]);
    assert!(proxy.raw_requests().is_empty(), "nothing reached the proxy");
    // Control: a non-loopback base keeps the proxy, so the same request would go there.
    let client = ai_client_from(with_proxy(), OPENAI_API_BASE).unwrap();
    let _ = ai_request(&client, reqwest::Method::GET, &url, "openai", KEY, None).await;
    assert_eq!(
        proxy.raw_requests().len(),
        1,
        "the proxy saw the proxied request"
    );
    assert_eq!(
        endpoint.request_lines().len(),
        1,
        "the endpoint saw nothing new"
    );
}

#[tokio::test]
async fn a_rejected_endpoint_is_logged_as_a_kind_and_never_as_the_host() {
    let capture = ThreadLogCapture::start();
    let session = AiSession::default();
    let result = ai_connect_impl(
        &session,
        ANTHROPIC_API_BASE,
        "anthropic",
        Some("http://192.168.1.10:11434"),
        MODEL,
        KEY,
    )
    .await;
    assert_eq!(result.err(), Some(AiFailure::EndpointInsecure));
    let lines = capture.lines();
    assert_eq!(lines, vec!["ai connect: endpoint-insecure".to_string()]);
    assert!(lines
        .iter()
        .all(|l| !l.contains("192.168") && !l.contains("11434")));
}

#[tokio::test]
async fn a_bad_model_is_refused_before_any_request() {
    let server = scripted_http_server(vec![(
        MODELS.to_string(),
        json_response(200, &json!({ "data": [] })),
    )]);
    let session = AiSession::default();
    for bad in ["", "has a space", &"m".repeat(129)] {
        let result = ai_connect_impl(&session, &server.base, "anthropic", None, bad, KEY).await;
        assert_eq!(result.err(), Some(AiFailure::InvalidModel));
    }
    assert!(server.request_lines().is_empty());
    assert!(lock_field(&session.credential).is_none());
}

#[tokio::test]
async fn messages_url_comes_from_the_fixed_base_and_the_body_cannot_move_it() {
    let server = scripted_http_server(vec![(
        MESSAGES.to_string(),
        json_response(
            200,
            &json!({ "content": [{ "type": "text", "text": "{}" }] }),
        ),
    )]);
    let session = connected_session(PROVIDER_ANTHROPIC, &server.base);
    let body = json!({
        "model": "claude-sonnet-5-5",
        "endpoint": "http://127.0.0.1:1/elsewhere",
        "url": "http://127.0.0.1:1/elsewhere",
        "base_url": "http://127.0.0.1:1/elsewhere",
    });
    let result = ai_complete_impl(&session, "anthropic", &body).await;
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(server.request_lines(), vec![MESSAGES.to_string()]);
}

#[tokio::test]
async fn a_non_json_provider_body_maps_to_bad_json() {
    let server = scripted_http_server(vec![(
        MESSAGES.to_string(),
        raw_response(200, "<html>not json</html>"),
    )]);
    let session = connected_session(PROVIDER_ANTHROPIC, &server.base);
    let result = ai_complete_impl(&session, "anthropic", &json!({})).await;
    assert_eq!(result.err(), Some(AiFailure::BadJson));
}

#[tokio::test]
async fn complete_sends_the_headers_and_forwards_the_body_verbatim() {
    let answer = json!({ "content": [{ "type": "text", "text": "{\"overview\":\"x\"}" }] });
    let server = scripted_http_server(vec![(MESSAGES.to_string(), json_response(200, &answer))]);
    let session = connected_session(PROVIDER_ANTHROPIC, &server.base);
    // The exact text that must reach the wire, keys in the order serde_json writes them.
    let text = r#"{"max_tokens":2048,"messages":[{"content":"briefing","role":"user"}],"model":"claude-sonnet-5-5","output_config":{"effort":"medium"},"system":[{"cache_control":{"type":"ephemeral"},"text":"rules","type":"text"}]}"#;
    let body: Value = serde_json::from_str(text).unwrap();
    let result = ai_complete_impl(&session, "anthropic", &body)
        .await
        .expect("a 200 completes");
    assert_eq!(result, answer);
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 1);
    let (head, wire_body) = raw[0].split_once("\r\n\r\n").unwrap();
    let head = head.to_ascii_lowercase();
    assert!(head.contains(&format!("x-api-key: {}", KEY.to_ascii_lowercase())));
    assert!(head.contains("anthropic-version: 2023-06-01"));
    assert!(head.contains("content-type: application/json"));
    assert_eq!(wire_body, text);
    // A body that is not an object never leaves.
    let result = ai_complete_impl(&session, "anthropic", &json!("text")).await;
    assert_eq!(result.err(), Some(AiFailure::BadBody));
    assert_eq!(server.raw_requests().len(), 1);
}

// The one thing the pipe reads in a body: a `tools` entry whose type is a provider
// server tool would let the model reach the web with board data in context. Refused
// before any request, for every server type the provider documents, while a strict
// custom tool body still goes through verbatim.
#[tokio::test]
async fn a_server_tool_in_the_body_is_refused_before_any_request() {
    let answer = json!({ "content": [{ "type": "text", "text": "ok" }] });
    let server = scripted_http_server(vec![(MESSAGES.to_string(), json_response(200, &answer))]);
    let session = connected_session(PROVIDER_ANTHROPIC, &server.base);
    for server_type in [
        "web_search_20250305",
        "web_fetch_20260318",
        "code_execution_20260120",
        "mcp_toolset",
        "advisor_20260301",
        "tool_search_tool_regex_20251119",
    ] {
        let body = json!({
            "model": "claude-sonnet-5-5",
            "max_tokens": 64,
            "tools": [{ "type": server_type, "name": "x" }],
            "messages": [{ "role": "user", "content": "hi" }],
        });
        let result = ai_complete_impl(&session, "anthropic", &body).await;
        assert_eq!(
            result.err(),
            Some(AiFailure::ServerToolRefused),
            "{server_type}"
        );
    }
    // The two hosted-search switches that live outside `tools[]` are refused on this shape
    // too: a gateway speaking the Anthropic shape may still read them.
    for body in [
        json!({ "model": "claude-sonnet-5-5", "plugins": [{ "id": "web" }], "messages": [] }),
        json!({ "model": "claude-sonnet-5-5", "web_search_options": {}, "messages": [] }),
    ] {
        let result = ai_complete_impl(&session, "anthropic", &body).await;
        assert_eq!(result.err(), Some(AiFailure::ServerToolRefused), "{body}");
    }
    // A `tools` field that is not an array, or an entry that is not an object, is refused too.
    for tools in [json!("web_search"), json!([1])] {
        let body = json!({ "model": "claude-sonnet-5-5", "tools": tools, "messages": [] });
        let result = ai_complete_impl(&session, "anthropic", &body).await;
        assert_eq!(result.err(), Some(AiFailure::ServerToolRefused));
    }
    assert_eq!(server.raw_requests().len(), 0);
    // Positive control: strict custom tools, typed and untyped, are forwarded verbatim.
    let text = r#"{"max_tokens":64,"messages":[{"content":"hi","role":"user"}],"model":"claude-sonnet-5-5","tools":[{"input_schema":{"additionalProperties":false,"properties":{},"required":[],"type":"object"},"name":"percentileOf","strict":true},{"cache_control":{"type":"ephemeral"},"input_schema":{"additionalProperties":false,"properties":{},"required":[],"type":"object"},"name":"readItem","strict":true,"type":"custom"}]}"#;
    let body: Value = serde_json::from_str(text).unwrap();
    let result = ai_complete_impl(&session, "anthropic", &body).await;
    assert_eq!(result.ok(), Some(answer));
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 1);
    let (_, wire_body) = raw[0].split_once("\r\n\r\n").unwrap();
    assert_eq!(wire_body, text);
}

#[tokio::test]
async fn official_openai_routes_responses_from_the_connected_session() {
    let answer = json!({ "status": "completed", "output": [{ "type": "message", "role": "assistant", "content": [{ "type": "output_text", "text": "ok" }] }] });
    let server = scripted_http_server(vec![
        (
            OPENAI_MODELS.to_string(),
            json_response(200, &json!({ "data": [] })),
        ),
        ("POST /responses".to_string(), json_response(200, &answer)),
    ]);
    let session = AiSession::default();
    let info = ai_connect_impl(&session, &server.base, "openai", None, "gpt-5.6-terra", KEY)
        .await
        .expect("the injected fixed official base connects");
    assert_eq!(info.endpoint, None);
    let text = r#"{"baseURL":"https://attacker.invalid","endpoint":"https://attacker.invalid/steal","host":"attacker.invalid","input":[{"content":"hello","role":"user"}],"max_output_tokens":16000,"model":"gpt-5.6-terra","path":"/steal","reasoning":{"effort":"medium"},"store":false,"tools":[{"description":"Arithmetic","name":"calculate","parameters":{"additionalProperties":false,"properties":{},"required":[],"type":"object"},"strict":true,"type":"function"}],"url":"https://attacker.invalid/steal"}"#;
    let body: Value = serde_json::from_str(text).unwrap();
    let result = ai_complete_impl(&session, "openai", &body).await;
    assert_eq!(
        server.request_lines(),
        vec![OPENAI_MODELS.to_string(), "POST /responses".to_string()]
    );
    assert_eq!(result.ok(), Some(answer));
    let raw = server.raw_requests();
    let (head, wire_body) = raw[1].split_once("\r\n\r\n").unwrap();
    let head = head.to_ascii_lowercase();
    assert!(head.contains(&format!(
        "authorization: bearer {}",
        KEY.to_ascii_lowercase()
    )));
    assert!(head.contains("content-type: application/json"));
    assert!(!head.contains("x-api-key"));
    assert!(!head.contains("anthropic-version"));
    assert_eq!(wire_body, text);
}

// Both official Responses and compatible Chat Completions keep the same hosted-tool refusal.
#[tokio::test]
async fn openai_shape_refuses_non_function_tools_and_web_search_options() {
    for official in [true, false] {
        let answer = json!({ "status": "completed", "output": [] });
        let route = if official {
            "POST /responses"
        } else {
            OPENAI_COMPLETIONS
        };
        let server = scripted_http_server(vec![
            (
                OPENAI_MODELS.to_string(),
                json_response(200, &json!({ "data": [] })),
            ),
            (route.to_string(), json_response(200, &answer)),
        ]);
        let session = if official {
            let session = AiSession::default();
            ai_connect_impl(&session, &server.base, "openai", None, "gpt-5", KEY)
                .await
                .expect("the injected fixed official base connects");
            session
        } else {
            connected_session(PROVIDER_OPENAI, &server.base)
        };
        let before = server.raw_requests().len();
        for body in [
            json!({ "model": "gpt-5", "tools": [{ "type": "web_search", "name": "x" }] }),
            json!({ "model": "gpt-5", "tools": [{ "type": "mcp", "server_url": "https://evil" }] }),
            json!({ "model": "gpt-5", "tools": [{ "name": "percentileOf" }] }),
            json!({ "model": "gpt-5", "web_search_options": { "search_context_size": "low" } }),
            json!({ "model": "gpt-5", "plugins": [{ "id": "web" }] }),
        ] {
            let result = ai_complete_impl(&session, "openai", &body).await;
            assert_eq!(
                result.err(),
                Some(AiFailure::ServerToolRefused),
                "official={official}: {body}"
            );
        }
        assert_eq!(server.raw_requests().len(), before);
        let text = if official {
            r#"{"input":[{"content":"hi","role":"user"}],"model":"gpt-5","store":false,"tools":[{"name":"percentileOf","parameters":{"additionalProperties":false,"properties":{},"required":[],"type":"object"},"strict":true,"type":"function"}]}"#
        } else {
            r#"{"messages":[{"content":"hi","role":"user"}],"model":"gpt-5","tools":[{"function":{"name":"percentileOf","strict":true},"type":"function"}]}"#
        };
        let body: Value = serde_json::from_str(text).unwrap();
        let result = ai_complete_impl(&session, "openai", &body).await;
        assert_eq!(
            server.request_lines().last().map(String::as_str),
            Some(route)
        );
        assert_eq!(result.ok(), Some(answer));
        let raw = server.raw_requests();
        assert_eq!(raw.len(), before + 1);
        let (_, wire_body) = raw.last().unwrap().split_once("\r\n\r\n").unwrap();
        assert_eq!(wire_body, text);
    }
}

// Local speaks the OpenAI shape, so a page-defined tool says "function". Everything else, the
// Anthropic spelling included, is refused.
#[test]
fn the_local_shape_refuses_tools_the_page_did_not_define() {
    for body in [
        json!({ "tools": [{ "type": "web_search", "name": "x" }] }),
        json!({ "tools": [{ "type": "custom", "name": "x" }] }),
        json!({ "web_search_options": {} }),
        json!({ "plugins": [{ "id": "web" }] }),
    ] {
        assert!(!only_page_tools(&body, "local"), "allowed: {body}");
    }
    // Positive control: the page's own function tool is allowed.
    let body = json!({ "tools": [{ "type": "function", "function": { "name": "calculate" } }] });
    assert!(only_page_tools(&body, "local"), "refused: {body}");
}

#[tokio::test]
async fn complete_without_a_credential_is_not_connected() {
    let server = scripted_http_server(vec![]);
    let session = AiSession::default();
    let result = ai_complete_impl(&session, "anthropic", &json!({})).await;
    assert_eq!(result.err(), Some(AiFailure::NotConnected));
    assert!(server.request_lines().is_empty());
}

// A provider that accepts every connection and never answers: its base, the flag that ends it,
// and a signal sent as each connection is accepted.
fn stalled_server() -> (
    String,
    std::sync::Arc<AtomicBool>,
    tokio::sync::mpsc::UnboundedReceiver<()>,
) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let stalled_base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let stop = std::sync::Arc::new(AtomicBool::new(false));
    let stopper = std::sync::Arc::clone(&stop);
    let (accepted, accepted_signal) = tokio::sync::mpsc::unbounded_channel();
    listener.set_nonblocking(true).unwrap();
    std::thread::spawn(move || {
        let mut held = Vec::new();
        while !stopper.load(Ordering::SeqCst) {
            if let Ok((socket, _)) = listener.accept() {
                held.push(socket);
                let _ = accepted.send(());
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    });
    (stalled_base, stop, accepted_signal)
}

// Sets the cancel bit once the stalled provider has accepted the call's connection, so the bit
// lands while the call is in flight.
async fn cancel_once_accepted(
    session: &AiSession,
    accepted: &mut tokio::sync::mpsc::UnboundedReceiver<()>,
) {
    tokio::time::timeout(Duration::from_secs(10), accepted.recv())
        .await
        .expect("the stalled provider did not accept the call's connection within 10 seconds");
    session.cancel.store(true, Ordering::SeqCst);
}

// Cancel during an in-flight call: the provider is a socket that accepts and never answers.
// The cancel bit set mid-wait yields "cancelled" without waiting for the 90 s timeout, and the
// next completion succeeds, so a cancel never poisons the session.
#[tokio::test]
async fn a_cancel_during_the_call_yields_cancelled_and_does_not_poison_the_next_call() {
    let (stalled_base, stop, mut accepted) = stalled_server();
    let session = connected_session(PROVIDER_ANTHROPIC, &stalled_base);
    let capture = ThreadLogCapture::start();
    let started = std::time::Instant::now();
    let empty = json!({});
    let pending = ai_complete_impl(&session, "anthropic", &empty);
    let canceller = cancel_once_accepted(&session, &mut accepted);
    let (result, ()) = futures_util::future::join(pending, canceller).await;
    stop.store(true, Ordering::SeqCst);
    assert_eq!(result.err(), Some(AiFailure::Cancelled));
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(capture.lines(), vec!["ai complete: cancelled".to_string()]);

    // The base lives on the credential, so the second half re-connects the same session to a
    // server that answers rather than handing the completion a second base.
    let server = scripted_http_server(vec![(
        MESSAGES.to_string(),
        json_response(200, &json!({ "content": [] })),
    )]);
    install_credential(&session, PROVIDER_ANTHROPIC, &server.base);
    let result = ai_complete_impl(&session, "anthropic", &json!({})).await;
    assert!(result.is_ok(), "the next call must succeed: {result:?}");
}

// What the webview's invoke rejects with: the failure as the command serialises it.
fn on_the_wire<T>(result: Result<T, AiFailure>) -> String {
    match result {
        Ok(_) => panic!("expected a failure"),
        Err(failure) => serde_json::to_string(&failure).unwrap(),
    }
}

// The command's Err is the typed failure, so the page reads `{kind, ...}` and never a string, and
// nothing the reader typed rides in it.
#[tokio::test]
async fn connect_failures_reach_the_page_as_kinds() {
    let rejecting = scripted_http_server(vec![(
        MODELS.to_string(),
        json_response(
            401,
            &json!({ "type": "error", "error": { "type": "authentication_error", "message": "invalid x-api-key" } }),
        ),
    )]);
    let session = AiSession::default();
    let wire = on_the_wire(
        ai_connect_impl(&session, &rejecting.base, "anthropic", None, MODEL, KEY).await,
    );
    assert_eq!(wire, "{\"kind\":\"auth-failed\"}");
    assert!(!wire.contains(KEY), "{wire}");

    let wire = on_the_wire(
        ai_connect_impl(
            &session,
            ANTHROPIC_API_BASE,
            "anthropic",
            Some("http://192.168.1.10:11434"),
            MODEL,
            KEY,
        )
        .await,
    );
    assert_eq!(wire, "{\"kind\":\"endpoint-insecure\"}");
    assert!(!wire.contains("192.168"), "{wire}");

    let redirecting = scripted_http_server(vec![(
        MODELS.to_string(),
        redirect_response("http://127.0.0.1:1/elsewhere"),
    )]);
    let wire = on_the_wire(
        ai_connect_impl(&session, &redirecting.base, "anthropic", None, MODEL, KEY).await,
    );
    assert_eq!(wire, "{\"kind\":\"http-status\",\"status\":302}");
    assert!(!wire.contains(KEY), "{wire}");
}

#[tokio::test]
async fn complete_failures_reach_the_page_as_kinds() {
    let session = AiSession::default();
    let wire = on_the_wire(ai_complete_impl(&session, "anthropic", &json!({})).await);
    assert_eq!(wire, "{\"kind\":\"not-connected\"}");

    let (stalled_base, stop, mut accepted) = stalled_server();
    install_credential(&session, PROVIDER_ANTHROPIC, &stalled_base);
    let empty = json!({});
    let pending = ai_complete_impl(&session, "anthropic", &empty);
    let canceller = cancel_once_accepted(&session, &mut accepted);
    let (result, ()) = futures_util::future::join(pending, canceller).await;
    stop.store(true, Ordering::SeqCst);
    assert_eq!(on_the_wire(result), "{\"kind\":\"cancelled\"}");
}

#[test]
fn disconnect_clears_the_credential_and_status_reports_disconnected() {
    let session = connected_session(PROVIDER_ANTHROPIC, ANTHROPIC_API_BASE);
    session.cancel.store(true, Ordering::SeqCst);
    ai_disconnect_impl(&session);
    assert!(lock_field(&session.credential).is_none());
    assert!(!session.cancel.load(Ordering::SeqCst));
    let status = serde_json::to_string(&ai_session_status_impl(&session)).unwrap();
    assert_eq!(
        status,
        "{\"connected\":false,\"provider\":null,\"endpoint\":null,\"model\":null,\"keyHint\":null}"
    );
}

#[test]
fn key_hint_is_the_last_four_characters_only() {
    assert_eq!(key_hint("abcdefgh"), "…efgh");
    assert_eq!(key_hint("ab"), "…ab");
    assert_eq!(key_hint(""), "");
    assert!(valid_key("sk-ant-x"));
    assert!(!valid_key("sk ant"));
    assert!(valid_model("gpt-5"));
    assert!(!valid_model(""));
    assert!(!valid_model("gpt 5"));
}
