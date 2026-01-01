pub fn desktop_index_bytes(source: &[u8]) -> Result<Vec<u8>, &'static str> {
    let source = std::str::from_utf8(source).map_err(|_| "desktop index is not valid UTF-8")?;
    let marker = "; connect-src 'self' ";
    if source.matches(marker).count() != 1 {
        return Err("desktop index must contain exactly one connect-src marker");
    }
    Ok(source
        .replacen(marker, "; connect-src 'self' ipc: http://ipc.localhost ", 1)
        .into_bytes())
}

#[cfg(test)]
#[path = "desktop_csp/tests.rs"]
mod tests;
