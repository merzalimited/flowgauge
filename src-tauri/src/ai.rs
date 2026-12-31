// AI transport: the dumb pipe under the Coach tab's BYOK narrator. Mirrors
// jira.rs: the shared redirects-off client (http.rs), an in-memory credential that enters this process ONCE
// through ai_connect and never goes back to page JS, a cooperative cancel bit, and log lines that
// carry an outcome kind and never a key, header, or payload.
//
// The host is chosen ONCE, at connect, and stored beside the credential: either a provider
// constant below or a user-typed endpoint that validate_endpoint accepted. Every later
// request of the session is built from that stored base, so neither a body nor a command argument
// can move one off it. Only one other command names an endpoint: ai_local_models asks a model
// server on this machine what it offers, takes nothing but that address, and so has no key or
// board data to send. The byte guard in the tests pins both signatures.
//
// Division of labour: Rust attaches the key and sends whatever request body page
// JS built; every prompt, schema, and provider-shape decision lives in src/script/07c-coach-ai.js.
// The pipe reads exactly one thing in the body, the allowlist in `only_page_tools`: a `tools`
// entry that is a provider server tool (web search, web fetch, code execution, a hosted MCP
// server), or OpenAI's top-level `web_search_options`, would let the model reach the web with
// board data in its context, so such a body is refused before any request leaves. The packaged
// CSP is unchanged: page JS still cannot reach any model host directly.
//
// No crate: the credible Rust LLM crates want reqwest 0.13 against this crate's hardened 0.12
// client, which would put a second HTTP stack in the binary for the security review to audit.
// No retry loop either: a retried completion re-bills the user's own key without their consent.

mod failure;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use futures_util::future::{select, Either};
use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::diagnostics::{event_line, result_detail};
use crate::http::http_client_builder;
use crate::sync::lock_field;
use failure::AiFailure;

// The provider hosts: the base a connect with no endpoint uses, and the only hosts this
// transport reaches unless the user typed an endpoint of their own.
const ANTHROPIC_API_BASE: &str = "https://api.anthropic.com";
const OPENAI_API_BASE: &str = "https://api.openai.com/v1";
const ANTHROPIC_VERSION: &str = "2023-06-01";
const PROVIDER_ANTHROPIC: &str = "anthropic";
const PROVIDER_OPENAI: &str = "openai";
// A model server on this machine. It has no host of its own, so a connect always types one.
const PROVIDER_LOCAL: &str = "local";
// An API key is a short ASCII token; anything longer or carrying whitespace or control bytes is
// refused before it can reach a header (a rejected key is never sent anywhere). A model id is the
// same shape, and an endpoint is a URL: both are capped for the same reason.
const MAX_KEY_BYTES: usize = 512;
const MAX_MODEL_BYTES: usize = 128;
const MAX_ENDPOINT_BYTES: usize = 2048;
// Whatever program answers on a local port is untrusted, so its model list is read only this far.
const MAX_MODEL_LIST_BYTES: usize = 1024 * 1024;
// And only this many of its names are offered.
const MAX_LOCAL_MODELS: usize = 200;
// How often an in-flight completion looks at the cancel bit while the provider is still answering.
const CANCEL_POLL: Duration = Duration::from_millis(50);

// The connected credential. No Debug, on purpose (the Session rule in jira/session.rs): a derived Debug
// would print the key the moment anything `{:?}`-formats the session.
struct AiCredential {
    provider: &'static str,
    // Every request of the session goes to `base`. `endpoint` is the same string when the reader
    // typed a host that is not the provider's own, and None otherwise: decided once here, so
    // connect and status describe the session the same way before and after a webview reload.
    base: String,
    endpoint: Option<String>,
    model: String,
    key: String,
}

