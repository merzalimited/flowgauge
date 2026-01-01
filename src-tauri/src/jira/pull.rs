use std::sync::atomic::Ordering;

use super::cache::{
    cache_commit_entries, clear_changelog_cache, commit_cache_if_current, reusable_histories,
    CacheFingerprint, ChangelogCache,
};
use super::changelog::{
    absent_ids, bulk_disabled_for, fetch_changelog_bulk, field_ids_in_force, probe_sample,
    probe_verdict, resolve_changelogs_per_issue, ProbeVerdict, BULK_OMITS_MOVED,
};
use super::failure::JiraFailure;
use super::listing::{
    build_issue_row, flatten_page_issues, listing_updated, moved_since_creation, project_jql,
};
use super::session::resolve_session;
use super::transport::{
    get_json, parse_page_meta, startat_done, RequestAuth, MAX_SEARCH_PAGES, PACE,
};
use super::validate::{valid_field_id, valid_project, valid_site};
use super::JiraSession;
use crate::diagnostics::event_line;
use crate::sync::lock_field;
use crate::time::{cancellable_sleep, now_ms};
use serde::Serialize;
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::State;

pub(super) const FLAG_FIELD_ID: &str = "customfield_10021";
#[derive(Serialize)]
pub struct PullResult {
    issues: Vec<Value>,
    partial: bool,
    errors: Vec<String>,
    #[serde(rename = "errorKinds")]
    error_kinds: Vec<ErrorKindCount>,
}

// One bucketed error KIND + its count, surfaced to the JS as `errorKinds` so a
// partial pull can name WHICH failure kinds happened (a systemic "auth-failed" collapse vs.
// scattered flakiness), never which issue. `kind` is always a `summarize_error_kinds`-shaped
// label (endpoint-label/kind only — see the privacy invariant on that function), never a key.
#[derive(Serialize)]
struct ErrorKindCount {
    kind: String,
    count: usize,
}

// One streamed-progress tick over jira_fetch's ipc::Channel. Carries COUNTS ONLY —
// never issue data, never the token (the channel rides the command IPC, so keeping the
// payload to integers + a phase label means a progress event leaks nothing). `phase` is
// "listing" (paging the issue list; the grand total isn't known yet → total = 0, the JS
// shows an indeterminate bar), "changelog" (per-issue history; done/total known →
// determinate), or PHASE_CHANGELOG_RERESOLVE (the same determinate bar, restarted from zero
// because a parity mismatch is re-fetching the whole listing — the JS names why, once).
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchProgress {
    phase: &'static str,
    done: usize,
    total: usize,
}

// The phase a parity-mismatch re-resolve ticks under. A distinct label rather than a
// second "changelog" run because the bar visibly restarts from zero and the JS must be able to
// tell "the history check failed" from "the pull is still going" — re-sending "listing" would
// show an indeterminate bar with the wrong copy.
const PHASE_CHANGELOG_RERESOLVE: &str = "changelog-reresolve";

// Thin logging wrapper over jira_fetch_impl: logs the pull START (mode + board id only — no issue
// data) and its OUTCOME (counts + elapsed on success via fetch_summary_line, else the error-kind).
// The impl is split out so its many `?`/early-returns stay un-re-indented while every exit logs.
#[tauri::command]
pub async fn jira_fetch(
    state: State<'_, JiraSession>,
    site: String,
    project: String,
    board_id: Option<i64>,
    flag_field: String,
    on_progress: Channel<FetchProgress>,
) -> Result<PullResult, JiraFailure> {
    let mode = if board_id.is_some() {
        "board"
    } else {
        "project"
    };
    let bid = board_id
        .map(|b| b.to_string())
        .unwrap_or_else(|| "-".to_string());
    log::info!(
        "{}",
        event_line("fetch start", &format!("mode={mode} board_id={bid}"))
    );
    let started = std::time::Instant::now();
    let r = jira_fetch_impl(state, site, project, board_id, flag_field, on_progress).await;
    match &r {
        Ok(p) => log::info!(
            "{}",
            fetch_summary_line(
                p.issues.len(),
                p.partial,
                p.errors.len(),
                started.elapsed().as_millis()
            )
        ),
        Err(e) => log::info!("{}", event_line("fetch failed", &e.to_string())),
    }
    r
}

async fn jira_fetch_impl(
    state: State<'_, JiraSession>,
    site: String,
    project: String,
    // Some(board_id) → list the board's TRUE population via the Agile board-issue endpoint
    // (the board's backing filter + Kanban subQuery + column scope applied server-side). None →
    // the project-key fallback via /search/jql (project="KEY"), the prior behaviour, which the
    // JS surfaces as "project-scoped" so it never claims to be the board.
    board_id: Option<i64>,
    flag_field: String,
    on_progress: Channel<FetchProgress>,
) -> Result<PullResult, JiraFailure> {
    if !valid_site(&site) {
        return Err(JiraFailure::InvalidSite);
    }
    if !valid_project(&project) {
        return Err(JiraFailure::InvalidProject);
    }
    // Clear any stale cancel request from a prior pull BEFORE the work starts (so a
    // cancel that arrived after the last fetch finished can't kill this fresh one). The
    // JS load guard (withLiveLoadGuard) already prevents two concurrent fetches.
    state.cancel.store(false, Ordering::SeqCst);
    // `epoch` comes from the same guard as the credential, so it names the account THIS pull's
    // histories are fetched under (see the cache fingerprint below).
    let (auth, client, base, epoch) = resolve_session(&state, &site)?;
    run_pull(
        &state,
        &auth,
        &client,
        &base,
        epoch,
        &project,
        board_id,
        &flag_field,
        &on_progress,
    )
    .await
}

