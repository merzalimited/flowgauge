use std::sync::atomic::{AtomicBool, Ordering};

use super::failure::JiraFailure;
use super::listing::{listing_flagged, listing_updated};
use super::transport::{
    get_json, parse_page_meta, post_json, startat_done, RequestAuth, MAX_CHANGELOG_PAGES, PACE,
};
use crate::diagnostics::event_line;
use crate::time::{cancellable_sleep, iso_utc_from_epoch_ms};
use futures_util::stream::{self, StreamExt};
use serde_json::{json, Value};

// The error kind a bulk drain returns when one of its batches omitted an issue the listing proves
// has moved (see moved_since_creation and omitted_movers): a working endpoint filtered on `status`
// cannot omit such an issue, so one is proof the drain is broken (a tenant with bulkfetch disabled,
// or a gateway answering an empty list with 200), never an absence to resolve per issue. File-scope
// so the drain that raises it and the run_pull arm that makes it sticky read one name.
pub(super) const BULK_OMITS_MOVED: JiraFailure = JiraFailure::ChangelogBulkOmitsMoved;
// Bounded concurrency for the per-issue changelog fetch. Atlassian permits modest parallelism for
// API-token (Basic auth) traffic — the binding limit is the per-tenant per-second BURST ceiling
// (~100 GET/s), with NO documented max-concurrent-connection cap; only concurrency used to BYPASS
// limits is cautioned against (developer.atlassian.com/cloud/jira/platform/rate-limiting/). 5
// in-flight keeps us an order of magnitude under the burst ceiling and get_json's per-request 429/backoff self-throttles.
const CHANGELOG_CONCURRENCY: usize = 5;
// The impediment-flag predicate, matched by the RESOLVED (tenant-specific) field id — the SAME id
// flatten_fields uses for the current-flag bool — so a board where Flagged lives at a non-default
// custom-field id still yields its blocked-time changelog. A 'flag'-prefixed label is kept as a
// secondary heuristic but is NOT relied on: the changelog `field` label is localizable/tenant-specific,
// so a renamed/translated Flagged field would slip past it — the id match is the portable signal.
// `flag_field` is the caller's resolved id, already defaulted to FLAG_FIELD_ID when the
// tenant lookup failed. Single-sourced against the JS jiraIsFlagItem twin via
// fixtures/flag_predicate_conformance.json — see flag_predicate_conforms_to_shared_fixture in
// src/jira/changelog/tests.rs.
fn is_flag_item(it: &Value, flag_field: &str) -> bool {
    let field = it.get("field").and_then(|v| v.as_str()).unwrap_or("");
    let field_id = it.get("fieldId").and_then(|v| v.as_str()).unwrap_or("");
    field_id == flag_field || field.to_ascii_lowercase().starts_with("flag")
}

// An item we keep: a status transition (the flow/CFD engine's transport, not flag-matching), or the
// impediment flag (see is_flag_item).
fn keep_item(it: &Value, flag_field: &str) -> bool {
    let field = it.get("field").and_then(|v| v.as_str()).unwrap_or("");
    field == "status" || is_flag_item(it, flag_field)
}

// How many (issues, items) in a set of canonical histories were kept by is_flag_item's LABEL branch
// alone — a 'flag'-prefixed label under a fieldId that is not the resolved one. Non-zero means one
// of two things: the resolved Flagged id is wrong, or the tenant carries a second flag-labelled
// field the predicate already treats as the flag on this feed and on CSV import. Either way it is
// exactly what the bulk endpoint's `fieldIds` filter drops before keep_item runs, so blocked time
// computed on the bulk path silently misses history the per-issue feed would recover. Only the per-issue
// feed can see these items, so the resolver that owns that feed counts them on every fetch it
// performs — deterministic, no sampling, no extra request. Pure, so it is unit-tested with
// no network.
fn flag_id_mismatches(
    histories: &std::collections::HashMap<String, Vec<Value>>,
    flag_field: &str,
) -> (usize, usize) {
    let mut issues = 0usize;
    let mut items = 0usize;
    for histories in histories.values() {
        let hits = histories
            .iter()
            .filter_map(|h| h.get("items").and_then(|v| v.as_array()))
            .flatten()
            .filter(|it| {
                // A missing or empty fieldId is no evidence about the id at all — the label net
                // legitimately keeps such an item — so only a PRESENT foreign id counts.
                it.get("fieldId")
                    .and_then(|v| v.as_str())
                    .is_some_and(|field_id| !field_id.is_empty() && field_id != flag_field)
                    && is_flag_item(it, flag_field)
            })
            .count();
        if hits > 0 {
            issues += 1;
            items += hits;
        }
    }
    (issues, items)
}