#[derive(Default)]
pub struct AiSession {
    credential: Mutex<Option<AiCredential>>,
    // Cooperative cancel for the completion in flight: cleared at the start of every ai_complete,
    // set by ai_cancel, polled while the request is pending. Dropping the JS promise does not
    // abort the Rust task, so this bit is the only way to stop a slow narration.
    cancel: AtomicBool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConnectInfo {
    provider: &'static str,
    endpoint: Option<String>,
    model: String,
    key_hint: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSessionStatus {
    connected: bool,
    provider: Option<&'static str>,
    endpoint: Option<String>,
    model: Option<String>,
    key_hint: Option<String>,
}

// The redacted identity the page shows ("key ending …wxyz"): the last four characters only. A
// keyless endpoint has no identity to redact, so its hint is empty and the page says "no key".
fn key_hint(key: &str) -> String {
    if key.is_empty() {
        return String::new();
    }
    let tail: String = key
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("…{tail}")
}

fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= MAX_KEY_BYTES && key.bytes().all(|b| b.is_ascii_graphic())
}

// A user-typed endpoint, validated before any request; at connect, ONCE, and then it is the only
// host that session reaches.
// The rules mirror valid_site's defence in depth in jira/validate.rs: https anywhere, plaintext http only
// to this machine (a local model server), and never a URL carrying credentials, a query, or a
// fragment that the transport would replay with the key attached. The Err is a kind and never
// quotes the input, so no log line can carry the host.
fn validate_endpoint(text: &str) -> Result<String, AiFailure> {
    if text.len() > MAX_ENDPOINT_BYTES
        || text
            .bytes()
            .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
    {
        return Err(AiFailure::EndpointMalformed);
    }
    let url = reqwest::Url::parse(text).map_err(|_| AiFailure::EndpointMalformed)?;
    if url.host_str().is_none() {
        return Err(AiFailure::EndpointMalformed);
    }
    if url.scheme() != "https" && !(url.scheme() == "http" && is_loopback_host(&url)) {
        return Err(AiFailure::EndpointInsecure);
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(AiFailure::EndpointExtra);
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

// Local's endpoint, for connect and discovery alike: the rules above, and then this machine only,
// for https as well as http.
fn validate_local_endpoint(text: &str) -> Result<String, AiFailure> {
    let endpoint = validate_endpoint(text)?;
    if !reqwest::Url::parse(&endpoint).is_ok_and(|url| is_loopback_host(&url)) {
        return Err(AiFailure::EndpointNotLocal);
    }
    Ok(endpoint)
}

// "localhost", or an address in a loopback range (127.0.0.0/8, ::1). Parsed as an address, so a
// registrable lookalike host ("localhost.evil.com") is never mistaken for this machine; the
// brackets an IPv6 host_str keeps are not part of the address.
fn is_loopback_host(url: &reqwest::Url) -> bool {
    url.domain() == Some("localhost")
        || url
            .host_str()
            .unwrap_or_default()
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

// reqwest honours HTTP_PROXY, HTTPS_PROXY and ALL_PROXY from the environment when a client is
// built. That is right for a vendor host (a corporate proxy sees only a CONNECT tunnel to an
// https origin) and wrong for a server on this machine: the plaintext request, the key header
// and the board-derived body would leave for the proxy host, which is exactly what the loopback
// rule promises cannot happen. So a loopback base gets a client that uses no proxy at all, on
// top of the same hardened builder (redirects off, timeouts) every transport shares.
fn ai_client_from(
    builder: reqwest::ClientBuilder,
    base: &str,
) -> Result<reqwest::Client, AiFailure> {
    let loopback = reqwest::Url::parse(base).is_ok_and(|url| is_loopback_host(&url));
    let builder = if loopback {
        builder.no_proxy()
    } else {
        builder
    };
    builder.build().map_err(|_| AiFailure::ClientInit)
}

fn ai_client(base: &str) -> Result<reqwest::Client, AiFailure> {
    ai_client_from(http_client_builder(), base)
}

// A model id is a short ASCII token, sent verbatim in the body page JS built. It reaches no URL,
// but a blank or padded id would reach the provider as a silent bad request.
fn valid_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= MAX_MODEL_BYTES
        && model.bytes().all(|b| b.is_ascii_graphic())
}

fn provider_of(name: &str) -> Result<&'static str, AiFailure> {
    match name {
        PROVIDER_ANTHROPIC => Ok(PROVIDER_ANTHROPIC),
        PROVIDER_OPENAI => Ok(PROVIDER_OPENAI),
        PROVIDER_LOCAL => Ok(PROVIDER_LOCAL),
        _ => Err(AiFailure::UnsupportedProvider),
    }
}

// Which wire shape a provider speaks: Local servers speak OpenAI's, everything else Anthropic's.
fn openai_shape(provider: &str) -> bool {
    matches!(provider, PROVIDER_OPENAI | PROVIDER_LOCAL)
}

// The provider's own host: the base a connect with no endpoint uses, and the yardstick the status
// uses to tell a user-typed endpoint apart from the constant. Local has none: a connect that names
// no endpoint is refused before this base could be used.
fn provider_base(provider: &str) -> &'static str {
    if provider == PROVIDER_OPENAI {
        OPENAI_API_BASE
    } else {
        ANTHROPIC_API_BASE
    }
}

// Send one provider request and map its status, leaving the body unread. The errors are KINDS only
// (the log line quotes them); a provider body, a header, or the key never reaches an Err. Each wire
// shape gets its own auth header; an empty key is the local-endpoint case and gets none.
async fn ai_send(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    provider: &str,
    key: &str,
    body: Option<&Value>,
) -> Result<reqwest::Response, AiFailure> {
    let mut req = client
        .request(method, url)
        .header("accept", "application/json");
    // The version header names the wire shape, not the credential, so a keyless
    // Anthropic-compatible endpoint still gets it.
    if !openai_shape(provider) {
        req = req.header("anthropic-version", ANTHROPIC_VERSION);
    }
    if !key.is_empty() {
        req = if openai_shape(provider) {
            req.header("authorization", format!("Bearer {key}"))
        } else {
            req.header("x-api-key", key)
        };
    }
    if let Some(body) = body {
        req = req
            .header("content-type", "application/json")
            .body(body.to_string());
    }
    let resp = req.send().await.map_err(|_| AiFailure::NetworkError)?;
    let failure = match resp.status().as_u16() {
        200..=299 => None,
        400 => Some(AiFailure::BadRequest),
        401 => Some(AiFailure::AuthFailed),
        403 => Some(AiFailure::Forbidden),
        404 => Some(AiFailure::NotFound),
        429 => Some(AiFailure::RateLimited),
        529 => Some(AiFailure::Overloaded),
        status => Some(AiFailure::HttpStatus { status }),
    };
    failure.map_or(Ok(resp), Err)
}

// One provider round trip: the request above, then its whole answer as JSON.
async fn ai_request(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    provider: &str,
    key: &str,
    body: Option<&Value>,
) -> Result<Value, AiFailure> {
    let resp = ai_send(client, method, url, provider, key, body).await?;
    resp.json::<Value>().await.map_err(|_| AiFailure::BadJson)
}

// A local server's model list as JSON, refused as soon as the bytes read pass the limit rather than
// once the server has finished sending.
async fn bounded_json(mut resp: reqwest::Response) -> Result<Value, AiFailure> {
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| AiFailure::BadJson)? {
        if bytes.len() + chunk.len() > MAX_MODEL_LIST_BYTES {
            return Err(AiFailure::BadJson);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| AiFailure::BadJson)
}

// Validate the key with one cheap probe (the models listing costs no tokens), then install it
// with the base every later request of this session uses. The impl takes the provider's own base
// so the tests can point an endpoint-less connect at a loopback server; the command always passes
// provider_base. Logs its own outcome so the tests observe the real log line.
async fn ai_connect_impl(
    session: &AiSession,
    fixed_base: &str,
    provider: &str,
    endpoint: Option<&str>,
    model: &str,
    key: &str,
) -> Result<AiConnectInfo, AiFailure> {
    let r = async {
        let provider = provider_of(provider)?;
        let local = provider == PROVIDER_LOCAL;
        let endpoint = if local {
            let typed = endpoint.ok_or(AiFailure::EndpointMalformed)?;
            Some(validate_local_endpoint(typed)?)
        } else {
            endpoint.map(validate_endpoint).transpose()?
        };
        if !valid_model(model) {
            return Err(AiFailure::InvalidModel);
        }
        // A local model server usually wants no key at all, so an empty key is allowed only
        // together with an endpoint; a provider host always needs one.
        let keyless = key.is_empty() && endpoint.is_some();
        if !keyless && !valid_key(key) {
            return Err(AiFailure::InvalidKey);
        }
        let base = endpoint.as_deref().unwrap_or(fixed_base).to_string();
        let client = ai_client(&base)?;
        let probe = if openai_shape(provider) {
            format!("{base}/models")
        } else {
            format!("{base}/v1/models?limit=1")
        };
        let get = reqwest::Method::GET;
        if local {
            bounded_json(ai_send(&client, get, &probe, provider, key, None).await?).await?;
        } else {
            ai_request(&client, get, &probe, provider, key, None).await?;
        }
        // The vendor's own host typed into the base URL field is not a custom endpoint: the page
        // reads `endpoint` to decide the lean body.
        let endpoint = endpoint.filter(|e| e != fixed_base);
        *lock_field(&session.credential) = Some(AiCredential {
            provider,
            base,
            endpoint: endpoint.clone(),
            model: model.to_string(),
            key: key.to_string(),
        });
        Ok(AiConnectInfo {
            provider,
            endpoint,
            model: model.to_string(),
            key_hint: key_hint(key),
        })
    }
    .await;
    log::info!("{}", event_line("ai connect", &result_detail(&r)));
    r
}

#[tauri::command]
pub async fn ai_connect(
    state: State<'_, AiSession>,
    provider: String,
    endpoint: Option<String>,
    model: String,
    key: String,
) -> Result<AiConnectInfo, AiFailure> {
    ai_connect_impl(
        state.inner(),
        provider_base(&provider),
        &provider,
        endpoint.as_deref(),
        &model,
        &key,
    )
    .await
}

// What a local server offers. `omitted` says the list is incomplete: an entry had no name this app
// could send, or came after the last one offered.
#[derive(Serialize)]
pub(crate) struct AiLocalModels {
    models: Vec<String>,
    omitted: bool,
}

// The names in an OpenAI-shaped model list, in the server's order. A null list is an empty one
// (some servers encode it so), a repeat is no loss, and an answer with no list is a failure rather
// than an empty offer.
fn local_model_list(list: &Value) -> Result<AiLocalModels, AiFailure> {
    let entries = match list.get("data") {
        Some(Value::Array(entries)) => entries.as_slice(),
        Some(Value::Null) => &[],
        _ => return Err(AiFailure::BadJson),
    };
    let mut models: Vec<String> = Vec::new();
    let mut omitted = false;
    for entry in entries {
        match entry.get("id").and_then(Value::as_str) {
            Some(id) if models.iter().any(|kept| kept == id) => {}
            Some(id) if valid_model(id) && models.len() < MAX_LOCAL_MODELS => {
                models.push(id.to_string());
            }
            _ => omitted = true,
        }
    }
    Ok(AiLocalModels { models, omitted })
}

// One keyless read of a local server's model list, before any session exists. The impl takes the
// client builder so the tests can inject a proxy; the command always passes http_client_builder.
async fn ai_local_models_impl(
    builder: reqwest::ClientBuilder,
    endpoint: &str,
) -> Result<AiLocalModels, AiFailure> {
    let r = async {
        let base = validate_local_endpoint(endpoint)?;
        let client = ai_client_from(builder, &base)?;
        let url = format!("{base}/models");
        let get = reqwest::Method::GET;
        let resp = ai_send(&client, get, &url, PROVIDER_LOCAL, "", None).await?;
        local_model_list(&bounded_json(resp).await?)
    }
    .await;
    log::info!("{}", event_line("ai local models", &result_detail(&r)));
    r
}

#[tauri::command]
pub async fn ai_local_models(endpoint: String) -> Result<AiLocalModels, AiFailure> {
    ai_local_models_impl(http_client_builder(), &endpoint).await
}

// The one allowlist applied to a body (see the header): with no `tools` field the body is
// untouched; with one, every entry must be an object the page defined. Anthropic spells that
// with `type` absent or "custom"; the OpenAI shape requires the explicit "function".
// Every other spelling is a provider-run tool.
fn only_page_tools(body: &Value, provider: &str) -> bool {
    let openai = openai_shape(provider);
    // Chat Completions' hosted web search lives in `web_search_options`, and OpenRouter's in a
    // top-level `plugins` list; neither is a `tools[]` entry, so both are refused by name on
    // either shape (a gateway may speak the Anthropic shape and still read them).
    if body.get("web_search_options").is_some() || body.get("plugins").is_some() {
        return false;
    }
    match body.get("tools") {
        None => true,
        Some(Value::Array(tools)) => tools.iter().all(|tool| {
            tool.is_object()
                && match tool.get("type") {
                    None => !openai,
                    Some(Value::String(kind)) => {
                        let page_tool = if openai { "function" } else { "custom" };
                        kind == page_tool
                    }
                    Some(_) => false,
                }
        }),
        Some(_) => false,
    }
}

// Forward one request body to the provider under the connected key. Apart from the tool
// allowlist above the body is sent verbatim and never read: the URL is the base the connect
// stored plus the completion path selected by its endpoint discriminator. A cancel set
// while the provider is still answering abandons the wait and returns "cancelled"; the bit is
// cleared on entry so a stale cancel never poisons the next call.
async fn ai_complete_impl(
    session: &AiSession,
    provider: &str,
    body: &Value,
) -> Result<Value, AiFailure> {
    let r = async {
        let provider = provider_of(provider)?;
        if !body.is_object() {
            return Err(AiFailure::BadBody);
        }
        if !only_page_tools(body, provider) {
            return Err(AiFailure::ServerToolRefused);
        }
        session.cancel.store(false, Ordering::SeqCst);
        // One lock, cloned out, guard dropped before any await.
        let (base, key, endpoint) = lock_field(&session.credential)
            .as_ref()
            .filter(|c| c.provider == provider)
            .map(|c| (c.base.clone(), c.key.clone(), c.endpoint.clone()))
            .ok_or(AiFailure::NotConnected)?;
        let client = ai_client(&base)?;
        let url = if openai_shape(provider) {
            let path = if endpoint.is_none() {
                "responses"
            } else {
                "chat/completions"
            };
            format!("{base}/{path}")
        } else {
            format!("{base}/v1/messages")
        };
        let request = std::pin::pin!(ai_request(
            &client,
            reqwest::Method::POST,
            &url,
            provider,
            &key,
            Some(body)
        ));
        let cancelled = std::pin::pin!(async {
            loop {
                tokio::time::sleep(CANCEL_POLL).await;
                if session.cancel.load(Ordering::SeqCst) {
                    return;
                }
            }
        });
        match select(request, cancelled).await {
            Either::Left((result, _)) => {
                if session.cancel.load(Ordering::SeqCst) {
                    Err(AiFailure::Cancelled)
                } else {
                    result
                }
            }
            Either::Right(((), _)) => Err(AiFailure::Cancelled),
        }
    }
    .await;
    log::info!("{}", event_line("ai complete", &result_detail(&r)));
    r
}

#[tauri::command]
pub async fn ai_complete(
    state: State<'_, AiSession>,
    provider: String,
    body: Value,
) -> Result<Value, AiFailure> {
    ai_complete_impl(state.inner(), &provider, &body).await
}

#[tauri::command]
pub fn ai_cancel(state: State<'_, AiSession>) {
    state.cancel.store(true, Ordering::SeqCst);
    log::info!("{}", event_line("ai cancel requested", ""));
}

// The page restores its connected state after a webview reload from this: provider, the endpoint
// if the user typed one, the model, and the redacted hint only, never the key.
fn ai_session_status_impl(session: &AiSession) -> AiSessionStatus {
    let credential = lock_field(&session.credential);
    let c = credential.as_ref();
    AiSessionStatus {
        connected: c.is_some(),
        provider: c.map(|c| c.provider),
        endpoint: c.and_then(|c| c.endpoint.clone()),
        model: c.map(|c| c.model.clone()),
        key_hint: c.map(|c| key_hint(&c.key)),
    }
}

#[tauri::command]
pub fn ai_session_status(state: State<'_, AiSession>) -> AiSessionStatus {
    ai_session_status_impl(state.inner())
}

fn ai_disconnect_impl(session: &AiSession) {
    *lock_field(&session.credential) = None;
    session.cancel.store(false, Ordering::SeqCst);
    log::info!("{}", event_line("ai disconnect", ""));
}

#[tauri::command]
pub fn ai_disconnect(state: State<'_, AiSession>) {
    ai_disconnect_impl(state.inner());
}

#[cfg(test)]
mod tests;