// The composed pull: list, resolve changelogs (cache partition → bulk → per-issue fallback →
// parity probe), emit the rows and commit the cache. `base` and `auth` arrive already resolved,
// so this seam runs AFTER jira_fetch_impl's valid_site shape guard (the file-header host
// invariant) and resolve_session's tenant identity pin; it is cut out of that command only
// because tauri::State has no constructor outside command dispatch, so a test can reach the
// phase no other way.
#[allow(clippy::too_many_arguments)] // the command's own resolved arguments, passed through so a test can reach the phase
async fn run_pull(
    session: &JiraSession,
    auth: &RequestAuth,
    client: &reqwest::Client,
    base: &str,
    epoch: u64,
    project: &str,
    board_id: Option<i64>,
    flag_field: &str,
    on_progress: &Channel<FetchProgress>,
) -> Result<PullResult, JiraFailure> {
    // Parity with the CSV path: the filters, the Label breakdown lens, and the
    // item-detail panel read priority/assignee/reporter/project/labels — request them
    // here too, or a live pull silently loses those columns the CSV import has.
    // The Flagged field id is tenant-specific (resolved by NAME in the JS from /field); request
    // THAT id, not a hardcoded one, so the current-flag bool is correct on any board. A
    // missing/malformed id degrades to the common default rather than requesting a junk field.
    let flag = if valid_field_id(flag_field) {
        flag_field
    } else {
        FLAG_FIELD_ID
    };
    let fields = format!(
        "summary,issuetype,status,resolution,priority,assignee,reporter,project,parent,labels,created,resolutiondate,updated,statuscategorychangedate,issuelinks,{flag}"
    );
    let ctx = PullContext {
        session,
        auth,
        client,
        base,
        epoch,
        flag,
    };
    // 1) list issues (paged) through the one loop, list_issues, flattening each page via
    // flatten_page_issues (shared, so a malformed key / missing fields object is recorded as partial
    // — never a silent all-null row — identically in both modes). Two paging rules:
    //   • board_id Some → /rest/agile/1.0/board/{id}/issue (startAt-paged). The FAITHFUL board
    //     population: Jira applies the board's backing filter (+ Kanban subQuery) and column scope
    //     server-side, so throughput / WIP / cycle / CFD describe exactly the board the user picked.
    //   • board_id None → project="KEY" via /search/jql (token-paged) — byte-for-byte the prior
    //     behaviour; the JS labels this the "project-scoped" fallback.
    let paging = match board_id {
        Some(bid) => ListingPaging::Board { bid, start_at: 0 },
        None => ListingPaging::Project {
            jql: project_jql(project),
            next: None,
        },
    };
    let Listing {
        listed,
        mut errors,
        mut partial,
    } = list_issues(&ctx, paging, &fields, on_progress).await?;

    // 2) changelogs, CACHE-FIRST then BULK: an issue whose listing `updated` is byte-identical to
    // the one this session already fetched under the same rules is reused outright (see
    // reusable_histories), one /changelog/bulkfetch drain answers the rest in a handful of round
    // trips, and the per-issue feed stays as both the fallback and the resolver for anything bulk
    // didn't answer — so a pull is still complete-or-named however much of it came from cache.
    // A failure on one issue is recorded (partial) rather than faked as a zero changelog
    // (docs/ARCHITECTURE.md — silent empty
    // changelogs corrupt metrics) — including an unreadable history `created`, which arrives
    // here as the ordinary "changelog-bad-timestamp" failure kind rather than a faked empty
    // transition date. The JS renders what returned and names the failed keys.
    let total = listed.len();
    // The distinct error KIND per failed changelog fetch (never a key) — lets the
    // post-loop diagnostic line distinguish a systemic collapse (e.g. every remaining issue
    // returning "auth-failed") from a few flaky issues, without touching `errors` (keys, feeds
    // PullResult) or fetch_summary_line (privacy-locked to counts-only).
    let mut error_kinds: Vec<String> = Vec::new();
    let mut progress = ChangelogProgress::start(on_progress, total);
    // One clock read for the whole pull — the changelog accept-window must not drift mid-flight.
    let pull_now_ms = now_ms();
    // Read ONCE for the whole pull, so the request body, the fingerprint and the skip-bulk decision
    // below can't disagree if a mismatch lands mid-pull.
    let bulk_disabled = bulk_disabled_for(*lock_field(&session.bulk_disabled_epoch), epoch);
    let field_ids = field_ids_in_force(bulk_disabled, flag);
    let mut fingerprint = pull_fingerprint(&ctx, project, board_id, &field_ids);
    let (mut resolved, miss_targets) = partition_cache(&ctx, &fingerprint, &listed);
    let hits = resolved.len();
    // Credit the hits in ONE tick before any request, so a mostly-cached pull's bar reflects real
    // completion instead of stalling at zero.
    if hits > 0 {
        progress.tick("changelog", hits);
    }
    let mut probe_ids: Vec<String> = Vec::new();
    // Nothing changed since the last pull → no bulk request at all.
    if !miss_targets.is_empty() {
        let missed = resolve_misses(
            &ctx,
            &listed,
            &miss_targets,
            hits,
            bulk_disabled,
            &field_ids,
            pull_now_ms,
            &mut progress,
        )
        .await?;
        error_kinds.extend(missed.error_kinds);
        probe_ids = missed.probe_ids;
        // `resolved` already holds this pull's cache HITS and extend overwrites on collision, but
        // BOTH producers of `fetched` are bounded to the ids we asked for — fetch_changelog_bulk
        // gates every response at its batch boundary, and resolve_changelogs_per_issue keys its map
        // by the targets it was handed — so a second requested-id gate here would be a no-op.
        resolved.extend(missed.fetched);
    }
    let probe_recheck = if probe_ids.is_empty() {
        std::collections::HashSet::new()
    } else {
        run_parity_probe(
            &ctx,
            &listed,
            &probe_ids,
            &field_ids,
            pull_now_ms,
            &mut resolved,
            &mut error_kinds,
            &mut fingerprint,
            &mut progress,
        )
        .await?
    };
    // Final cancel gate before anything is emitted. The per-issue paths poll `cancel` per issue,
    // but a BULK drain that answers the whole board in one round trip may never poll it at all
    // (only the inter-page pace and the 429 backoff do), so without this check a Cancel pressed
    // during a fast drain would be silently ignored and the pull would return a full board.
    if session.cancel.load(Ordering::SeqCst) {
        return Err(JiraFailure::Cancelled);
    }
    let issues_out = build_rows(&listed, &resolved, &mut partial, &mut errors);
    // A SEPARATE diagnostic line from fetch_summary_line, naming error KINDS only
    // (never keys/issue data) — so a systemic collapse reads distinctly from scattered flakiness.
    if !error_kinds.is_empty() {
        log::info!(
            "{}",
            event_line("changelog errors", &summarize_error_kinds(&error_kinds))
        );
    }
    commit_pull_cache(&ctx, &listed, &resolved, &probe_recheck, fingerprint);
    Ok(PullResult {
        issues: issues_out,
        partial,
        errors,
        error_kinds: bucket_error_kinds(&error_kinds),
    })
}

