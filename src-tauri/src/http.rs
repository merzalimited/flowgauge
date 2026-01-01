use std::time::Duration;

// Without a client-level timeout, a stalled socket (server accepts the TCP connection but never
// writes a response, or a dead network mid-stream) hangs `.send()`/`.json()` forever — Cancel is
// cooperative and only polled between requests/backoffs (cancellable_sleep), so it can never
// interrupt an in-flight `.await` on a wedged socket. HTTP_TOTAL_TIMEOUT bounds one full
// request+response round-trip; HTTP_CONNECT_TIMEOUT bounds the TCP/TLS handshake specifically
// (a slow/blackholed connect would otherwise eat the whole total budget before any bytes move).
const HTTP_TOTAL_TIMEOUT: Duration = Duration::from_secs(90);
const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

pub(crate) fn unique_header_value<T: Eq>(
    headers: &reqwest::header::HeaderMap,
    name: &'static str,
    parse: impl Fn(&str) -> Option<T>,
) -> Option<T> {
    let mut observed: Option<T> = None;
    for value in headers.get_all(name).iter() {
        let parsed = value.to_str().ok().and_then(|raw| parse(raw.trim()))?;
        if observed.as_ref().is_some_and(|old| old != &parsed) {
            return None;
        }
        observed = Some(parsed);
    }
    observed
}

pub(crate) fn parse_numeric_header(raw: &str) -> Option<u64> {
    (!raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()))
        .then(|| raw.parse::<u64>().ok())
        .flatten()
}

// Parameterized so the stalled-socket test can inject a short timeout — reqwest exposes no
// getter to assert the configured timeout otherwise, so the test has to observe the BEHAVIOUR
// (a bounded call against a silent socket) rather than the builder state.
// The one hardened builder every native transport starts from; ai.rs adds its loopback rule on
// top of it rather than assembling a second configuration.
fn http_client_builder_with_timeouts(total: Duration, connect: Duration) -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none()) // never replay the Basic header cross-origin
        .timeout(total)
        .connect_timeout(connect)
}

pub(crate) fn http_client_with_timeouts(
    total: Duration,
    connect: Duration,
) -> Result<reqwest::Client, String> {
    http_client_builder_with_timeouts(total, connect)
        .build()
        .map_err(|_| "client-init".to_string())
}

pub(crate) fn http_client_builder() -> reqwest::ClientBuilder {
    http_client_builder_with_timeouts(HTTP_TOTAL_TIMEOUT, HTTP_CONNECT_TIMEOUT)
}

pub(crate) fn http_client() -> Result<reqwest::Client, String> {
    http_client_with_timeouts(HTTP_TOTAL_TIMEOUT, HTTP_CONNECT_TIMEOUT)
}