// Accept-window for an epoch-milliseconds `created`. The FLOOR is load-bearing, not decorative: it
// sits ~500x above any epoch-SECONDS value this decade, so a seconds-encoded timestamp is rejected
// loudly instead of silently decoding to a wrong 1970s instant. Atlassian's own changelog example
// value, 1492070429, is exactly that case — it would otherwise land on 1970-01-18 and quietly
// corrupt every dwell metric. The ceiling tolerates tenant/host clock skew without accepting a
// value that can only be a different encoding.
const CHANGELOG_MIN_EPOCH_MS: i64 = 978_307_200_000; // 2001-01-01T00:00:00Z
const CHANGELOG_FUTURE_SLACK_MS: i64 = 86_400_000; // +1 day

// The pull reads the wall clock (now_ms) ONCE, in the caller, and threads it down, so the
// normalisers below stay pure (clock-free → unit-testable against a fixed `now`) and one pull
// can't drift its accept-window mid-flight. A pre-1970 system clock yields 0, which rejects
// everything — the fail-loud direction.

// `created` as the JS date parser must see it: an ISO string. The per-issue /changelog endpoint
// returns one already, so it passes through VERBATIM (offset and all); the bulk changelog endpoint
// returns epoch MILLISECONDS instead, measured on two independent live tenants, even though
// Atlassian's OpenAPI spec types both as a string. Anything else is a loud Err — the issue is named
// as failed rather than shipped with an empty transition date. Contract
// pinned by fixtures/changelog_created_conformance.json — see changelog_created_conforms_to_shared_fixture.
fn normalize_history_created(v: &Value, now_ms: i64) -> Result<Value, JiraFailure> {
    if v.is_string() {
        return Ok(v.clone());
    }
    // as_i64 is None for floats and non-numbers, so only a true integer reaches the window.
    match v.as_i64() {
        Some(n) if (CHANGELOG_MIN_EPOCH_MS..=now_ms + CHANGELOG_FUTURE_SLACK_MS).contains(&n) => {
            Ok(Value::String(iso_utc_from_epoch_ms(n)))
        }
        _ => Err(JiraFailure::ChangelogBadTimestamp),
    }
}