// The inputs every pull step reads, resolved once by run_pull.
struct PullContext<'a> {
    session: &'a JiraSession,
    auth: &'a RequestAuth,
    client: &'a reqwest::Client,
    base: &'a str,
    epoch: u64,
    flag: &'a str,
}

// What a listing step hands back: the (key, id, fields) triples in listing order, plus the
// flatten_page_issues accounting for anything it could not list cleanly.
struct Listing {
    listed: Vec<(String, String, Value)>,
    errors: Vec<String>,
    partial: bool,
}

// How one listing mode pages, and the endpoint label it names in transport errors, rate-limit log
// lines and the stall error. A picked board pages the Agile board endpoint by a startAt offset; the
// project fallback pages /search/jql by a page token. Everything else is list_issues.
enum ListingPaging {
    Board { bid: i64, start_at: u64 },
    Project { jql: String, next: Option<String> },
}

impl ListingPaging {
    fn label(&self) -> &'static str {
        match self {
            ListingPaging::Board { .. } => "/board/issue",
            ListingPaging::Project { .. } => "/search/jql",
        }
    }

    fn page_url(&self, base: &str, fields: &str) -> Result<reqwest::Url, JiraFailure> {
        match self {
            ListingPaging::Board { bid, start_at } => reqwest::Url::parse_with_params(
                &format!("{base}/rest/agile/1.0/board/{bid}/issue"),
                &[
                    ("fields", fields),
                    ("startAt", &start_at.to_string()),
                    ("maxResults", "100"),
                ],
            ),
            ListingPaging::Project { jql, next } => {
                let mut params = vec![
                    ("jql", jql.as_str()),
                    ("maxResults", "100"),
                    ("fields", fields),
                ];
                if let Some(t) = next {
                    params.push(("nextPageToken", t.as_str()));
                }
                reqwest::Url::parse_with_params(&format!("{base}/rest/api/3/search/jql"), &params)
            }
        }
        .map_err(|_| JiraFailure::BadUrl)
    }

    // Steps past one page of `got` issues: true when that page ended the listing, otherwise the
    // cursor now names the next page.
    fn advance(&mut self, page: &Value, got: u64) -> bool {
        let meta = parse_page_meta(page);
        match self {
            // The board endpoint carries a total: stop on isLast, an empty page, or
            // start_at + got >= total.
            ListingPaging::Board { start_at, .. } => {
                if startat_done(&meta, *start_at, got) {
                    return true;
                }
                *start_at += got;
                false
            }
            // The enhanced /search/jql GET signals continuation via nextPageToken and may OMIT
            // isLast (JRACLOUD-94648), so parse_page_meta defaults it to false and nextPageToken
            // drives termination — defaulting isLast to true would silently truncate at page 1.
            // It carries no total, so none is read.
            ListingPaging::Project { next, .. } => {
                *next = meta.next_token;
                got == 0 || meta.is_last || next.is_none()
            }
        }
    }
}

