use super::UsageRow;

// JavaScript's Number.MAX_SAFE_INTEGER, the largest count the Usage view reads exactly.
pub(crate) const MAX_VIEW_COUNT: u64 = (1 << 53) - 1;

// Whether the Usage view reads the row: it refuses a count that is not Number.isSafeInteger and a
// timestamp Date.parse returns NaN for, and one refused row refuses the whole file, so each reader
// skips such a line as it reads it. `node -e` shows V8's Date.parse reads every shape this accepts
// at the date it names, down to `2026-02-28T23:59:59.123456789+14:00` and `2028-02-29T00:00:00Z`.
pub(super) fn view_readable(row: &UsageRow) -> bool {
    let counts = [
        Some(row.input_tokens),
        Some(row.output_tokens),
        row.cache_read_tokens,
        row.cache_write_5m_tokens,
        row.cache_write_1h_tokens,
        row.cache_write_tokens,
        row.thinking_tokens,
    ];
    view_reads_counts(counts.into_iter().flatten()) && is_rfc3339_date_time(&row.timestamp)
}

pub(super) fn view_reads_counts(counts: impl IntoIterator<Item = u64>) -> bool {
    counts.into_iter().all(|count| count <= MAX_VIEW_COUNT)
}

// `YYYY-MM-DDTHH:MM:SS`, an optional `.` and one or more digits, then `Z` or `±HH:MM`, uppercase,
// naming a day its month has. V8 moves a day past the month's end into the next month.
pub(super) fn is_rfc3339_date_time(timestamp: &str) -> bool {
    let Some((date_time, rest)) = timestamp.as_bytes().split_at_checked(19) else {
        return false;
    };
    let [y0, y1, y2, y3, b'-', m0, m1, b'-', d0, d1, b'T', h0, h1, b':', i0, i1, b':', s0, s1] =
        *date_time
    else {
        return false;
    };
    let zone = match rest.strip_prefix(b".") {
        Some(fraction) => {
            let digits = fraction.iter().take_while(|b| b.is_ascii_digit()).count();
            if digits == 0 {
                return false;
            }
            &fraction[digits..]
        }
        None => rest,
    };
    let zone_valid = match *zone {
        [b'Z'] => true,
        [b'+' | b'-', h0, h1, b':', m0, m1] => {
            matches!(two_digits(h0, h1), Some(0..=23)) && matches!(two_digits(m0, m1), Some(0..=59))
        }
        _ => false,
    };
    let (Some(century), Some(year_of_century), Some(month @ 1..=12)) =
        (two_digits(y0, y1), two_digits(y2, y3), two_digits(m0, m1))
    else {
        return false;
    };
    let year = u16::from(century) * 100 + u16::from(year_of_century);
    zone_valid
        && two_digits(d0, d1).is_some_and(|day| (1..=days_in_month(year, month)).contains(&day))
        && matches!(two_digits(h0, h1), Some(0..=23))
        && matches!(two_digits(i0, i1), Some(0..=59))
        && matches!(two_digits(s0, s1), Some(0..=59))
}

fn two_digits(tens: u8, ones: u8) -> Option<u8> {
    (tens.is_ascii_digit() && ones.is_ascii_digit()).then(|| (tens - b'0') * 10 + (ones - b'0'))
}

// The Gregorian calendar: a leap year is divisible by 4, except a century not divisible by 400.
fn days_in_month(year: u16, month: u8) -> u8 {
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

#[cfg(test)]
mod tests;
