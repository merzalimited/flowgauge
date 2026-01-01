use super::*;
use crate::jira::changelog::field_ids_in_force;
use crate::jira::pull::FLAG_FIELD_ID;
use crate::jira::validate::valid_field_id;
use crate::jira::JiraSession;
use serde_json::json;

// A fresh fingerprint for the cache tests: every call returns an equal-but-independent value,
// so a case can rewrite ONE component with struct-update syntax and change nothing else.
fn test_fingerprint() -> CacheFingerprint {
    CacheFingerprint {
        site: "https://team.atlassian.net".to_string(),
        scope: "42".to_string(),
        flag_field: "customfield_10021".to_string(),
        // Spelled out rather than built by field_ids_in_force, so a case that overrides this
        // component compares against an INDEPENDENT statement of the filtered regime.
        field_ids: vec!["status".to_string(), "customfield_10021".to_string()],
        mode: "board".to_string(),
        epoch: 7,
    }
}

// One synthetic history row — enough to tell a populated cache entry from an honestly empty one.
fn test_history(created: &str) -> Value {
    json!({ "created": created, "author": { "displayName": Value::Null }, "items": [] })
}

#[test]
fn changelog_cache_drops_wholesale_on_fingerprint_change_or_disconnect() {
    // The fingerprint is the WHOLE-cache admission gate: each component names a rule the cached
    // histories were built under, so a mismatch means they answer a different question. Salvaging
    // "the entries that still look fine" would be guesswork, so the drop is all-or-nothing.
    let mut entries: std::collections::HashMap<String, (String, Vec<Value>)> =
        std::collections::HashMap::new();
    entries.insert(
        "10001".into(),
        (
            "2026-03-02T09:00:00.000+0000".into(),
            vec![test_history("2026-03-01T09:00:00.000+0000")],
        ),
    );
    entries.insert(
        "10002".into(),
        ("2026-03-02T10:00:00.000+0000".into(), vec![]),
    );
    entries.insert(
        "10003".into(),
        (
            "2026-03-02T11:00:00.000+0000".into(),
            vec![test_history("2026-03-01T11:00:00.000+0000")],
        ),
    );
    let resident: Vec<(&str, &str)> = vec![
        ("10001", "2026-03-02T09:00:00.000+0000"),
        ("10002", "2026-03-02T10:00:00.000+0000"),
        ("10003", "2026-03-02T11:00:00.000+0000"),
    ];
    let cache = ChangelogCache {
        fingerprint: test_fingerprint(),
        entries,
    };

    // An IDENTICAL fingerprint admits the cache — without this the skip never fires and the
    // incremental reduction delivers nothing.
    for &(id, updated) in &resident {
        assert!(
            reusable_histories(Some(&cache), &test_fingerprint(), id, Some(updated)).is_some(),
            "same fingerprint must admit {id}"
        );
    }

    // Each component alone refuses the cache; the comment names what a wrong answer would cost.
    let cases: Vec<(&str, CacheFingerprint)> = vec![
        // Another tenant: reuse would serve one site's issue history under a different site's pull.
        (
            "site",
            CacheFingerprint {
                site: "https://other.atlassian.net".to_string(),
                ..test_fingerprint()
            },
        ),
        // Another board / project key: a different POPULATION, so the cached set is the wrong set.
        (
            "scope",
            CacheFingerprint {
                scope: "43".to_string(),
                ..test_fingerprint()
            },
        ),
        // The resolved Flagged id decides which changelog items are KEPT, so histories cached
        // under the old id carry the wrong flag transitions — silently skewing blocked time.
        (
            "flag_field",
            CacheFingerprint {
                flag_field: "customfield_99999".to_string(),
                ..test_fingerprint()
            },
        ),
        // Board listing vs the project-scoped fallback are two different populations even at the
        // same scope string — the fallback isn't a subset the board cache can answer for.
        (
            "mode",
            CacheFingerprint {
                mode: "project".to_string(),
                ..test_fingerprint()
            },
        ),
        // NAMED ANTI-REGRESSION for cross-account changelog reuse: jira_connect_impl and
        // jira_oauth_select_site_impl REPLACE the session without routing through
        // jira_disconnect, so signing in as a DIFFERENT account on the same site and board
        // leaves every other component equal. Jira applies field- and issue-level security per
        // account, so a wrong answer here serves one account the other account's changelog
        // history on the same board — a permission leak, not merely staleness. The auth epoch
        // (bumped by every install and every disconnect) is what makes that mismatch; that an
        // install DOES bump it is pinned separately by
        // installing_a_new_account_mid_session_refuses_the_previous_accounts_changelogs.
        (
            "epoch",
            CacheFingerprint {
                epoch: 8,
                ..test_fingerprint()
            },
        ),
    ];
    for (name, fp) in &cases {
        // WHOLESALE: every entry is refused, not just the one that looks affected. A partial
        // survival is the defect this pins.
        for &(id, updated) in &resident {
            assert!(
                reusable_histories(Some(&cache), fp, id, Some(updated)).is_none(),
                "a changed {name} must refuse entry {id} too"
            );
        }
    }

    // Disconnect must leave NO issue-derived data resident. jira_disconnect's State<'_, JiraSession>
    // has no public constructor outside a real command dispatch (see the resolve_session test
    // above), so this drives the exact clear seam it calls.
    let js = JiraSession::default();
    *lock_field(&js.changelog_cache) = Some(cache);
    assert_eq!(
        lock_field(&js.changelog_cache)
            .as_ref()
            .map(|c| c.entries.len()),
        Some(3)
    );
    clear_changelog_cache(&js.changelog_cache);
    assert!(
        lock_field(&js.changelog_cache).is_none(),
        "disconnect must leave no cached issue history resident"
    );
    // …and with nothing resident the next pull can only fetch.
    let guard = lock_field(&js.changelog_cache);
    assert!(reusable_histories(
        guard.as_ref(),
        &test_fingerprint(),
        "10001",
        Some("2026-03-02T09:00:00.000+0000")
    )
    .is_none());
}