// The one issue-listing loop both modes run: page by the mode's rule until it reports the last page.
async fn list_issues(
    ctx: &PullContext<'_>,
    mut paging: ListingPaging,
    fields: &str,
    on_progress: &Channel<FetchProgress>,
) -> Result<Listing, JiraFailure> {
    let mut listed: Vec<(String, String, Value)> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    let mut partial = false;
    let mut seen_first_keys: std::collections::HashSet<String> = std::collections::HashSet::new();
    // Dedupe listed issue KEYS across every page of this pull — see
    // flatten_page_issues.
    let mut seen_keys: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut pages: u32 = 0;
    loop {
        if ctx.session.cancel.load(Ordering::SeqCst) {
            return Err(JiraFailure::Cancelled);
        }
        let url = paging.page_url(ctx.base, fields)?;
        let page = get_json(
            ctx.client,
            url,
            ctx.auth,
            paging.label(),
            &ctx.session.cancel,
        )
        .await?;
        // An absent or non-array `issues` reads as an empty page, which ends either listing.
        let issues = page
            .get("issues")
            .and_then(|v| v.as_array())
            .map(Vec::as_slice)
            .unwrap_or_default();
        let got = issues.len() as u64;
        // Stall guard: a cursor that keeps re-serving the same first key isn't advancing (the
        // documented /search/jql bug serves the FIRST page under each new token). Every page's first
        // key is kept, not just the previous one, so an A,B,A,B cycle is caught too. A keyless first
        // issue is no evidence either way.
        if let Some(k) = issues
            .first()
            .and_then(|i| i.get("key"))
            .and_then(|v| v.as_str())
        {
            if !seen_first_keys.insert(k.to_string()) {
                return Err(JiraFailure::PaginationStalled {
                    endpoint: paging.label(),
                });
            }
        }
        flatten_page_issues(
            issues,
            ctx.flag,
            &mut listed,
            &mut errors,
            &mut partial,
            &mut seen_keys,
        );
        // Listing total isn't known until the last page here, so stream the running count with
        // total = 0 → the JS renders an indeterminate "Listing issues… (N found)".
        let _ = on_progress.send(FetchProgress {
            phase: "listing",
            done: listed.len(),
            total: 0,
        });
        if paging.advance(&page, got) {
            break;
        }
        pages += 1;
        if pages >= MAX_SEARCH_PAGES {
            return Err(JiraFailure::SearchPaginationOverflow); // pathological cursor — fail loudly
        }
        cancellable_sleep(PACE, &ctx.session.cancel)
            .await
            .map_err(|_| JiraFailure::Cancelled)?;
    }
    Ok(Listing {
        listed,
        errors,
        partial,
    })
}

// The changelog phase's progress sink. Throttles ticks to integer-percent changes (+ the final
// tick): a 2000-issue board emits ~100 progress events instead of ~2000 (the bar can't move faster
// than ~1% per issue), cutting IPC + DOM churn with no perceptible loss. A phase change always
// sends, so the re-resolve's restart at zero reaches the JS even when the bar already sat at 0%.
// One per pull, so the throttle keeps one state across every step that ticks.
struct ChangelogProgress<'a> {
    on_progress: &'a Channel<FetchProgress>,
    total: usize,
    last: (&'static str, usize), // (phase, integer percent) of the last tick sent
}

impl<'a> ChangelogProgress<'a> {
    // Switch the bar to determinate at done = 0 the instant listing finishes (before the
    // first changelog tick), so it doesn't sit at the indeterminate "listing" state.
    fn start(on_progress: &'a Channel<FetchProgress>, total: usize) -> Self {
        let _ = on_progress.send(FetchProgress {
            phase: "changelog",
            done: 0,
            total,
        });
        Self {
            on_progress,
            total,
            last: ("changelog", 0), // the done:0 send above is 0%
        }
    }

    fn tick(&mut self, phase: &'static str, done: usize) {
        let total = self.total;
        let pct = (done * 100).checked_div(total).unwrap_or(100);
        if phase != self.last.0 || pct != self.last.1 || done == total {
            self.last = (phase, pct);
            let _ = self.on_progress.send(FetchProgress { phase, done, total });
        }
    }
}

// This pull's cache fingerprint. `base` is the tenant pin (the Basic site host, or the OAuth
// cloudid data base), so a site or tenant change is caught HERE and needs no separate hook, and
// `epoch` (from the SAME resolve_session snapshot as `auth`, never a second lock read) pins the
// ACCOUNT — a re-connect on the same site and board is otherwise indistinguishable.
fn pull_fingerprint(
    ctx: &PullContext<'_>,
    project: &str,
    board_id: Option<i64>,
    field_ids: &[String],
) -> CacheFingerprint {
    CacheFingerprint {
        site: ctx.base.to_string(),
        scope: board_id.map_or_else(|| project.to_string(), |bid| bid.to_string()),
        flag_field: ctx.flag.to_string(),
        field_ids: field_ids.to_vec(),
        mode: if board_id.is_some() {
            "board"
        } else {
            "project"
        }
        .to_string(),
        epoch: ctx.epoch,
    }
}

// Partition the listing into cache HITS and misses under ONE lock, with no .await inside it.
// Only the hits' histories are cloned out, never the whole map. The cache is READ here and
// written only once the pull is about to succeed, so every early return in the pull leaves it
// exactly as it was found — a half-written cache is silent staleness in its most dangerous form.
#[allow(clippy::type_complexity)] // the hits map and the miss targets, named by their destructuring at the one call site
fn partition_cache(
    ctx: &PullContext<'_>,
    fingerprint: &CacheFingerprint,
    listed: &[(String, String, Value)],
) -> (
    std::collections::HashMap<String, Vec<Value>>,
    Vec<(String, String)>,
) {
    let mut resolved: std::collections::HashMap<String, Vec<Value>> =
        std::collections::HashMap::new();
    let mut miss_targets: Vec<(String, String)> = Vec::new();
    {
        let guard = lock_field(&ctx.session.changelog_cache);
        let cache = guard.as_ref();
        for (key, id, fields_val) in listed {
            // ONE lookup decides and supplies: the entry the skip rule admitted IS the entry reused,
            // so "unknown → fetch" is the only other arm there can be.
            match reusable_histories(cache, fingerprint, id, listing_updated(fields_val)) {
                Some(histories) => {
                    resolved.insert(id.clone(), histories.clone());
                }
                None => miss_targets.push((key.clone(), id.clone())),
            }
        }
    }
    (resolved, miss_targets)
}

// What resolving the cache misses hands back: the histories fetched for them, the failed-issue
// kinds, and the parity probe's sample (empty unless a bulk drain answered).
struct MissResolution {
    fetched: std::collections::HashMap<String, Vec<Value>>,
    error_kinds: Vec<String>,
    probe_ids: Vec<String>,
}