// The ONE place a changelog history object is built. Every fetch path goes through here, so no path
// can ship a history whose `created` skipped normalisation. Ok(None) = an all-noise history
// (description/assignee edits): dropped silently even if its timestamp is garbage, which keeps the
// fail-loud blast radius on the histories we actually consume.
fn build_history(h: &Value, flag_field: &str, now_ms: i64) -> Result<Option<Value>, JiraFailure> {
    let items: Vec<Value> = h
        .get("items")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|it| keep_item(it, flag_field))
                .map(|it| {
                    json!({
                        "field": it.get("field").cloned().unwrap_or(Value::Null),
                        "fieldId": it.get("fieldId").cloned().unwrap_or(Value::Null),
                        "fromString": it.get("fromString").cloned().unwrap_or(Value::Null),
                        "toString": it.get("toString").cloned().unwrap_or(Value::Null),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    if items.is_empty() {
        return Ok(None); // keeps the payload small
    }
    let created = normalize_history_created(h.get("created").unwrap_or(&Value::Null), now_ms)?;
    Ok(Some(json!({
        "created": created,
        "author": { "displayName": h.get("author").and_then(|a| a.get("displayName")).cloned().unwrap_or(Value::Null) },
        "items": items,
    })))
}

// One page of the per-issue /changelog feed → canonical histories, appended in page order. Pure so
// it can be asserted against its bulk twin (see bulk_and_per_issue_parsers_agree_across_forced_pagination).
// Borrows the page array (most items are description/assignee noise dropped below) rather than
// cloning the whole page on every issue's hot loop.
fn collect_per_issue_page(
    page: &Value,
    flag_field: &str,
    now_ms: i64,
    out: &mut Vec<Value>,
) -> Result<(), JiraFailure> {
    // A missing, null or non-array `values` is a MALFORMED page, not an empty one: the drain reads
    // the same field for its page size, so a lenient read here counts zero, ends the drain and ships
    // the issue with an empty changelog. Its own kind, distinct from the
    // bulk twin's, so the diagnostic line can tell the two transports apart. An explicitly EMPTY
    // array stays a legitimate page — that is how the drain terminates normally.
    let values = page
        .get("values")
        .and_then(|v| v.as_array())
        .ok_or(JiraFailure::ChangelogPageShape)?;
    for h in values {
        // Constructs nothing itself: build_history is the single seam (drops noise-only
        // histories, and a bad `created` fails this issue rather than faking a date).
        if let Some(history) = build_history(h, flag_field, now_ms)? {
            out.push(history);
        }
    }
    Ok(())
}

// One page of /changelog/bulkfetch → canonical histories APPENDED per issueId, plus the next page
// cursor. The append is load-bearing: bulk pagination sorts by changelog date AND issue id, so one
// issue's histories routinely span several pages (measured: 22 histories across 11 pages for a
// single issue). An insert here would silently truncate history and corrupt every dwell metric.
// A malformed page (no issueChangeLogs array, or an entry with no string issueId or no
// changeHistories array) is a page-level Err rather than a silent short read — the pull turns that
// into a whole-pull fallback.
fn flatten_bulk_page(
    page: &Value,
    flag_field: &str,
    now_ms: i64,
    out: &mut std::collections::HashMap<String, Vec<Value>>,
) -> Result<Option<String>, JiraFailure> {
    let logs = page
        .get("issueChangeLogs")
        .and_then(|v| v.as_array())
        .ok_or(JiraFailure::ChangelogBulkShape)?;
    for entry in logs {
        let issue_id = entry
            .get("issueId")
            .and_then(|v| v.as_str())
            .ok_or(JiraFailure::ChangelogBulkShape)?;
        // The same page-level Err as its two siblings above, for the field that carries the actual
        // history: a missing, null or non-array changeHistories would otherwise leave the entry
        // created below with an empty vec, which downstream is indistinguishable from an ANSWERED
        // issue that never moved. An explicitly EMPTY
        // array is still a legitimate present-but-empty answer, which absent_ids rests on.
        let changes = entry
            .get("changeHistories")
            .and_then(|v| v.as_array())
            .ok_or(JiraFailure::ChangelogBulkShape)?;
        let histories = out.entry(issue_id.to_string()).or_default();
        for h in changes {
            if let Some(history) = build_history(h, flag_field, now_ms)? {
                histories.push(history);
            }
        }
    }
    Ok(page
        .get("nextPageToken")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string()))
}

// The bulk drain's accumulator, and the reason a batch gets its OWN map. flatten_bulk_page APPENDS,
// because one issue's histories legitimately span several pages of the SAME batch. Under the threat
// model retain_requested exists for — a response may carry ids we did not ask for — a batch that
// volunteers an EARLIER batch's id would append a SECOND copy of that id's histories into a shared
// map: duplicated transitions, double-counted dwell, and nothing names it. A gate applied to the
// whole request cannot see that, because the volunteered id IS one we asked for, just not here.
// So pages land in the current batch's map and the gate runs at the BATCH boundary, where the
// untrusted response actually enters. The same boundary carries the omission proof (see
// omitted_movers): a batch judged there catches a drain whose LATER batch alone answered for nobody,
// which a whole-drain verdict would wave through. Pure, so both rules are unit-tested (see
// a_volunteered_id_from_another_batch_cannot_append_to_it and
// a_batch_omitting_a_proven_mover_fails_at_its_own_boundary).
#[derive(Default)]
struct BulkDrain {
    out: std::collections::HashMap<String, Vec<Value>>,
    batch: std::collections::HashMap<String, Vec<Value>>,
}

impl BulkDrain {
    // One page of the CURRENT batch, plus its next-page cursor.
    fn page(
        &mut self,
        page: &Value,
        flag_field: &str,
        now_ms: i64,
    ) -> Result<Option<String>, JiraFailure> {
        flatten_bulk_page(page, flag_field, now_ms, &mut self.batch)
    }

    // The batch boundary, twice over: the omission proof against the ids THIS batch asked for, then
    // the requested-id gate and the merge. A batch that omitted a proven mover is Err(how many) and
    // its map is DISCARDED, never merged: the drain is about to be abandoned as a whole, and leaving
    // the map in place would make batch isolation the caller's discipline instead of this type's.
    // The chunks are DISJOINT (issue_ids carries one id per listed key), so a retained batch map can
    // never collide with an earlier one and extend cannot overwrite an answer we already have.
    fn end_batch(
        &mut self,
        batch: &[String],
        moved: &std::collections::HashSet<String>,
    ) -> Result<(), usize> {
        let fetched = std::mem::take(&mut self.batch);
        let omitted = omitted_movers(batch, &fetched, moved);
        if omitted > 0 {
            return Err(omitted);
        }
        self.out.extend(retain_requested(fetched, batch));
        Ok(())
    }

    fn finish(self) -> std::collections::HashMap<String, Vec<Value>> {
        self.out
    }
}

// The fieldIds regime in force for a pull — the ONE place the set is spelled, read by both the bulk
// request body and the cache fingerprint so the two can never disagree. Pure and total, so the rule
// is unit-tested with no network (see filtered_pull_sends_the_resolved_field_ids_…).
//
// Filtering is the whole point of the bulk migration: measured on a live tenant, bulk WITHOUT
// fieldIds saves only ~11% (Atlassian charges a point per object RETURNED, and bulk does not reduce
// the object count — filtering does), while bulk WITH this set plus the absent-vs-empty resolver
// measured ~2.27x. `status` is the flow/CFD engine's transport and the resolved flag id is blocked
// time's; nothing else downstream is consumed. Status ALONE would never be shippable, not even as an
// intermediate state: it would not merely zero blocked time, it would make the JS read "currently
// flagged + zero flag events" as flagged-at-CREATION and fabricate a creation-to-now blocked
// interval for every flagged issue. `flag_field` is the caller's resolved, already-validated tenant
// id (see valid_field_id), never the default constant and never the localizable label.
//
// Two ids, comfortably inside the endpoint's documented `fieldIds` maxItems of 10.
//
// EMPTY once the session has fallen back to the per-issue feed (see bulk_disabled_for): that feed is
// unfiltered, and saying so is what makes the fingerprint drop a cache built under the other regime.
pub(super) fn field_ids_in_force(bulk_disabled: bool, flag_field: &str) -> Vec<String> {
    if bulk_disabled {
        return Vec::new();
    }
    vec!["status".to_string(), flag_field.to_string()]
}

// The ONE seam that reads the sticky disable (see JiraSession::bulk_disabled_epoch): is bulk off for
// a pull running under `pull_epoch`? Pure and total, so the whole rule is testable with no network.
// The judgement binds only the epoch it was made under, so ANY epoch bump — a login attempt, an
// install, a disconnect — re-enables bulk structurally, with no reset for a future session-replacing
// path to forget to call. It also fences a superseded pull's own verdict out for free: the recording
// pull stamps the epoch it ran under, exactly as commit_cache_if_current requires of the cache.
pub(super) fn bulk_disabled_for(judged_epoch: Option<u64>, pull_epoch: u64) -> bool {
    judged_epoch == Some(pull_epoch)
}

// Every listed issue's changelog in as few round trips as the endpoint allows: batches of issue ids,
// each batch drained to exhaustion by nextPageToken, gated at its own boundary and merged into one
// issueId → histories map. `moved` is the listing's own proof of which requested ids a working drain
// MUST answer for (see moved_since_creation); a batch that omits one ends the drain with
// BULK_OMITS_MOVED before any later batch is requested, and the caller takes the whole-pull fallback.
// The batch size is deliberately HALF the documented 1000 hard cap for issueIdsOrKeys, so a tenant
// that counts the cap differently can't turn a whole pull into a 400.
#[allow(clippy::too_many_arguments)] // each input is a distinct pull-scoped fact; a struct would be a single-use bundle
pub(super) async fn fetch_changelog_bulk(
    client: &reqwest::Client,
    base: &str,
    auth: &RequestAuth,
    issue_ids: &[String],
    moved: &std::collections::HashSet<String>,
    field_ids: &[String],
    flag_field: &str,
    now_ms: i64,
    cancel: &AtomicBool,
) -> Result<std::collections::HashMap<String, Vec<Value>>, JiraFailure> {
    const BATCH: usize = 500;
    let url = reqwest::Url::parse(&format!("{base}/rest/api/3/changelog/bulkfetch"))
        .map_err(|_| JiraFailure::BadUrl)?;
    let mut drain = BulkDrain::default();
    for batch in issue_ids.chunks(BATCH) {
        let mut next: Option<String> = None;
        let mut pages: u32 = 0;
        loop {
            // `fieldIds` is what makes the migration actually cheaper (see field_ids_in_force), and
            // the caller hands it in so the request and the cache fingerprint read one seam. Whether
            // it filters ITEMS within a history or returns the whole history is measured-unknown and
            // deliberately recorded as unverified: keep_item still runs downstream over every
            // returned item, which is what makes THAT question not matter.
            //
            // What keep_item can NOT rescue here is its own label branch. It keeps an item whose
            // `field` LABEL starts with "flag" even when the fieldId does not match, as a secondary
            // net for a tenant whose Flagged id resolved WRONGLY. The server filters by id only, so
            // under fieldIds that net is unreachable on this path while staying live on the
            // per-issue feed and on CSV import. The asymmetry is deliberate and detected rather than
            // prevented: every per-issue fetch counts such items deterministically
            // (flag_id_mismatches), and the parity probe compares the two transports.
            let mut body =
                json!({ "issueIdsOrKeys": batch, "maxResults": 1000, "fieldIds": field_ids });
            // The cursor is sent ONLY once the server has handed one back — an explicit null on
            // the first request is not the documented shape.
            if let Some(token) = &next {
                body["nextPageToken"] = Value::String(token.clone());
            }
            let page = post_json(
                client,
                url.clone(),
                auth,
                "/changelog/bulkfetch",
                &body,
                cancel,
            )
            .await?;
            next = drain.page(&page, flag_field, now_ms)?;
            if next.is_none() {
                break;
            }
            pages += 1;
            if pages >= MAX_CHANGELOG_PAGES {
                return Err(JiraFailure::ChangelogOverflow); // pathological cursor — mirrors fetch_changelog
            }
            cancellable_sleep(PACE, cancel)
                .await
                .map_err(|_| JiraFailure::Cancelled)?;
        }
        if let Err(movers) = drain.end_batch(batch, moved) {
            // Counts only, never a key: how big the batch was and how many proven movers it omitted.
            log::info!(
                "{}",
                event_line(
                    "changelog bulk proof",
                    &format!("requested={} omitted-movers={movers}", batch.len())
                )
            );
            return Err(BULK_OMITS_MOVED);
        }
    }
    Ok(drain.finish())
}

// Which requested ids a bulk drain did NOT answer for. Computed against the REQUESTED list, so an
// id the response volunteers that we never asked for can neither shrink the absent set nor appear
// in it. It can still sit in the BATCH's map — dropping it there is retain_requested's job, not this
// one's. An id present with an EMPTY vec is PRESENT, not absent: flatten_bulk_page
// creates the entry for any issue the response carried, so present-but-empty is an honest "no
// changelog" while absent is genuinely unknown — the distinction the per-issue resolution rests on.
pub(super) fn absent_ids(
    requested: &[String],
    bulk: &std::collections::HashMap<String, Vec<Value>>,
) -> Vec<String> {
    requested
        .iter()
        .filter(|id| !bulk.contains_key(*id))
        .cloned()
        .collect()
}

// How many of THIS batch's requested ids the response never mentioned although the listing proves
// they moved (see moved_since_creation). A working endpoint filtered on `status` cannot omit such
// an issue, so one is proof the batch is broken, not an absence to resolve per issue — and routing
// it through the absent-set resolver would turn one disabled endpoint into N per-issue resolutions
// that each look individually fine, with no `changelog bulk fallback` line to say the saving stopped
// being delivered. Judged against the requested ids so a volunteered id can neither
// add to nor shrink it; present with an EMPTY vec is an answer (absent_ids' contract) and never
// counts. Pure, so the boundary is unit-tested with no network.
fn omitted_movers(
    requested: &[String],
    fetched: &std::collections::HashMap<String, Vec<Value>>,
    moved: &std::collections::HashSet<String>,
) -> usize {
    absent_ids(requested, fetched)
        .iter()
        .filter(|id| moved.contains(*id))
        .count()
}

// The requested-id gate one drained BATCH passes through before it merges (see BulkDrain).
// flatten_bulk_page creates an entry for EVERY id the response carries, so an id this batch did not
// ask for is a live hazard twice over: HashMap::extend OVERWRITES on collision, so an id we never
// requested at all could replace a cache HIT's complete history with whatever the response
// volunteered, and an id belonging to ANOTHER batch would have its histories appended to. Both are
// an unnamed corruption of a changelog we already had right. Only ever DROPS: a requested id absent
// from the map stays absent, so the failed/absent accounting downstream is untouched.
fn retain_requested(
    fetched: std::collections::HashMap<String, Vec<Value>>,
    requested: &[String],
) -> std::collections::HashMap<String, Vec<Value>> {
    let want: std::collections::HashSet<&str> = requested.iter().map(|s| s.as_str()).collect();
    fetched
        .into_iter()
        .filter(|(id, _)| want.contains(id.as_str()))
        .collect()
}

// One issue's COMPARABLE changelog content, for the continuous parity probe: the history COUNT plus
// an ORDER-INSENSITIVE multiset of the kept items. Two deliberate omissions and one deliberate
// encoding, all load-bearing:
//
// `created` is EXCLUDED. normalize_history_created passes a per-issue ISO string through verbatim
// but converts a bulk epoch, so the SAME event renders `2026-07-28T00:53:20.456Z` from bulk and
// `2026-07-28T01:53:20.456+0100` from the per-issue feed. A probe that compared it would return
// Mismatch on every real pull that has any history at all. That exclusion is sound, not merely
// tolerated: the failure this probe hunts is a fieldIds filter silently dropping flag items, and
// filtering SELECTS, it never rewrites a timestamp. Instant-level correctness is already owned by
// normalize_history_created's accept window and fixtures/changelog_created_conformance.json. The
// residual blind spot — a bulk-side epoch that is wrong but still inside the window — has no
// fieldIds-related cause and no cheap guard, and is knowingly accepted here.
//
// ORDER is excluded because the two transports page differently (bulk sorts by changelog date AND
// issue id, so one issue's histories interleave with another's across pages); a differing arrival
// order is not a content difference and must not false-alarm.
//
// The COUNT is included so a whole dropped history is still caught when its items happen to
// duplicate another history's — the multiset alone cannot see that.
//
// Each field is encoded as its JSON rendering rather than as_str().unwrap_or(""): the measured flag
// ON event carries `fromString` as the literal STRING "null" while other items carry a JSON null,
// and collapsing those to one token would make a real content difference invisible.
fn probe_signature(histories: &[Value]) -> (usize, Vec<[String; 4]>) {
    let mut items: Vec<[String; 4]> = histories
        .iter()
        .filter_map(|h| h.get("items").and_then(|v| v.as_array()))
        .flatten()
        .map(|it| {
            let at = |k: &str| it.get(k).unwrap_or(&Value::Null).to_string();
            [at("field"), at("fieldId"), at("fromString"), at("toString")]
        })
        .collect();
    items.sort();
    (histories.len(), items)
}

#[derive(Debug, PartialEq)]
pub(super) enum ProbeVerdict {
    Agree,
    ConcurrentUpdate, // the issue genuinely changed mid-pull; the two transports honestly differ
    Mismatch,         // the fail-loud verdict: different content, and the issue did not change
}

// The probe's adjudication for one sampled issue. Equality is checked FIRST, so the healthy path
// both reads as Agree and needs no `bulk_recheck` at all — the caller only fetches one once this
// returns something else, which is why a healthy pull pays ZERO RE-FETCH requests. It still pays the
// probe's own per-issue sample; that is the probe's standing cost, and this is not it.
//
// `bulk_recheck` is a FRESH bulk answer for this one issue, and the only thing that can excuse a
// disagreement: it excuses one exactly when it agrees with the per-issue data already in hand, i.e.
// when both transports agree once both are read AFTER the edit, which is what a genuine mid-pull
// change looks like. A `fieldIds` filter that dropped items drops them on EVERY bulk request, so a
// re-fetch still disagrees and the break cannot be masked by concurrent activity. It compares like
// with like — bulk against per-issue, the two things the probe exists to compare — so no timestamp
// is compared across endpoints in either direction.
//
// One race is knowingly accepted rather than guarded: a SECOND change landing between the per-issue
// fetch and the re-fetch leaves the re-fetch still disagreeing, so a real concurrent update reads as
// Mismatch. It is rare, it errs toward the expensive-but-safe direction, and bounding it further
// would cost more requests than the probe saves.
//
// `None` — no re-fetch yet, or a re-fetch that answered for other ids but not this one — folds into
// the same Mismatch arm rather than an unreachable panic, because an id bulk answered once and then
// did not answer at all is not agreement. The caller does pass None on a disagreement, deliberately:
// its first call is how it DISCOVERS one, and it only pays for a re-fetch once that call returns
// something other than Agree.
pub(super) fn probe_verdict(
    bulk: &[Value],
    per_issue: &[Value],
    bulk_recheck: Option<&[Value]>,
) -> ProbeVerdict {
    let truth = probe_signature(per_issue);
    if probe_signature(bulk) == truth {
        return ProbeVerdict::Agree;
    }
    match bulk_recheck {
        Some(fresh) if probe_signature(fresh) == truth => ProbeVerdict::ConcurrentUpdate,
        _ => ProbeVerdict::Mismatch,
    }
}

// How many issues one pull's parity probe re-fetches. 3 is the steady cost; the widened sample is
// reached only when NO bulk-answered issue is currently flagged (see probe_sample).
const PROBE_SAMPLE: usize = 3;
const PROBE_SAMPLE_UNFLAGGED: usize = 10;

// WHICH issues the parity probe re-fetches per issue to check the bulk response against. Pure and
// total, so the whole rule is unit-tested with no network.
//
// POPULATION — only ids THIS pull's bulk drain answered (`bulk` is the PRE-MERGE drain map). A cache
// hit or an id the absent-resolver already fetched per issue would compare the per-issue feed with
// itself and prove nothing about the bulk response this pull received. That confinement is also what
// makes a steady-state repeat pull cost ~nothing: no bulk request, no probe. An issue whose listing
// carries no usable `updated` is excluded too. probe_verdict re-checks by re-fetching
// through bulk and reads no `updated` at all, so the exclusion is not needed. It is left standing rather than widened here — it only
// makes the population strictly SMALLER, never admits a case the probe can't adjudicate — and
// widening it is a behaviour change this seam's own test owns.
//
// ORDER — currently FLAGGED first (the LISTING's own flag bool, see listing_flagged), then
// highest CHURN (the histories the drain returned for it), then issue id. Flagged issues are where a
// fieldIds filter that dropped flag items would show up; high-churn issues carry the most items to
// disagree on; the id tiebreak makes the order total, so the same pull always samples the same
// issues however the listing arrived.
//
// SIZE — PROBE_SAMPLE, widening to PROBE_SAMPLE_UNFLAGGED only when NO eligible issue is flagged:
// that is precisely the pull where no flagged issue CAN be sampled, so the probe has to widen to
// have any chance of catching a dropped flag item. The trigger reads the LISTING's flag bools, never
// a count of flag items in the changelog — otherwise a possibly-broken filter would help decide how
// hard to check itself — and it is scoped to the issues the probe could actually sample, never the
// whole listing: a flagged issue bulk didn't answer for (or one with no usable `updated`) cannot
// carry the flagged case either, so letting it suppress the widening would defeat it.
pub(super) fn probe_sample(
    listed: &[(String, String, Value)],
    bulk: &std::collections::HashMap<String, Vec<Value>>,
) -> Vec<String> {
    let mut eligible: Vec<(bool, usize, &str)> = listed
        .iter()
        .filter_map(|(_, id, fields)| {
            let histories = bulk.get(id)?;
            listing_updated(fields)?;
            Some((listing_flagged(fields), histories.len(), id.as_str()))
        })
        .collect();
    eligible.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)).then(a.2.cmp(b.2)));
    let size = if eligible.iter().any(|(flagged, _, _)| *flagged) {
        PROBE_SAMPLE
    } else {
        PROBE_SAMPLE_UNFLAGGED
    };
    eligible
        .into_iter()
        .take(size)
        .map(|(_, _, id)| id.to_string())
        .collect()
}

