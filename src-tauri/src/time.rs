use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

// Sleep that polls the cooperative cancel bit every ~100ms so a user Cancel interrupts a long
// backoff or paced gap instead of waiting it out. Dropping the JS invoke promise does NOT abort
// the Rust task, so this explicit signal is the only way to stop a multi-minute pull promptly.
pub(crate) async fn cancellable_sleep(dur: Duration, cancel: &AtomicBool) -> Result<(), String> {
    let slice = Duration::from_millis(100);
    let mut remaining = dur;
    while remaining > Duration::ZERO {
        if cancel.load(Ordering::SeqCst) {
            return Err("cancelled".into());
        }
        let step = if remaining < slice { remaining } else { slice };
        tokio::time::sleep(step).await;
        remaining -= step;
    }
    Ok(())
}

// Wall clock as epoch ms, and a pre-1970 system clock yields 0.
pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

// Epoch ms → `YYYY-MM-DDTHH:MM:SS.mmmZ`, UTC only. No new crate: chrono would drag
// `npm run licenses:rust` inventory churn for one conversion. Howard Hinnant's civil-from-days,
// with div_euclid/rem_euclid throughout so a negative input floors instead of truncating toward
// zero (the Jira changelog accept-window rejects those, but the arithmetic must not be the thing
// relied on).
pub(crate) fn iso_utc_from_epoch_ms(ms: i64) -> String {
    let z = ms.div_euclid(86_400_000) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let mut y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    let t = ms.rem_euclid(86_400_000);
    let (hh, mm, ss, mmm) = (t / 3_600_000, t / 60_000 % 60, t / 1000 % 60, t % 1000);
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}.{mmm:03}Z")
}

// A time before the epoch, or one the platform cannot report, reads as 0.
pub(crate) fn epoch_ms(time: Option<SystemTime>) -> u64 {
    time.and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |since| since.as_millis() as u64)
}