#[allow(clippy::too_many_arguments)] // each input is a distinct pull-scoped fact; a struct would be a single-use bundle
async fn resolve_misses(
    ctx: &PullContext<'_>,
    listed: &[(String, String, Value)],
    miss_targets: &[(String, String)],
    hits: usize,
    bulk_disabled: bool,
    field_ids: &[String],
    pull_now_ms: i64,
    progress: &mut ChangelogProgress<'_>,
) -> Result<MissResolution, JiraFailure> {
    let (session, auth, client, base, epoch, flag) = (
        ctx.session,
        ctx.auth,
        ctx.client,
        ctx.base,
        ctx.epoch,
        ctx.flag,
    );
    let cancel = &session.cancel;
    let miss_ids: Vec<String> = miss_targets.iter().map(|(_, id)| id.clone()).collect();
    let mut error_kinds: Vec<String> = Vec::new();
    // The parity probe's sample (see probe_sample), chosen from THIS pull's bulk-answered ids only —
    // so it stays empty on a fully-cached pull, on a whole-drain fallback, and on every pull after
    // the sticky disable, none of which received a bulk answer to check. That is why the probe needs
    // no gate of its own: it is assigned inside the Some(bulk) arm and nowhere else.
    let mut probe_ids: Vec<String> = Vec::new();
    // Some(map) = a drain this pull can use. None = no usable bulk answer, for either of the two
    // reasons below — the sticky disable took bulk out of this epoch entirely (see
    // bulk_disabled_for), or THIS drain failed as a whole. Collapsing them here is what
    // keeps one per-issue re-resolve below instead of two copies of it.
    let drained = if bulk_disabled {
        None
    } else {
        // The listing's own proof of which issues a working drain must answer for (see
        // moved_since_creation): built once over the whole listing, read per batch inside the
        // drain, and only here, since no other path sends a bulk request to judge.
        let moved: std::collections::HashSet<String> = listed
            .iter()
            .filter(|(_, _, f)| moved_since_creation(f))
            .map(|(_, id, _)| id.clone())
            .collect();
        // A drain whose batch omitted a proven mover is judged inside the drain, at that batch's
        // boundary, and arrives here as the same Err a transport failure is (BULK_OMITS_MOVED),
        // never as absences for the resolver below.
        match fetch_changelog_bulk(
            client,
            base,
            auth,
            &miss_ids,
            &moved,
            field_ids,
            flag,
            pull_now_ms,
            cancel,
        )
        .await
        {
            Ok(bulk) => Some(bulk),
            // A cancel, or the shared Jira allowance running out, is not a bulk failure: end the
            // pull here rather than logging a fallback and re-entering the resolver only for it to
            // report the same stop back.
            Err(e @ (JiraFailure::Cancelled | JiraFailure::SharedPoolExhausted { .. })) => {
                return Err(e)
            }
            // The bulk drain failed AS A WHOLE (transport, changelog-bulk-shape,
            // changelog-overflow, changelog-bulk-omits-moved). Error KIND only — never a key,
            // never issue data (same privacy discipline as the `changelog errors` line in the pull).
            Err(e) => {
                log::info!("{}", event_line("changelog bulk fallback", &e.to_string()));
                // The proof kind alone is STICKY for the epoch, on the parity mismatch's own
                // argument (see JiraSession::bulk_disabled_epoch): it is the listing's evidence
                // that the endpoint omits issues it must answer, and per pull a broken tenant
                // would pay an empty drain plus a full per-issue re-resolve every pull, worse
                // than the baseline it degrades to. Transport, shape and overflow stay per-pull.
                // Unlike the mismatch arm the cache is NOT cleared and the fingerprint NOT
                // relabelled: this pull's regime was filtered and its hits are not suspect (the
                // fault is omission, and omissions are exactly what this fallback re-resolves).
                // The next pull's unfiltered fingerprint drops the cache structurally and
                // re-fetches the board per issue once, the same one-time cost the mismatch arm
                // pays immediately.
                if e == BULK_OMITS_MOVED {
                    *lock_field(&session.bulk_disabled_epoch) = Some(epoch);
                    log::info!(
                        "{}",
                        event_line("changelog bulk disabled", &BULK_OMITS_MOVED.to_string())
                    );
                }
                None
            }
        }
    };
    let fetched = match drained {
        Some(bulk) => {
            // Whatever the drain didn't answer for is genuinely unknown (an id present with an
            // empty history vec IS an answer) → resolve exactly those per issue and merge.
            // Computed against the MISS ids ONLY: handing absent_ids the whole listing would
            // report every cache hit as absent and re-resolve it per issue, which is worse than
            // having no cache at all.
            let absent = absent_ids(&miss_ids, &bulk);
            let answered = hits + miss_ids.len() - absent.len();
            // Chosen against the PRE-MERGE drain map, which is what confines the probe to issues
            // bulk itself answered: once the absent resolutions merge in, an id fetched per issue
            // would be indistinguishable and the probe would compare that feed with itself.
            probe_ids = probe_sample(listed, &bulk);
            let mut merged = bulk;
            // Credit the issues bulk already answered in one tick, then tick through the rest.
            if answered > 0 {
                progress.tick("changelog", answered);
            }
            if !absent.is_empty() {
                // Membership only: `absent` is already in requested order and `miss_targets` is
                // index-aligned with `miss_ids`, so the filtered targets stay in listing order.
                let want: std::collections::HashSet<&str> =
                    absent.iter().map(|s| s.as_str()).collect();
                let absent_targets: Vec<(String, String)> = miss_targets
                    .iter()
                    .filter(|(_, id)| want.contains(id.as_str()))
                    .cloned()
                    .collect();
                let (extra, kinds) = resolve_changelogs_per_issue(
                    client,
                    base,
                    auth,
                    flag,
                    pull_now_ms,
                    cancel,
                    "absent",
                    &absent_targets,
                    |done| progress.tick("changelog", answered + done),
                )
                .await?;
                merged.extend(extra);
                // A resolver fetch that fails is a failed issue, exactly like any other: its id
                // stays out of `merged` and the emit walk names it.
                error_kinds.extend(kinds);
            }
            merged
        }
        // No usable bulk answer → re-resolve every MISS per issue. Deliberately not the
        // absent-set path: routing a systemic bulk failure through the resolver would turn one
        // broken endpoint into N per-issue resolutions that each look individually fine. This is
        // also the sticky fallback's whole steady state, i.e. exactly the pre-bulk baseline.
        None => {
            let (per_issue, kinds) = resolve_changelogs_per_issue(
                client,
                base,
                auth,
                flag,
                pull_now_ms,
                cancel,
                "fallback",
                miss_targets,
                |done| progress.tick("changelog", hits + done),
            )
            .await?;
            error_kinds.extend(kinds);
            per_issue
        }
    };
    Ok(MissResolution {
        fetched,
        error_kinds,
        probe_ids,
    })
}