// The two rules a FILTERED pull rests on, both pure: which fieldIds are in force, and that a
// cache built under one regime can never serve the other. Expectations come from the rules, not
// from a run of the implementation.
#[test]
fn filtered_pull_sends_the_resolved_field_ids_and_a_regime_change_drops_the_cache() {
    // The RESOLVED tenant id, deliberately NOT the default constant: a re-provisioned board
    // stores Flagged elsewhere, and asking for the default there would filter every flag item
    // out of the response — the failure that fabricates creation-to-now blocked intervals.
    let resolved = "customfield_99999";
    assert_ne!(
        resolved, FLAG_FIELD_ID,
        "the fixture id must differ from the default or this proves nothing"
    );
    assert!(
        valid_field_id(resolved),
        "the in-force set only ever carries a validated tenant id"
    );

    // Exactly the two fields anything downstream consumes: `status` is the flow/CFD engine's
    // transport and the resolved id is blocked time's. Status alone is never shippable — it would
    // not merely zero blocked time, it would FABRICATE it — so the flag id is pinned by position.
    let sent = field_ids_in_force(false, resolved);
    // Together with the assert_ne! above, this also pins that the default constant never stands
    // in for the tenant's id — a separate contains() check could not fail independently of it.
    assert_eq!(
        sent,
        vec!["status".to_string(), resolved.to_string()],
        "status + the resolved flag id, in that order"
    );

    // A session that fell back to per-issue applies NO filter: that feed is unfiltered, so an
    // empty set is the honest description of the regime actually in force.
    assert!(
        field_ids_in_force(true, resolved).is_empty(),
        "a fallen-back session sends no fieldIds"
    );

    // …and that is exactly why the set is a fingerprint component: ONE session can serve
    // changelogs under BOTH regimes, so a cache built under filtered bulk answers a different
    // question than an unfiltered per-issue pull and must be refused wholesale.
    let flag = test_fingerprint().flag_field;
    let filtered = CacheFingerprint {
        field_ids: field_ids_in_force(false, &flag),
        ..test_fingerprint()
    };
    let fallen_back = CacheFingerprint {
        field_ids: field_ids_in_force(true, &flag),
        ..test_fingerprint()
    };
    let updated = "2026-03-02T09:00:00.000+0000";
    let mut entries: std::collections::HashMap<String, (String, Vec<Value>)> =
        std::collections::HashMap::new();
    entries.insert(
        "10001".into(),
        (
            updated.into(),
            vec![test_history("2026-03-01T09:00:00.000+0000")],
        ),
    );
    let cache = ChangelogCache {
        fingerprint: filtered,
        entries,
    };

    // The same regime admits — without this the sticky fallback would cost a full re-fetch every
    // pull, which is the amplifier this whole design guards against.
    let same = CacheFingerprint {
        field_ids: field_ids_in_force(false, &flag),
        ..test_fingerprint()
    };
    assert!(
        reusable_histories(Some(&cache), &same, "10001", Some(updated)).is_some(),
        "an unchanged regime must reuse"
    );
    // A regime change refuses, with every other component equal.
    assert!(
        reusable_histories(Some(&cache), &fallen_back, "10001", Some(updated)).is_none(),
        "a cache built under filtered bulk must not serve a per-issue pull"
    );
}