async fn fetch_changelog(
    client: &reqwest::Client,
    base: &str,
    auth: &RequestAuth,
    key: &str,
    flag_field: &str,
    now_ms: i64,
    cancel: &AtomicBool,
) -> Result<Vec<Value>, JiraFailure> {
    let mut histories: Vec<Value> = Vec::new();
    let mut start_at: u64 = 0;
    let mut pages: u32 = 0;
    loop {
        let url = reqwest::Url::parse_with_params(
            &format!("{base}/rest/api/3/issue/{key}/changelog"),
            &[("maxResults", "100"), ("startAt", &start_at.to_string())],
        )
        .map_err(|_| JiraFailure::BadUrl)?;
        let page = get_json(client, url, auth, "/changelog", cancel).await?;
        // Parse FIRST, so a malformed `values` fails this issue rather than reaching the page-size
        // read below as a zero that would quietly end the drain.
        collect_per_issue_page(&page, flag_field, now_ms, &mut histories)?;
        let n = page
            .get("values")
            .and_then(|v| v.as_array())
            .map_or(0, |a| a.len()) as u64;
        // Shared termination: isLast / empty / a PRESENT total (changelog reliably carries one).
        if startat_done(&parse_page_meta(&page), start_at, n) {
            break;
        }
        start_at += n;
        pages += 1;
        if pages >= MAX_CHANGELOG_PAGES {
            return Err(JiraFailure::ChangelogOverflow); // pathological cursor — record as a failed issue
        }
        cancellable_sleep(PACE, cancel)
            .await
            .map_err(|_| JiraFailure::Cancelled)?;
    }
    Ok(histories)
}