// 2b) CONTINUOUS PARITY PROBE. A small sample of the issues BULK answered this pull (see
// probe_sample) is re-fetched through the PER-ISSUE feed and compared (probe_verdict). It exists
// for the failure the bulk path can produce SILENTLY: if the endpoint ever dropped flag items,
// the JS jiraFlagsToBlockedIntervals would read "currently flagged + zero flag events" as the
// legitimate signature of an issue flagged at CREATION and fabricate a creation-to-now blocked
// interval for it — wrong in both directions, with nothing downstream able to notice. It is
// equally the detector for a tenant-specific bulk pagination or shape defect. The cost is bounded
// and self-cancelling: a handful of issues per pull, and ZERO on a fully-cached one.
// Returns the issues the probe found concurrently updated — kept OUT of the cache commit.
#[allow(clippy::too_many_arguments)] // each input is a distinct pull-scoped fact; a struct would be a single-use bundle
async fn run_parity_probe(
    ctx: &PullContext<'_>,
    listed: &[(String, String, Value)],
    probe_ids: &[String],
    field_ids: &[String],
    pull_now_ms: i64,
    resolved: &mut std::collections::HashMap<String, Vec<Value>>,
    error_kinds: &mut Vec<String>,
    fingerprint: &mut CacheFingerprint,
    progress: &mut ChangelogProgress<'_>,
) -> Result<std::collections::HashSet<String>, JiraFailure> {
    let (session, auth, client, base, epoch, flag) = (
        ctx.session,
        ctx.auth,
        ctx.client,
        ctx.base,
        ctx.epoch,
        ctx.flag,
    );
    let cancel = &session.cancel;
    let mut probe_recheck: std::collections::HashSet<String> = std::collections::HashSet::new();
    let want: std::collections::HashSet<&str> = probe_ids.iter().map(|s| s.as_str()).collect();
    let targets: Vec<(String, String)> = listed
        .iter()
        .filter(|(_, id, _)| want.contains(id.as_str()))
        .map(|(key, id, _)| (key.clone(), id.clone()))
        .collect();
    // The SHARED resolver, never a second per-issue path: it already owns bounded concurrency,
    // cancellation, pacing and failure-kind recording. Its progress callback is a NO-OP here —
    // the bar's `total` is the LISTING size and the probe is extra work outside it, so ticking
    // from it would push the bar past 100% or drag it backwards.
    let (truth, kinds) = resolve_changelogs_per_issue(
        client,
        base,
        auth,
        flag,
        pull_now_ms,
        cancel,
        "probe",
        &targets,
        |_| {},
    )
    .await?;
    // A probe fetch that FAILED is not mismatch evidence: the issue is simply not adjudicated.
    // Recording the kind and continuing is what stops a flaky network converting itself into a
    // full-board per-issue re-pull — the probe amplifying the exact cost it exists to prevent.
    // It must not touch `partial`/`errors` either: those name issues whose CHANGELOG could not be
    // established, and a probed issue's changelog came back fine from bulk.
    //
    // Its OWN vec, deliberately never `error_kinds`: that one feeds PullResult.errorKinds, which
    // the JS renders as the `Reasons: <phrase> (N)` breakdown BESIDE "N failed" and keys the
    // tailored remediation on its dominant kind. A probe kind there would inflate counts that
    // describe FAILED ISSUES with a failure of a diagnostic re-fetch, and could point the advice
    // at the wrong cause — quietly wrong numbers in a user-facing honesty banner.
    let mut probe_kinds: Vec<String> = kinds;
    let mut mismatch = false;
    // `targets` IS `listed` filtered by `want`, in listing order — re-walking `listed` and
    // re-applying the same filter would only recompute what building it already decided.
    for (_, id) in &targets {
        // How the two inputs are READ, not a second gate: probe_sample only picks ids bulk
        // answered. The one genuinely missing case is a probe fetch that failed, which `truth`
        // simply doesn't carry.
        let (Some(bulk_histories), Some(per_issue)) = (resolved.get(id), truth.get(id)) else {
            continue;
        };
        // COMPARE FIRST, fetch second: the recheck only ever adjudicates a disagreement, so the
        // healthy pull — every pull, on a sound tenant — issues no extra request at all. The
        // re-fetch goes through the SAME drain with the SAME `field_ids` in force, so it is
        // subject to the identical filter; one that quietly dropped it would agree for the wrong
        // reason and mask the very break being hunted. A re-fetch that FAILS is not mismatch
        // evidence, exactly like a failed probe fetch: kind recorded, issue dropped from the
        // sample, never an alarm. An id the re-fetch simply did not answer for stays None, which
        // probe_verdict reads as no alibi rather than as agreement.
        let bulk_recheck = if probe_verdict(bulk_histories, per_issue, None) == ProbeVerdict::Agree
        {
            None
        } else {
            // No mover set here: the re-check looks for an ALIBI, not a proof. An id it does not
            // answer for must come back None so probe_verdict reads "no alibi" and alarms; under
            // the proof it would surface as an Err this arm records and skips, silencing the
            // very mismatch being hunted.
            match fetch_changelog_bulk(
                client,
                base,
                auth,
                std::slice::from_ref(id),
                &std::collections::HashSet::new(),
                field_ids,
                flag,
                pull_now_ms,
                cancel,
            )
            .await
            {
                Ok(mut map) => map.remove(id),
                // A cancel, or the shared Jira allowance running out, during the probe ends the
                // pull like any other, never swallowed.
                Err(e @ (JiraFailure::Cancelled | JiraFailure::SharedPoolExhausted { .. })) => {
                    return Err(e)
                }
                Err(e) => {
                    probe_kinds.push(e.to_string());
                    continue;
                }
            }
        };
        match probe_verdict(bulk_histories, per_issue, bulk_recheck.as_deref()) {
            ProbeVerdict::Agree => {}
            // NOT an alarm — the issue genuinely changed mid-pull, so the two transports honestly
            // differ. Its ORIGINAL bulk histories still ship in the output row, but the issue is
            // kept out of the cache commit: absence forces a clean re-fetch next pull instead of
            // having to reason about which listing `updated` tag preceded which fetch, the
            // ordering that, inverted, makes a stale changelog look permanently fresh.
            ProbeVerdict::ConcurrentUpdate => {
                probe_recheck.insert(id.clone());
            }
            ProbeVerdict::Mismatch => {
                mismatch = true;
                break; // the whole listing is about to be re-resolved; probing on is wasted work
            }
        }
    }
    if mismatch {
        // Fail loud, counts and error kinds only — never a key, never issue data (the same
        // privacy discipline as the `changelog errors` line in the pull).
        log::info!(
            "{}",
            event_line(
                "changelog parity mismatch",
                &format!("sampled={}", targets.len())
            )
        );
        // Fall back to the PER-ISSUE path, never to an unfiltered bulk retry: the probe's ground
        // truth IS the per-issue feed, and an unexplained mismatch does not localise the fault (a
        // tenant-specific pagination or shape defect produces identical evidence), so re-serving
        // from the still-suspect endpoint would need its own second probe. On a genuinely broken
        // tenant this degrades to exactly the pre-bulk baseline, which is the correct floor.
        // STICKY, for the rest of THIS auth epoch — the full argument for why, and for why the
        // epoch stamp is what scopes it, lives at JiraSession::bulk_disabled_epoch and
        // bulk_disabled_for. Logged ONCE, here, where the transition happens: the next pull sends
        // no bulk request, so no later pull can reach this block again.
        *lock_field(&session.bulk_disabled_epoch) = Some(epoch);
        log::info!(
            "{}",
            event_line("changelog bulk disabled", "parity-mismatch")
        );
        // `resolved` is replaced WHOLESALE below, so what this pull commits was built entirely
        // under the unfiltered per-issue regime and the fingerprint must say so. Leaving the
        // filtered set on it would label the cache with a regime it was not built under — and
        // the next pull, which reads the disable, would drop the lot and re-fetch the board for
        // nothing.
        fingerprint.field_ids = field_ids_in_force(true, flag);
        // The cache goes with it, and the re-resolve covers the WHOLE LISTING rather than this
        // pull's misses: the hits were built by earlier pulls under the same suspect regime, so
        // re-fetching only the misses would ship suspect data in the very pull that just alarmed.
        clear_changelog_cache(&session.changelog_cache);
        let all_targets: Vec<(String, String)> = listed
            .iter()
            .map(|(key, id, _)| (key.clone(), id.clone()))
            .collect();
        // Unlike the probe's own fetches this DOES tick, from zero: the whole listing really is
        // being fetched again, so a bar that restarts is the honest reading of the work left.
        // Under its own phase, sent at zero BEFORE the first fetch: the resolver's first tick
        // lands only after an issue completes, and the JS names the restart off the phase.
        progress.tick(PHASE_CHANGELOG_RERESOLVE, 0);
        let (per_issue, kinds) = resolve_changelogs_per_issue(
            client,
            base,
            auth,
            flag,
            pull_now_ms,
            cancel,
            "re-resolve",
            &all_targets,
            |done| progress.tick(PHASE_CHANGELOG_RERESOLVE, done),
        )
        .await?;
        // These ARE failed-issue kinds — this re-resolve establishes the changelogs the pull
        // ships — so unlike the probe's own they belong in the user-facing breakdown. Anything
        // the SUPERSEDED attempt accumulated (the absent-set resolutions above) goes with the
        // result it described, which is discarded wholesale below: those issues are re-fetched
        // here and mostly load fine. `error_kinds` names what THIS pull's surviving attempt
        // failed to establish, and must stay 1:1 with `errors` for the advisory's counts and its
        // dominant-kind advice to be true.
        error_kinds.clear();
        error_kinds.extend(kinds);
        // WHOLESALE replacement: the emit walk, the partial/errors accounting and the cache
        // commit all read this map, so no path can ship a mix of suspect bulk rows and
        // fresh per-issue ones.
        *resolved = per_issue;
    }
    // The probe's own failures surface in the LOG and nowhere else: they are a diagnostic
    // re-fetch failing, not an issue the pull could not deliver. Kinds and counts only, never a
    // key — the same privacy discipline as the two `changelog …` lines in the pull.
    if !probe_kinds.is_empty() {
        log::info!(
            "{}",
            event_line(
                "changelog probe errors",
                &summarize_error_kinds(&probe_kinds)
            )
        );
    }
    Ok(probe_recheck)
}