// NAMED ANTI-REGRESSION for the cache's custody invariant (CWE-613). jira_disconnect
// clears the cache but does NOT set `cancel`, and dropping the JS invoke promise doesn't abort
// the Rust task, so a pull can finish AFTER a disconnect (reload the webview mid-pull, which
// resets the JS re-entrancy guard, then Disconnect). An unfenced commit re-installs the whole
// board's histories into process memory — resident on the swap file and in any crash dump —
// after the user asked for them to be gone.
#[test]
fn changelog_cache_commit_is_fenced_against_a_disconnect_mid_pull() {
    let entry = |id: &str| {
        let mut m: std::collections::HashMap<String, (String, Vec<Value>)> =
            std::collections::HashMap::new();
        m.insert(
            id.into(),
            (
                "2026-03-02T09:00:00.000+0000".into(),
                vec![test_history("2026-03-01T09:00:00.000+0000")],
            ),
        );
        m
    };
    let js = JiraSession::default();
    {
        let mut g = lock_field(&js.session);
        g.epoch = 7;
    }

    // Current epoch → the pull seeds the cache, otherwise the incremental skip never fires.
    assert!(commit_cache_if_current(
        &js.changelog_cache,
        &js.session,
        7,
        ChangelogCache {
            fingerprint: test_fingerprint(),
            entries: entry("10001")
        }
    ));
    assert_eq!(
        lock_field(&js.changelog_cache)
            .as_ref()
            .map(|c| c.entries.len()),
        Some(1)
    );

    // Disconnect, in its real order: bump the epoch, then clear.
    {
        let mut g = lock_field(&js.session);
        g.current = None;
        g.epoch += 1;
    }
    clear_changelog_cache(&js.changelog_cache);

    // The pull that was in flight under epoch 7 now commits. It must NOT write, and the slot
    // disconnect emptied must stay empty — "unreachable" is not the same as "gone".
    assert!(!commit_cache_if_current(
        &js.changelog_cache,
        &js.session,
        7,
        ChangelogCache {
            fingerprint: test_fingerprint(),
            entries: entry("10002")
        }
    ));
    assert!(
        lock_field(&js.changelog_cache).is_none(),
        "a superseded pull must never repopulate a cleared cache"
    );
}