// The per-issue changelog drain with BOUNDED CONCURRENCY (CHANGELOG_CONCURRENCY), shared by BOTH
// callers that need it — the whole-pull fallback when the bulk endpoint fails, and the resolution
// of ids a successful bulk drain left absent — so the two can't drift on cancellation, pacing, or
// how a failed issue is recorded. Results arrive OUT OF ORDER, so the map is keyed by issue ID (not
// key) to match the bulk map it merges into. Returns (id → histories, failure KINDS). A failed
// issue is simply absent from the map, which the caller's build_issue_row walk then names by key —
// one naming seam, so a failure can never be counted twice; completeness is enforced
// there, not here). Each request still honours 429/Retry-After + capped exponential backoff +
// jitter inside get_json, so the window self-throttles under load without a dynamic resize.
// `on_progress` gets the running done-count; the caller owns the integer-percent throttling.
#[allow(clippy::too_many_arguments)] // same honest seam as fetch_changelog_bulk, plus the progress sink
pub(super) async fn resolve_changelogs_per_issue(
    client: &reqwest::Client,
    base: &str,
    auth: &RequestAuth,
    flag_field: &str,
    now_ms: i64,
    cancel: &AtomicBool,
    path: &'static str,
    targets: &[(String, String)],
    mut on_progress: impl FnMut(usize),
) -> Result<(std::collections::HashMap<String, Vec<Value>>, Vec<String>), JiraFailure> {
    let mut out: std::collections::HashMap<String, Vec<Value>> = std::collections::HashMap::new();
    let mut kinds: Vec<String> = Vec::new();
    let mut done = 0usize;
    let mut stopped: Option<JiraFailure> = None;
    // Feed the stream OWNED targets: a closure whose argument is a reference makes its async block
    // higher-ranked over that reference's lifetime, which the #[tauri::command] caller can't satisfy
    // ("implementation of FnOnce is not general enough"). client/base/auth/cancel stay shared
    // references (concrete lifetimes) so the concurrent futures share them.
    let mut stream = stream::iter(targets.iter().cloned().map(|(key, id)| async move {
        // Poll the cancel bit before issuing so a cancel stops not-yet-started fetches
        // promptly; an in-flight fetch_changelog also polls it inside its paced sleeps.
        if cancel.load(Ordering::SeqCst) {
            return (id, Err::<Vec<Value>, JiraFailure>(JiraFailure::Cancelled));
        }
        let res = fetch_changelog(client, base, auth, &key, flag_field, now_ms, cancel).await;
        (id, res)
    }))
    .buffer_unordered(CHANGELOG_CONCURRENCY);
    while let Some((id, res)) = stream.next().await {
        match res {
            Ok(histories) => {
                out.insert(id, histories);
            }
            // A cancel, or the shared Jira allowance running out, from any in-flight fetch ends
            // the whole pull: stop draining, drop the stream (which cancels the remaining buffered
            // futures — plain futures, not spawned tasks), and discard the partial (rendering half
            // a board would corrupt throughput/WIP/cycle). Every further issue would draw the same
            // refusal from the spent allowance.
            Err(e @ (JiraFailure::Cancelled | JiraFailure::SharedPoolExhausted { .. })) => {
                stopped = Some(e);
                break;
            }
            // Keep the distinct error KIND, so the caller's diagnostic line can tell a
            // systemic collapse from a few flaky issues. The KEY is not recorded here — leaving the
            // id out of `out` is what names the issue, once, in the caller's emit walk.
            Err(e) => kinds.push(e.to_string()),
        }
        done += 1;
        on_progress(done);
    }
    drop(stream); // abort any still-buffered changelog futures (a no-op once fully drained)
    if cancel.load(Ordering::SeqCst) {
        return Err(JiraFailure::Cancelled);
    }
    if let Some(e) = stopped {
        return Err(e);
    }
    // Every per-issue path (the absent-set resolver, the probe's ground truth, the whole-pull
    // fallback, the parity re-resolve) lands here with UNFILTERED items in hand, so this is the one
    // seam that can see a flag item the label net kept under a foreign id (see flag_id_mismatches).
    // One line per CALL, tagged with `path` (which of those fetches this was): a parity-mismatch
    // pull resolves overlapping target sets up to three times, and the tag is what stops a reader
    // of the diagnostics tail summing lines that describe the same issues, or mistaking a superseded
    // attempt's line for the pull's result. Counts only — never a key — in the same discipline as
    // the `changelog errors` line.
    let (issues, items) = flag_id_mismatches(&out, flag_field);
    if issues > 0 {
        log::info!(
            "{}",
            event_line(
                "changelog flag id mismatch",
                &format!("path={path} issues={issues} items={items}")
            )
        );
    }
    Ok((out, kinds))
}

#[cfg(test)]
mod tests;