// Emit in listing order through the ONE row builder, which is also the ONE place a failed issue
// is named: an issue whose changelog stayed unresolved — whatever path failed to establish it —
// is recorded by key here, never shipped with an empty changelog. Naming it here and only here
// keeps errors.len() the true failed count the JS renders as "N failed".
fn build_rows(
    listed: &[(String, String, Value)],
    resolved: &std::collections::HashMap<String, Vec<Value>>,
    partial: &mut bool,
    errors: &mut Vec<String>,
) -> Vec<Value> {
    let mut issues_out: Vec<Value> = Vec::with_capacity(listed.len());
    for (key, id, fields_val) in listed {
        match build_issue_row(key, fields_val, resolved.get(id)) {
            Some(row) => issues_out.push(row),
            None => {
                *partial = true;
                errors.push(key.clone());
            }
        }
    }
    issues_out
}

// 3) Commit the cache, ONLY here, with the pull about to return Ok — every early return above
// (including "cancelled") leaves the previous cache untouched. cache_commit_entries owns WHICH
// issues are stored and what each one is tagged with.
fn commit_pull_cache(
    ctx: &PullContext<'_>,
    listed: &[(String, String, Value)],
    resolved: &std::collections::HashMap<String, Vec<Value>>,
    probe_recheck: &std::collections::HashSet<String>,
    fingerprint: CacheFingerprint,
) {
    let entries = cache_commit_entries(listed, resolved, probe_recheck);
    // ONE assignment of the WHOLE cache under one lock — never an in-place edit across an .await —
    // and EPOCH-FENCED like every other session write: a pull that outlived a disconnect must not
    // re-seed the cache that disconnect just cleared. Refusing to write costs the next pull a
    // re-fetch; this pull's own result is unaffected and still returns below.
    commit_cache_if_current(
        &ctx.session.changelog_cache,
        &ctx.session.session,
        ctx.epoch,
        ChangelogCache {
            fingerprint,
            entries,
        },
    );
}