#[test]
fn incremental_skip_requires_presence_and_identical_listing_updated() {
    let fp = test_fingerprint();
    let mut entries: std::collections::HashMap<String, (String, Vec<Value>)> =
        std::collections::HashMap::new();
    entries.insert(
        "10001".into(),
        (
            "2026-03-02T09:00:00.000+0000".into(),
            vec![test_history("2026-03-01T09:00:00.000+0000")],
        ),
    );
    entries.insert(
        "10002".into(),
        ("2026-03-02T09:00:00.000+0000".into(), vec![]),
    ); // honestly empty
    entries.insert(
        "10004".into(),
        (
            "2026-12-01T00:00:00.000+0000".into(),
            vec![test_history("2026-11-30T09:00:00.000+0000")],
        ),
    );
    // 10003 is deliberately NOT in the cache: its last fetch failed, so nothing was stored.
    let cache = ChangelogCache {
        fingerprint: test_fingerprint(),
        entries,
    };

    // All three conditions hold → THAT issue's cached histories come back, not merely a yes:
    // the decision and the reuse are one lookup, so a rule that admitted one entry while
    // handing back another's would go red here.
    assert_eq!(
        reusable_histories(
            Some(&cache),
            &fp,
            "10001",
            Some("2026-03-02T09:00:00.000+0000")
        ),
        Some(&vec![test_history("2026-03-01T09:00:00.000+0000")])
    );
    // (a) fingerprint: a mismatch refuses even a perfect entry.
    let other = CacheFingerprint {
        scope: "43".to_string(),
        ..test_fingerprint()
    };
    assert!(reusable_histories(
        Some(&cache),
        &other,
        "10001",
        Some("2026-03-02T09:00:00.000+0000")
    )
    .is_none());
    // …and no cache at all (the first pull of the process) can only fetch.
    assert!(reusable_histories(None, &fp, "10001", Some("2026-03-02T09:00:00.000+0000")).is_none());
    // (b) PRESENCE, not merely the absence of disagreement: nothing about 10003 contradicts the
    // cache, and it still fetches — a failed fetch stored nothing, so there is nothing to reuse.
    assert!(reusable_histories(
        Some(&cache),
        &fp,
        "10003",
        Some("2026-03-02T09:00:00.000+0000")
    )
    .is_none());
    // A present entry with an EMPTY history vec is a real answer (the same "present-but-empty is
    // honest" rule absent_ids rests on), so it skips rather than re-fetching every pull.
    assert_eq!(
        reusable_histories(
            Some(&cache),
            &fp,
            "10002",
            Some("2026-03-02T09:00:00.000+0000")
        ),
        Some(&Vec::<Value>::new())
    );
    // (c) a listing `updated` that moved means the issue changed since we cached it → fetch.
    assert!(reusable_histories(
        Some(&cache),
        &fp,
        "10001",
        Some("2026-03-02T09:05:00.000+0000")
    )
    .is_none());

    // (c) is STRING equality, never a timestamp/clock comparison. Two values where the two
    // comparisons disagree, so converting this to a clock compare goes red here:
    //   • an OLDER listing value — a "cached isn't older, so it's still fresh" watermark would
    //     SKIP, serving stale history for as long as the clock or a bulk edit stays behind.
    assert!(reusable_histories(
        Some(&cache),
        &fp,
        "10004",
        Some("2026-11-30T23:00:00.000+0000")
    )
    .is_none());
    //   • the SAME INSTANT in another offset (01:00+0100 IS 00:00+0000) — parsing calls these
    //     equal and skips; byte equality re-fetches, which cannot be wrong.
    assert!(reusable_histories(
        Some(&cache),
        &fp,
        "10004",
        Some("2026-12-01T01:00:00.000+0100")
    )
    .is_none());

    // The listing value itself comes from flatten_fields' "updated" key, read as a STRING.
    let listed_fields = |u: Value| json!({ "summary": "S", "created": "2026-01-01T00:00:00.000+0000", "updated": u });
    assert_eq!(
        listing_updated(&listed_fields(json!("2026-03-02T09:00:00.000+0000"))),
        Some("2026-03-02T09:00:00.000+0000")
    );
    // Absent, null (flatten_fields writes Null when the field is missing) or non-string can never
    // satisfy (c). There is no fallback to created/statuscategorychangedate…
    assert_eq!(listing_updated(&json!({ "summary": "S" })), None);
    assert_eq!(listing_updated(&listed_fields(Value::Null)), None);
    assert_eq!(
        listing_updated(&listed_fields(json!(1_772_442_000_000_i64))),
        None
    );
    // …so such a row always re-fetches instead of guessing.
    assert!(reusable_histories(
        Some(&cache),
        &fp,
        "10001",
        listing_updated(&listed_fields(Value::Null))
    )
    .is_none());
}

