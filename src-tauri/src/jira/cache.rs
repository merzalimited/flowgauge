use std::sync::Mutex;

use super::listing::listing_updated;
use super::session::SessionCell;
use crate::sync::lock_field;
use serde_json::Value;

// The previous pull's answer, admitted as a whole or not at all (see reusable_histories).
// Deliberately does NOT derive Debug — mirrors Session/PendingOAuth: these hold issue-derived
// history and tenant identifiers, and a derived Debug would print them the moment anything
// `{:?}`-formats the session.
pub(super) struct ChangelogCache {
    pub(super) fingerprint: CacheFingerprint,
    // issue id → (the listing `updated` that PRECEDED this fetch, canonical histories). The tag is
    // the listing value from the pull that fetched these histories, never a later one — inverting
    // that ordering is what would make a stale changelog look fresh forever.
    pub(super) entries: std::collections::HashMap<String, (String, Vec<Value>)>,
}

// The rules the cached histories were built UNDER. Any component differing means the cache answers a
// different question, so it is dropped wholesale rather than reconciled per entry. No Debug, for the
// same reason as ChangelogCache (the tenant pin is session state).
#[derive(PartialEq)]
pub(super) struct CacheFingerprint {
    pub(super) site: String, // the resolved request base — the Basic site host or the OAuth cloudid base
    pub(super) scope: String, // the board id, or the project key for the project-scoped fallback
    pub(super) flag_field: String, // the RESOLVED flag id: it changes which changelog items are kept
    // The fieldIds actually IN FORCE for the pull (see field_ids_in_force) — the two-element set
    // normally, EMPTY once the session has fallen back to the unfiltered per-issue feed. Its whole
    // reason is the sticky disable: ONE session can serve changelogs under both regimes, and a
    // filtered response and an unfiltered one answer different questions, so a cache built under one
    // must drop wholesale when the regime changes. Without the sticky flag this would be a pure
    // function of `flag_field` and therefore the speculative structure it was rightly removed as.
    pub(super) field_ids: Vec<String>,
    pub(super) mode: String, // "board" vs "project" — two different populations
    // The auth epoch the histories were fetched UNDER (SessionCell::epoch). jira_connect_impl and
    // jira_oauth_select_site_impl REPLACE the session without going through jira_disconnect, so a
    // different ACCOUNT on the same site and board leaves every component above equal — and Jira
    // applies field- and issue-level security per account, so reuse would serve one account the
    // other's changelog history. The epoch is the "credential in force changed" signal because every
    // INSTALL bumps it (commit_if_current), not merely every attempt and disconnect: an
    // attempt's stamp is current while the previous account is still installed, so a pull in that
    // window caches under it, and only the install bump keeps the new account from computing the
    // same fingerprint. Folding it in closes that without a second hook. It over-drops (a plain
    // reconnect as the SAME user, or an attempt that fails, also misses), which costs at most a
    // re-fetch.
    pub(super) epoch: u64,
}

// The ONE incremental-skip decision: the cached histories to reuse for an issue, Some only when ALL
// THREE hold — (a) a cache exists and its fingerprint matches this pull's, (b) this issue has an
// ENTRY (presence, not merely a non-contradiction: a failed fetch stores nothing, so absence must
// re-fetch), and (c) the cached listing `updated` is EXACTLY the string this pull listed.
//
// It returns the entry rather than a bare yes/no so the decision and the histories it admits are ONE
// lookup: a caller that re-looked-up after a yes would carry a second, unreachable path.
//
// (c) is byte equality, never a timestamp/clock/watermark comparison. Parsing invites timezone,
// precision and skew bugs, and a "newer than" test SERVES STALE HISTORY whenever a clock disagrees
// or an edit moves a timestamp backwards. String equality has no such failure mode: either the field
// is byte-identical to what we cached, or we fetch. Pure, so the whole rule is unit-tested.
pub(super) fn reusable_histories<'a>(
    cache: Option<&'a ChangelogCache>,
    fp: &CacheFingerprint,
    issue_id: &str,
    updated: Option<&str>,
) -> Option<&'a Vec<Value>> {
    let (cache, updated) = (cache?, updated?);
    if cache.fingerprint != *fp {
        return None;
    }
    cache
        .entries
        .get(issue_id)
        .filter(|(cached, _)| cached.as_str() == updated)
        .map(|(_, histories)| histories)
}

// The epoch makes old history unreachable, but Disconnect also removes it from memory for custody.
pub(super) fn clear_changelog_cache(slot: &Mutex<Option<ChangelogCache>>) {
    *lock_field(slot) = None;
}

// WHAT a finishing pull commits to the cache: the entries map, from the listing triples, the
// histories this pull RESOLVED, and the ids the parity probe excluded. Pure and total, so the whole
// rule is unit-tested with no network. Four rules, each load-bearing:
//
// - An issue with no usable listing `updated` (see listing_updated) is NOT cached — the entry could
//   never satisfy reusable_histories' (c) anyway.
// - An issue whose changelog was not ESTABLISHED this pull is NOT cached, so the next pull re-fetches
//   it. `resolved` holds exactly the issues established this pull plus the cache hits carried
//   forward, so absence there is a failed issue.
// - Every entry is tagged with the listing `updated` that PRECEDED the fetch it tags; tagging
//   histories with a LATER listing is exactly what would make a changed issue look unchanged forever.
// - An EXCLUDED id — one the probe found CONCURRENTLY UPDATED — is NOT cached: this pull's listing
//   `updated` is already stale for it, and absence forces a clean re-fetch next pull, which avoids
//   having to reason about which `updated` tag preceded which fetch.
pub(super) fn cache_commit_entries(
    listed: &[(String, String, Value)],
    resolved: &std::collections::HashMap<String, Vec<Value>>,
    excluded: &std::collections::HashSet<String>,
) -> std::collections::HashMap<String, (String, Vec<Value>)> {
    let mut entries: std::collections::HashMap<String, (String, Vec<Value>)> =
        std::collections::HashMap::with_capacity(resolved.len());
    for (_, id, fields_val) in listed {
        if excluded.contains(id) {
            continue;
        }
        if let (Some(updated), Some(histories)) = (listing_updated(fields_val), resolved.get(id)) {
            entries.insert(id.clone(), (updated.to_string(), histories.clone()));
        }
    }
    entries
}

// commit_if_current's twin for the ONE cache write (CWE-613): seed the cache only if the
// session is still the one the histories were fetched under. jira_disconnect clears the cache but
// does NOT set `cancel`, so a pull still in flight when the user disconnects would otherwise
// re-install the whole board's histories into process memory AFTER the user asked for them to be
// gone — and unreachable (the epoch is a fingerprint component) is not the same as gone. A
// superseded pull simply doesn't write; its RESULT still returns to its own caller, which a later
// disconnect doesn't invalidate. The session guard is held ACROSS the cache write with no .await
// between, so check-and-commit is atomic w.r.t. disconnect, which bumps the epoch BEFORE it clears
// (so either we see the bump and refuse, or we write first and the clear that follows wins). No
// path takes these two locks the other way round.
pub(super) fn commit_cache_if_current(
    slot: &Mutex<Option<ChangelogCache>>,
    cell: &Mutex<SessionCell>,
    pull_epoch: u64,
    cache: ChangelogCache,
) -> bool {
    let guard = lock_field(cell);
    if guard.epoch != pull_epoch {
        return false;
    }
    *lock_field(slot) = Some(cache);
    true
}

#[cfg(test)]
mod tests;