// Cooperative cancel for an in-flight jira_fetch. No args, no network — just flips the
// shared bit the fetch loops poll, so the pull returns JiraFailure::Cancelled at its next
// iteration. Sync (not async): setting an atomic can't block. Harmless when no fetch is
// running — the next fetch resets the bit to false before doing any work.
#[tauri::command]
pub fn jira_cancel(state: State<'_, JiraSession>) {
    state.cancel.store(true, Ordering::SeqCst);
    log::info!("{}", event_line("cancel requested", ""));
}

// REDACTION IS THE LOAD-BEARING INVARIANT (preserves jira.rs's "the token is NEVER logged"
// header claim): every line is built from SAFE scalars only — operation labels, status/error
// kinds (a JiraFailure's Display text: a kind and an endpoint label, never bodies/headers),
// counts, timings, and allowlisted rate-limit policy/reason names plus bounded numbers. Raw response
// headers never reach a line builder. The token lives ONLY in basic_auth / resolve_session and is
// never passed to a log call; email and issue summaries/field values are likewise never logged.
// Failed issues are logged as a COUNT, never the key list (no payload bodies). The line builders
// are pure so the format is unit-tested.

// The fetch-completion summary — counts + elapsed only, never a key list or any issue data.
// Pure → unit-tested.
fn fetch_summary_line(issues: usize, partial: bool, failed: usize, elapsed_ms: u128) -> String {
    format!(
        "fetch complete: issues={issues} partial={partial} failed={failed} elapsed_ms={elapsed_ms}"
    )
}

// Summarize a batch of changelog-fetch error KINDS (never issue keys — the caller
// only ever passes the Display text of fetch_changelog's JiraFailure, e.g. "auth-failed",
// "network-error", "http-NNN") into a deterministic count-per-kind line, SORTED by kind so the
// output never depends on arrival order. Distinguishes a systemic collapse (one kind, high count)
// from scattered flakiness (many kinds, low counts) without ever naming which issue failed. Pure
// → unit-tested.
// PRIVACY INVARIANT (load-bearing): this line is key-free ONLY because fetch_changelog's error
// strings are label/kind-only — get_json is called with the static label "/changelog", never a
// key-bearing URL. The unit test guards this helper's OUTPUT shape, but the guarantee lives at the
// INPUT: keep the endpoint label each JiraFailure from get_json carries free of the issue key, or
// this diagnostic line would leak it.
fn summarize_error_kinds(kinds: &[String]) -> String {
    bucket_error_kinds(kinds)
        .into_iter()
        .map(|e| format!("{}×{}", e.kind, e.count))
        .collect::<Vec<_>>()
        .join(", ")
}

// The grouping logic factored out of summarize_error_kinds: count-per-kind,
// sorted by kind so the order never depends on arrival order. Feeds both the log-line summary
// above and the `errorKinds` field on PullResult that the JS reads to name WHICH failure kinds
// made a pull partial. Pure → unit-tested.
fn bucket_error_kinds(kinds: &[String]) -> Vec<ErrorKindCount> {
    let mut counts: std::collections::BTreeMap<&str, usize> = std::collections::BTreeMap::new();
    for k in kinds {
        *counts.entry(k.as_str()).or_insert(0) += 1;
    }
    counts
        .into_iter()
        .map(|(kind, count)| ErrorKindCount {
            kind: kind.to_string(),
            count,
        })
        .collect()
}

#[cfg(test)]
mod tests;