#[test]
fn concurrently_updated_issues_are_kept_out_of_the_cache_commit() {
    // The NAMED anti-regression test for the parity probe's ConcurrentUpdate exclusion, plus the
    // three other rules of the commit walk. Every expectation is derived from the RULE it names,
    // never from a run of cache_commit_entries: what this seam stores decides what the NEXT pull
    // is allowed to skip, so a test that merely recorded today's output would ratify a cache that
    // serves stale history for the life of the session.
    let upd = |id: &str| format!("2026-03-02T09:0{id}:00.000+0000");
    let row = |id: &str, updated: Value| {
        (
            format!("FS-{id}"),
            id.to_string(),
            json!({ "summary": "S", "updated": updated }),
        )
    };
    let listed = vec![
        row("10001", json!(upd("1"))), // ordinary: resolved this pull, usable listing `updated`
        row("10002", json!(upd("2"))), // resolved this pull, but the probe found it CONCURRENTLY UPDATED
        row("10003", json!(upd("3"))), // NOT in `resolved`: its fetch failed this pull
        row("10004", Value::Null),     // resolved this pull, but no usable listing `updated`
    ];
    let mut resolved: std::collections::HashMap<String, Vec<Value>> =
        std::collections::HashMap::new();
    resolved.insert(
        "10001".into(),
        vec![test_history("2026-03-01T09:00:00.000+0000")],
    );
    resolved.insert(
        "10002".into(),
        vec![test_history("2026-03-01T10:00:00.000+0000")],
    );
    resolved.insert("10004".into(), vec![]); // an honestly-empty changelog is still a real answer
    let excluded: std::collections::HashSet<String> = ["10002".to_string()].into_iter().collect();

    let entries = cache_commit_entries(&listed, &resolved, &excluded);

    // THE INVARIANT: an issue the probe found concurrently updated stores NOTHING, even though
    // its histories were resolved this pull and its listing `updated` is perfectly usable. This
    // pull's `updated` is already stale for it, so caching it would let the next pull skip an
    // issue that HAS changed — stale history served for as long as the session lives. Absence is
    // what forces the clean re-fetch.
    assert!(
        !entries.contains_key("10002"),
        "a CONCURRENTLY UPDATED issue must never be cached: absence is what forces the clean re-fetch next pull"
    );
    // An ordinary issue IS cached, tagged BYTE FOR BYTE with THIS pull's listing `updated` — the
    // listing that PRECEDED the fetch it tags. Tagging with a later value is the inversion that
    // makes a changed issue look unchanged forever.
    assert_eq!(
        entries.get("10001"),
        Some(&(upd("1"), vec![test_history("2026-03-01T09:00:00.000+0000")])),
        "an ordinary issue is cached with this pull's listing `updated`, byte for byte, and its own histories"
    );
    // A failed issue (absent from `resolved`) stores nothing, so the next pull re-fetches it —
    // there is no arm that caches an unknown changelog.
    assert!(
        !entries.contains_key("10003"),
        "an issue whose changelog was not ESTABLISHED this pull must not be cached"
    );
    // No usable listing `updated` → no entry: it could never satisfy reusable_histories' (c),
    // and an entry that can only ever miss is a lie about what we know.
    assert!(
        !entries.contains_key("10004"),
        "an issue with no usable listing `updated` must not be cached"
    );
    assert_eq!(
        entries.len(),
        1,
        "10001 alone is committed; the other three are each excluded by their own rule"
    );

    // The exclusion is the ONLY thing keeping 10002 out: same listing, same resolved histories,
    // an EMPTY excluded set, and it is cached exactly like 10001. So a commit walk that dropped
    // the exclusion would go red on the assertion above rather than quietly caching a stale tag.
    let unexcluded = cache_commit_entries(&listed, &resolved, &std::collections::HashSet::new());
    assert_eq!(
        unexcluded.get("10002"),
        Some(&(upd("2"), vec![test_history("2026-03-01T10:00:00.000+0000")])),
        "10002 is otherwise a perfectly cacheable issue — only the probe's verdict keeps it out"
    );
    assert_eq!(
        unexcluded.len(),
        2,
        "dropping the exclusion admits exactly one more issue"
    );

    // An id excluded but never listed changes nothing, and an empty listing commits an empty
    // cache rather than carrying anything forward.
    let stranger: std::collections::HashSet<String> = ["99999".to_string()].into_iter().collect();
    assert_eq!(
        cache_commit_entries(&listed, &resolved, &stranger).len(),
        2,
        "an unlisted excluded id excludes nothing"
    );
    assert!(
        cache_commit_entries(&[], &resolved, &excluded).is_empty(),
        "nothing listed → nothing committed"
    );
}
