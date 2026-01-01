// CI evidence for one merged pull request: pure functions from what the read gathered (its
// kept workflow runs, per-head check runs, draft events, createdAt, mergedAt and headRefOid) to a
// verdict. Nothing here makes a request. Every instant arrives already in `github_instant`'s shape,
// the one fixed shape in which string order is time order, and is compared strictly, no tolerance.

use std::collections::{HashMap, HashSet};

use serde::{de::Error as _, Deserialize, Deserializer};
use serde_json::Value;

// One workflow run from the Actions runs list, narrowed on arrival; serde drops every other field
// GitHub sends. `workflow_id`, `event`, `check_suite_id` and `run_started_at` are transient: never
// stored, shown or logged.
#[derive(Deserialize)]
pub(super) struct WorkflowRun {
    id: u64,
    workflow_id: u64,
    event: String,
    run_attempt: u64,
    head_sha: String,
    head_branch: Option<String>,
    status: Option<String>,
    conclusion: Option<String>,
    #[serde(deserialize_with = "instant")]
    created_at: String,
    // The start of the run's latest attempt, reset on each re-run; `created_at` is the first's.
    #[serde(default, deserialize_with = "optional_instant")]
    run_started_at: Option<String>,
    check_suite_id: u64,
    head_repository: HeadRepository,
}

#[derive(Deserialize)]
pub(super) struct HeadRepository {
    full_name: String,
}

// One check run from a commit's `filter=all` list, narrowed on arrival. `name` is transient.
#[derive(Deserialize)]
pub(super) struct CheckRun {
    id: u64,
    name: String,
    app: Option<CheckApp>,
    check_suite: Option<CheckSuite>,
    status: String,
    conclusion: Option<String>,
    #[serde(default, deserialize_with = "optional_instant")]
    started_at: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct CheckApp {
    slug: String,
}

#[derive(Deserialize)]
pub(super) struct CheckSuite {
    id: u64,
}

// One commit status from a commit's statuses list, narrowed on arrival; who posted it, its
// description and its link are dropped. `context` is transient.
#[derive(Deserialize)]
pub(super) struct CommitStatus {
    id: u64,
    #[serde(deserialize_with = "status_state")]
    state: String,
    context: String,
    #[serde(deserialize_with = "instant")]
    created_at: String,
}

#[derive(Deserialize)]
pub(super) struct PullCommit {
    pub(super) sha: String,
}

// What the commit list read needs of each item it keeps: the commit id, to refuse a list that
// names one commit twice.
pub(super) trait CommitSha {
    fn sha(&self) -> &str;
}

impl CommitSha for PullCommit {
    fn sha(&self) -> &str {
        &self.sha
    }
}

// An instant from a REST answer, held to `github_instant`'s shape on arrival so the comparisons
// below stay time comparisons; any other shape fails the answer.
fn instant<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    optional_instant(deserializer)?.ok_or_else(|| D::Error::custom("no instant"))
}

fn optional_instant<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    match Value::deserialize(deserializer)? {
        Value::Null => Ok(None),
        value => super::github_instant(&value)
            .map(|at| Some(at.to_string()))
            .ok_or_else(|| D::Error::custom("not an instant")),
    }
}

// A commit status's state, one of the four GitHub documents; any other fails the answer.
fn status_state<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let state = String::deserialize(deserializer)?;
    if ["error", "failure", "pending", "success"].contains(&state.as_str()) {
        Ok(state)
    } else {
        Err(D::Error::custom("not a status state"))
    }
}

// A READY_FOR_REVIEW_EVENT or CONVERT_TO_DRAFT_EVENT, by its createdAt.
pub(super) enum DraftEvent {
    Ready(String),
    Draft(String),
}

// A half-open ready-for-review interval, [start, end).
type Interval<'a> = (&'a str, &'a str);

#[cfg_attr(test, derive(Debug, PartialEq))]
pub(super) enum CiVerdict {
    Counted { failed_heads: u32, green: bool },
    Incomplete { unplaceable: bool },
    NoChecks,
    Unreadable,
    Capped,
}

// One head's evidence. A head can be red and witnessed green at once (a failed attempt re-run to a
// pass), and red while a reporter on it is still unfinished. `unplaceable` says why it is
// unfinished: `at_merge` cannot place a check run of a run re-run after the merge, not a head still
// running.
#[cfg_attr(test, derive(Debug, PartialEq))]
pub(super) struct HeadVerdict {
    red: bool,
    pub(super) witnessed_green: bool,
    unfinished: bool,
    unplaceable: bool,
}

// What the attempt that stood at the merge shows of a run re-run after the merge, from its check
// runs: red when one concluded red, passed when each job's passed and at least one succeeded.
struct AtMerge {
    red: bool,
    passed: bool,
}

// Conclusions that make a head red: a run's (`startup_failure` exists only on runs) and a check
// run's.
const RUN_RED: [&str; 3] = ["failure", "timed_out", "startup_failure"];
const CHECK_RED: [&str; 2] = ["failure", "timed_out"];
// The conclusions a latest run (on the fallback, a derived-latest check run) may carry on a green
// head, on both routes; any other conclusion, or none, blocks green.
const PASSING: [&str; 3] = ["success", "skipped", "neutral"];
// Commit status states that make a head red; `success` passes and `pending` is unfinished.
const STATUS_RED: [&str; 2] = ["failure", "error"];

impl DraftEvent {
    fn at(&self) -> &str {
        match self {
            DraftEvent::Ready(at) | DraftEvent::Draft(at) => at,
        }
    }
}

impl CheckRun {
    fn by_actions(&self) -> bool {
        self.app
            .as_ref()
            .is_some_and(|app| app.slug == "github-actions")
    }

    // Started no later than the merge, or not yet started. One started after it (a closed-trigger
    // workflow, a post-merge re-run) says nothing about the pull request while it was open, unless
    // `at_merge` places it in the attempt of a run re-run after the merge that stood at the merge.
    fn by_merge(&self, merged_at: &str) -> bool {
        self.started_at
            .as_deref()
            .is_none_or(|started_at| started_at <= merged_at)
    }
}

impl WorkflowRun {
    // Re-run with its latest attempt started after the merge, or not yet started: its conclusion is
    // that attempt's, not the one that stood at the merge (its `created_at` is still the first
    // attempt's), so `at_merge` judges it from its check runs.
    fn rerun_after_merge(&self, merged_at: &str) -> bool {
        self.run_attempt > 1
            && self
                .run_started_at
                .as_deref()
                .is_none_or(|started_at| started_at > merged_at)
    }

    // The attempt that stood at the merge, from this run's GitHub Actions check runs under its check
    // suite. A re-run starts only once the run before it finished, so a check run is that attempt's,
    // or an earlier one's, when it started by the merge, or, with exactly one attempt after it, when
    // it started before that attempt did; one that has not started is a later attempt's. Any other
    // check run is a later attempt's when its job has one started by the merge, since a job runs
    // once per attempt, and otherwise cannot be placed: None.
    fn at_merge(&self, check_runs: &[&CheckRun], merged_at: &str) -> Option<AtMerge> {
        let suite: Vec<&CheckRun> = check_runs
            .iter()
            .copied()
            .filter(|check_run| {
                check_run.by_actions()
                    && check_run
                        .check_suite
                        .as_ref()
                        .is_some_and(|suite| suite.id == self.check_suite_id)
            })
            .collect();
        let started_by_merge = |check_run: &CheckRun| {
            check_run
                .started_at
                .as_deref()
                .is_some_and(|started_at| started_at <= merged_at)
        };
        let ran_at_merge: HashSet<&str> = suite
            .iter()
            .filter(|check_run| started_by_merge(check_run))
            .map(|check_run| check_run.name.as_str())
            .collect();
        let one_re_run_at = self
            .run_started_at
            .as_deref()
            .filter(|_| self.run_attempt == 2);
        let mut placed = Vec::new();
        for check_run in suite {
            let started_at = check_run.started_at.as_deref();
            if started_by_merge(check_run) {
                placed.push(check_run);
            } else if let (Some(re_run_at), Some(started_at)) = (one_re_run_at, started_at) {
                if started_at < re_run_at {
                    placed.push(check_run);
                }
            } else if !ran_at_merge.contains(check_run.name.as_str()) {
                return None;
            }
        }
        let latest = latest_per_check(&placed);
        Some(AtMerge {
            red: placed
                .iter()
                .any(|check_run| concluded(&check_run.conclusion, &CHECK_RED)),
            passed: latest.iter().all(|check_run| {
                check_run.status == "completed" && concluded(&check_run.conclusion, &PASSING)
            }) && latest
                .iter()
                .any(|check_run| succeeded(&check_run.conclusion)),
        })
    }
}

impl CommitStatus {
    fn by_merge(&self, merged_at: &str) -> bool {
        self.created_at.as_str() <= merged_at
    }
}

fn concluded(conclusion: &Option<String>, among: &[&str]) -> bool {
    conclusion
        .as_deref()
        .is_some_and(|conclusion| among.contains(&conclusion))
}

fn succeeded(conclusion: &Option<String>) -> bool {
    conclusion.as_deref() == Some("success")
}

// The pull request's ready-for-review intervals, from its draft events in time order. The first
// event says how it opened: READY_FOR_REVIEW means as a draft, CONVERT_TO_DRAFT or no event means
// ready. The period before it opened is in no interval, so a pass made then never witnesses. Two
// consecutive events of one type cannot be ordered into one history: Err(Unreadable).
pub(super) fn ready_intervals<'a>(
    created_at: &'a str,
    merged_at: &'a str,
    events: &'a [DraftEvent],
) -> Result<Vec<Interval<'a>>, CiVerdict> {
    let mut ordered: Vec<&DraftEvent> = events.iter().collect();
    ordered.sort_by_key(|event| event.at());
    let repeats = ordered.windows(2).any(|pair| {
        matches!(
            pair,
            [DraftEvent::Ready(_), DraftEvent::Ready(_)]
                | [DraftEvent::Draft(_), DraftEvent::Draft(_)]
        )
    });
    if repeats {
        return Err(CiVerdict::Unreadable);
    }
    let opened_ready = !matches!(ordered.first(), Some(DraftEvent::Ready(_)));
    let starts = opened_ready
        .then_some(created_at)
        .into_iter()
        .chain(ordered.iter().filter_map(|event| match event {
            DraftEvent::Ready(at) => Some(at.as_str()),
            DraftEvent::Draft(_) => None,
        }));
    // Events alternate, so each start closes at the next draft event, and the last at the merge.
    let ends = ordered
        .iter()
        .filter_map(|event| match event {
            DraftEvent::Draft(at) => Some(at.as_str()),
            DraftEvent::Ready(_) => None,
        })
        .chain([merged_at]);
    Ok(starts.zip(ends).collect())
}

fn in_ready(at: &str, intervals: &[Interval]) -> bool {
    intervals
        .iter()
        .any(|&(start, end)| start <= at && at < end)
}

// A green head is witnessed when a pass of it began inside a ready interval or it is the
// merged head.
fn witnessed<'a>(
    head_sha: &str,
    passed_at: impl IntoIterator<Item = &'a str>,
    intervals: &[Interval],
    head_ref_oid: &str,
) -> bool {
    head_sha == head_ref_oid || passed_at.into_iter().any(|at| in_ready(at, intervals))
}

// The runs the pull request's own branch made in its own repository, and whether a run of that
// branch came from another repository (a fork's branch of the same name). With the head
// repository gone every run of the branch is another repository's.
pub(super) fn branch_runs(
    runs: Vec<WorkflowRun>,
    branch: &str,
    repository: Option<&str>,
) -> (Vec<WorkflowRun>, bool) {
    let (own, other): (Vec<WorkflowRun>, Vec<WorkflowRun>) = runs
        .into_iter()
        .filter(|run| run.head_branch.as_deref() == Some(branch))
        .partition(|run| Some(run.head_repository.full_name.as_str()) == repository);
    (own, !other.is_empty())
}

// The branch runs no later than the merge, for the re-read that has no `created` filter.
pub(super) fn created_by(runs: Vec<WorkflowRun>, merged_at: &str) -> Vec<WorkflowRun> {
    runs.into_iter()
        .filter(|run| run.created_at.as_str() <= merged_at)
        .collect()
}

// The heads with a run made once the pull request opened.
fn opened_heads<'a>(runs: &'a [WorkflowRun], created_at: &str) -> HashSet<&'a str> {
    runs.iter()
        .filter(|run| run.created_at.as_str() >= created_at)
        .map(|run| run.head_sha.as_str())
        .collect()
}

// A run made before the pull request opened belongs to it only when its commit does: the commit
// list is needed when such a run's commit is not already a head with a run made after it opened.
pub(super) fn needs_commit_list(runs: &[WorkflowRun], created_at: &str) -> bool {
    let opened = opened_heads(runs, created_at);
    runs.iter()
        .any(|run| run.created_at.as_str() < created_at && !opened.contains(run.head_sha.as_str()))
}

// The kept runs: every run made once the pull request opened, and an earlier one whose commit is
// a head with such a run or in the pull request's commit list. Any other earlier run is dropped.
pub(super) fn keep_opened_runs(
    runs: Vec<WorkflowRun>,
    created_at: &str,
    commits: &[PullCommit],
) -> Vec<WorkflowRun> {
    let opened: HashSet<String> = opened_heads(&runs, created_at)
        .into_iter()
        .map(str::to_string)
        .collect();
    runs.into_iter()
        .filter(|run| {
            run.created_at.as_str() >= created_at
                || opened.contains(&run.head_sha)
                || commits.iter().any(|commit| commit.sha == run.head_sha)
        })
        .collect()
}

// The distinct heads of the kept runs, each with its runs, ordered by earliest (created_at, id).
fn heads(runs: &[WorkflowRun]) -> Vec<(&str, Vec<&WorkflowRun>)> {
    let mut ordered: Vec<&WorkflowRun> = runs.iter().collect();
    ordered.sort_by_key(|run| (run.created_at.as_str(), run.id));
    let mut heads: Vec<(&str, Vec<&WorkflowRun>)> = Vec::new();
    for run in ordered {
        match heads.iter_mut().find(|(sha, _)| *sha == run.head_sha) {
            Some((_, head_runs)) => head_runs.push(run),
            None => heads.push((&run.head_sha, vec![run])),
        }
    }
    heads
}

// Each (workflow, trigger)'s latest run by (created_at, id): a workflow's `push` and
// `pull_request` runs on one head are separate verdicts.
fn latest_per_workflow<'a>(head_runs: &[&'a WorkflowRun]) -> Vec<&'a WorkflowRun> {
    let mut latest: HashMap<(u64, &str), &WorkflowRun> = HashMap::new();
    for &run in head_runs {
        let key = (run.workflow_id, run.event.as_str());
        let newer = latest.get(&key).is_none_or(|kept| {
            (run.created_at.as_str(), run.id) > (kept.created_at.as_str(), kept.id)
        });
        if newer {
            latest.insert(key, run);
        }
    }
    latest.into_values().collect()
}

fn completed(run: &WorkflowRun) -> bool {
    run.status.as_deref() == Some("completed")
}

fn red_by_conclusion(head_runs: &[&WorkflowRun], merged_at: &str) -> bool {
    head_runs
        .iter()
        .any(|run| !run.rerun_after_merge(merged_at) && concluded(&run.conclusion, &RUN_RED))
}

// Every workflow's latest run passed, at least one succeeded, and the head is witnessed. A latest
// run re-run after the merge is not green by its runs here and witnesses nothing here: its check
// runs decide it in `judge_head`.
fn witnessed_green_by_runs(
    sha: &str,
    head_runs: &[&WorkflowRun],
    merged_at: &str,
    intervals: &[Interval],
    head_ref_oid: &str,
) -> bool {
    let latest = latest_per_workflow(head_runs);
    let green = latest.iter().all(|run| {
        !run.rerun_after_merge(merged_at) && completed(run) && concluded(&run.conclusion, &PASSING)
    }) && latest.iter().any(|run| succeeded(&run.conclusion));
    let passed_at = head_runs
        .iter()
        .filter(|run| !run.rerun_after_merge(merged_at) && succeeded(&run.conclusion))
        .map(|run| run.created_at.as_str());
    green && witnessed(sha, passed_at, intervals, head_ref_oid)
}

// A cancelled run or a re-run can hide a failed attempt that only the head's check runs still show.
pub(super) fn hidden_attempts(head_runs: &[&WorkflowRun]) -> bool {
    head_runs
        .iter()
        .any(|run| run.conclusion.as_deref() == Some("cancelled") || run.run_attempt > 1)
}

// The heads whose check runs the Actions route reads: those with a run re-run after the merge,
// which only its check runs can judge, and those with hidden attempts. A head already red from its
// runs needs no read for hidden attempts, and the walk ends at the first witnessed green head
// (inclusive).
pub(super) fn heads_needing_check_runs<'a>(
    runs: &'a [WorkflowRun],
    merged_at: &str,
    intervals: &[Interval],
    head_ref_oid: &str,
) -> Vec<&'a str> {
    let mut needed = Vec::new();
    for (sha, head_runs) in heads(runs) {
        let rerun_after_merge = head_runs.iter().any(|run| run.rerun_after_merge(merged_at));
        if rerun_after_merge
            || hidden_attempts(&head_runs) && !red_by_conclusion(&head_runs, merged_at)
        {
            needed.push(sha);
        }
        if witnessed_green_by_runs(sha, &head_runs, merged_at, intervals, head_ref_oid) {
            break;
        }
    }
    needed
}

// The Actions route's heads in order. A head's check runs count toward red only when GitHub
// Actions made them under one of this pull request's kept runs' check suites, so another app, or
// another branch's run on the same commit, never adds a red. A head with a run re-run after the
// merge is judged on those check runs as `judge_head` judges them, with no statuses.
pub(super) fn head_verdicts_from_runs(
    runs: &[WorkflowRun],
    check_runs_by_head: &HashMap<&str, Vec<CheckRun>>,
    merged_at: &str,
    intervals: &[Interval],
    head_ref_oid: &str,
) -> Vec<HeadVerdict> {
    let suites: Vec<u64> = runs.iter().map(|run| run.check_suite_id).collect();
    let ours = |check_run: &CheckRun| {
        check_run.by_actions()
            && check_run
                .check_suite
                .as_ref()
                .is_some_and(|suite| suites.contains(&suite.id))
    };
    heads(runs)
        .into_iter()
        .map(|(sha, head_runs)| {
            if head_runs.iter().any(|run| run.rerun_after_merge(merged_at)) {
                let check_runs: Vec<&CheckRun> = check_runs_by_head
                    .get(sha)
                    .into_iter()
                    .flatten()
                    .filter(|check_run| ours(check_run))
                    .collect();
                return judge_head(
                    sha,
                    &head_runs,
                    Some(&suites),
                    &check_runs,
                    &[],
                    merged_at,
                    intervals,
                    head_ref_oid,
                );
            }
            let red = red_by_conclusion(&head_runs, merged_at)
                || check_runs_by_head.get(sha).is_some_and(|check_runs| {
                    check_runs.iter().any(|check_run| {
                        ours(check_run) && concluded(&check_run.conclusion, &CHECK_RED)
                    })
                });
            let unfinished = latest_per_workflow(&head_runs)
                .iter()
                .any(|run| !completed(run));
            HeadVerdict {
                red,
                witnessed_green: witnessed_green_by_runs(
                    sha,
                    &head_runs,
                    merged_at,
                    intervals,
                    head_ref_oid,
                ),
                unfinished,
                unplaceable: false,
            }
        })
        .collect()
}

// The stand-in for a workflow's latest run among check runs judged in full: each (app, name)'s
// check run with the greatest id.
fn latest_per_check<'a>(check_runs: &[&'a CheckRun]) -> Vec<&'a CheckRun> {
    let mut latest: HashMap<(Option<&str>, &str), &CheckRun> = HashMap::new();
    for &check_run in check_runs {
        let key = (
            check_run.app.as_ref().map(|app| app.slug.as_str()),
            check_run.name.as_str(),
        );
        if latest.get(&key).is_none_or(|kept| check_run.id > kept.id) {
            latest.insert(key, check_run);
        }
    }
    latest.into_values().collect()
}

// The fallback route's heads: every commit in the pull request's commit list, oldest first, judged
// on its `filter=all` check runs from every app and its commit statuses. A commit with neither is
// a head with no evidence.
pub(super) fn head_verdicts_from_check_runs(
    commits: &[PullCommit],
    all_by_sha: &HashMap<&str, Vec<CheckRun>>,
    statuses_by_sha: &HashMap<&str, Vec<CommitStatus>>,
    merged_at: &str,
    intervals: &[Interval],
    head_ref_oid: &str,
) -> Result<Vec<HeadVerdict>, CiVerdict> {
    commits
        .iter()
        .map(|commit| {
            let sha = commit.sha.as_str();
            head_verdict_all(
                sha,
                &[],
                None,
                all_by_sha.get(sha).map_or(&[][..], Vec::as_slice),
                statuses_by_sha.get(sha).map_or(&[][..], Vec::as_slice),
                merged_at,
                intervals,
                head_ref_oid,
            )
        })
        .collect()
}

// Each context with a status posted by the merge, as its latest such status; a context still
// pending then takes its first later result instead, and stays pending without one, so a merge
// made before CI finished is judged by how that CI ended.
fn status_outcomes<'a>(statuses: &'a [CommitStatus], merged_at: &str) -> Vec<&'a CommitStatus> {
    let mut latest: HashMap<&str, &CommitStatus> = HashMap::new();
    for status in statuses.iter().filter(|status| status.by_merge(merged_at)) {
        if latest
            .get(status.context.as_str())
            .is_none_or(|kept| status.id > kept.id)
        {
            latest.insert(&status.context, status);
        }
    }
    latest
        .into_values()
        .map(|outcome| {
            if outcome.state != "pending" {
                return outcome;
            }
            statuses
                .iter()
                .filter(|status| {
                    status.context == outcome.context
                        && !status.by_merge(merged_at)
                        && status.state != "pending"
                })
                .min_by_key(|status| status.id)
                .unwrap_or(outcome)
        })
        .collect()
}

// One head judged on every reporter: `judge_head`. Two statuses sharing an id would leave a
// context's outcome to the answer's order: Err(Unreadable).
#[allow(clippy::too_many_arguments)] // one head's evidence from three reporters, and the pull request's clock
pub(super) fn head_verdict_all(
    sha: &str,
    head_runs: &[&WorkflowRun],
    actions: Option<&[u64]>,
    check_runs: &[CheckRun],
    statuses: &[CommitStatus],
    merged_at: &str,
    intervals: &[Interval],
    head_ref_oid: &str,
) -> Result<HeadVerdict, CiVerdict> {
    let mut ids = HashSet::new();
    if !statuses.iter().all(|status| ids.insert(status.id)) {
        return Err(CiVerdict::Unreadable);
    }
    let check_runs: Vec<&CheckRun> = check_runs.iter().collect();
    Ok(judge_head(
        sha,
        head_runs,
        actions,
        &check_runs,
        statuses,
        merged_at,
        intervals,
        head_ref_oid,
    ))
}

// One head judged on its kept runs, its check runs and its commit statuses, a check run or status
// counting only when it began by the merge. With `actions` (the Actions route) a GitHub Actions
// check run is left to the runs, adding a red only under one of those check suites; without it
// (the fallback) every check run is judged in full. A run re-run after the merge stands in, on
// either route, by the attempt that stood at the merge as `at_merge` reads it from that run's own
// check suite, each such run apart, and witnesses by its creation like any run; one whose check
// runs `at_merge` cannot place leaves the head unfinished, not red and `unplaceable`, so a walk
// reaching it reads Incomplete with that flag. A head red from several reporters is one red head.
#[allow(clippy::too_many_arguments)] // one head's evidence from three reporters, and the pull request's clock
fn judge_head(
    sha: &str,
    head_runs: &[&WorkflowRun],
    actions: Option<&[u64]>,
    check_runs: &[&CheckRun],
    statuses: &[CommitStatus],
    merged_at: &str,
    intervals: &[Interval],
    head_ref_oid: &str,
) -> HeadVerdict {
    let Some(at_merge) = head_runs
        .iter()
        .filter(|run| run.rerun_after_merge(merged_at))
        .map(|run| {
            run.at_merge(check_runs, merged_at)
                .map(|at_merge| (run.id, at_merge))
        })
        .collect::<Option<HashMap<u64, AtMerge>>>()
    else {
        // A red here may be a later attempt's, so the head is not counted red either.
        return HeadVerdict {
            red: false,
            witnessed_green: false,
            unfinished: true,
            unplaceable: true,
        };
    };
    let rerun_suites: Vec<u64> = head_runs
        .iter()
        .filter(|run| at_merge.contains_key(&run.id))
        .map(|run| run.check_suite_id)
        .collect();
    let judged_in_full = |check_run: &CheckRun| actions.is_none() || !check_run.by_actions();
    let under_suites = |check_run: &CheckRun| {
        actions.is_some_and(|suites| {
            check_run.by_actions()
                && check_run
                    .check_suite
                    .as_ref()
                    .is_some_and(|suite| suites.contains(&suite.id))
        })
    };
    let counted: Vec<&CheckRun> = check_runs
        .iter()
        .copied()
        .filter(|check_run| {
            check_run.by_merge(merged_at)
                && !check_run
                    .check_suite
                    .as_ref()
                    .is_some_and(|suite| rerun_suites.contains(&suite.id))
        })
        .collect();
    let judged: Vec<&CheckRun> = counted
        .iter()
        .copied()
        .filter(|check_run| judged_in_full(check_run))
        .collect();
    let posted: Vec<&CommitStatus> = statuses
        .iter()
        .filter(|status| status.by_merge(merged_at))
        .collect();
    let outcomes = status_outcomes(statuses, merged_at);
    let latest_runs = latest_per_workflow(head_runs);
    let latest_checks = latest_per_check(&judged);
    let run_passing = |run: &WorkflowRun| match at_merge.get(&run.id) {
        Some(at_merge) => at_merge.passed,
        None => completed(run) && concluded(&run.conclusion, &PASSING),
    };
    let run_succeeded = |run: &WorkflowRun| match at_merge.get(&run.id) {
        Some(at_merge) => at_merge.passed,
        None => succeeded(&run.conclusion),
    };

    let red = red_by_conclusion(head_runs, merged_at)
        || at_merge.values().any(|at_merge| at_merge.red)
        || counted.iter().any(|check_run| {
            (judged_in_full(check_run) || under_suites(check_run))
                && concluded(&check_run.conclusion, &CHECK_RED)
        })
        || posted
            .iter()
            .chain(&outcomes)
            .any(|status| STATUS_RED.contains(&status.state.as_str()));
    let green = latest_runs.iter().all(|run| run_passing(run))
        && latest_checks.iter().all(|check_run| {
            check_run.status == "completed" && concluded(&check_run.conclusion, &PASSING)
        })
        && outcomes.iter().all(|status| status.state == "success")
        && (latest_runs.iter().any(|run| run_succeeded(run))
            || latest_checks
                .iter()
                .any(|check_run| succeeded(&check_run.conclusion))
            || outcomes.iter().any(|status| status.state == "success"));
    // A run and a check run witness by when they started, a status by when it was posted: the
    // instant it reached `success`.
    let passed_at = head_runs
        .iter()
        .filter(|run| run_succeeded(run))
        .map(|run| run.created_at.as_str())
        .chain(
            judged
                .iter()
                .filter(|check_run| succeeded(&check_run.conclusion))
                .filter_map(|check_run| check_run.started_at.as_deref()),
        )
        .chain(
            posted
                .iter()
                .filter(|status| status.state == "success")
                .map(|status| status.created_at.as_str()),
        );
    HeadVerdict {
        red,
        witnessed_green: green && witnessed(sha, passed_at, intervals, head_ref_oid),
        unfinished: latest_runs
            .iter()
            .any(|run| !at_merge.contains_key(&run.id) && !completed(run))
            || latest_checks
                .iter()
                .any(|check_run| check_run.status != "completed")
            || outcomes.iter().any(|status| status.state == "pending"),
        unplaceable: false,
    }
}

// One head of the Actions route's walk once another reporter shows, judged on every reporter: its
// GitHub Actions check runs add a red under the kept runs' check suites only where its runs may
// hide a failed attempt they do not already show, and a run re-run after the merge is judged on its
// check suite's check runs either way.
pub(super) fn head_verdict_on_walk(
    sha: &str,
    runs: &[WorkflowRun],
    check_runs: &[CheckRun],
    statuses: &[CommitStatus],
    merged_at: &str,
    intervals: &[Interval],
    head_ref_oid: &str,
) -> Result<HeadVerdict, CiVerdict> {
    let suites: Vec<u64> = runs.iter().map(|run| run.check_suite_id).collect();
    let head_runs: Vec<&WorkflowRun> = runs.iter().filter(|run| run.head_sha == sha).collect();
    let actions = if hidden_attempts(&head_runs) && !red_by_conclusion(&head_runs, merged_at) {
        &suites[..]
    } else {
        &[]
    };
    head_verdict_all(
        sha,
        &head_runs,
        Some(actions),
        check_runs,
        statuses,
        merged_at,
        intervals,
        head_ref_oid,
    )
}

// Whether the merged head shows a reporter other than GitHub Actions: another app's (or no app's)
// check run, or any commit status, from by the merge. Evidence only from after it reveals nothing.
pub(super) fn reveals_other_reporter(
    check_runs: &[CheckRun],
    statuses: &[CommitStatus],
    merged_at: &str,
) -> bool {
    check_runs
        .iter()
        .any(|check_run| !check_run.by_actions() && check_run.by_merge(merged_at))
        || statuses.iter().any(|status| status.by_merge(merged_at))
}

// The heads in order when another reporter is present: the commit list, with each head only the
// runs name (replaced by a force-push, or before the pull request opened) placed before the first
// listed commit whose earliest run is later than its own, and last when none is. One earlier than
// every listed commit's runs goes first; a listed commit without a run anchors nothing.
pub(super) fn ordered_heads(commits: &[PullCommit], runs: &[WorkflowRun]) -> Vec<String> {
    // Each head with a run, by its earliest run's (created_at, id), in that order.
    let earliest: Vec<(&str, (&str, u64))> = heads(runs)
        .into_iter()
        .map(|(sha, head_runs)| (sha, (head_runs[0].created_at.as_str(), head_runs[0].id)))
        .collect();
    let earliest_of = |sha: &str| {
        earliest
            .iter()
            .find(|(head, _)| *head == sha)
            .map(|&(_, first)| first)
    };
    let mut replaced = earliest
        .iter()
        .filter(|(sha, _)| commits.iter().all(|commit| commit.sha != *sha))
        .peekable();
    let mut ordered = Vec::new();
    let mut place_before = |anchor: Option<(&str, u64)>, ordered: &mut Vec<String>| {
        while let Some((sha, _)) =
            replaced.next_if(|(_, first)| anchor.is_none_or(|anchor| *first < anchor))
        {
            ordered.push(sha.to_string());
        }
    };
    place_before(
        commits
            .iter()
            .filter_map(|commit| earliest_of(&commit.sha))
            .min(),
        &mut ordered,
    );
    for commit in commits {
        if let Some(anchor) = earliest_of(&commit.sha) {
            place_before(Some(anchor), &mut ordered);
        }
        ordered.push(commit.sha.clone());
    }
    place_before(None, &mut ordered);
    ordered
}

// A kept runs list without a run on the merged head (an empty list included) is not trusted until
// the merged head's check runs are read (`cross_check_page`): GitHub has answered an empty list for
// a head that had runs.
pub(super) fn runs_carry_merged_head(runs: &[WorkflowRun], head_ref_oid: &str) -> bool {
    runs.iter().any(|run| run.head_sha == head_ref_oid)
}

// The most pages of the merged head's check runs the cross-check reads.
const CROSS_CHECK_PAGES: usize = 3;

// What one page of the merged head's check runs says about a runs list lacking that head.
#[cfg_attr(test, derive(Debug, PartialEq))]
pub(super) enum CrossCheck {
    // A GitHub Actions check run started by the merge: the list is short and is re-read.
    Evidence,
    // No evidence yet and GitHub has another page within the bound: read it.
    NextPage,
    // No evidence on any page: the list stands as read.
    Clean,
}

// Classifies page `page` (1-based) of the merged head's check runs; `more` is whether GitHub has a
// further page. Evidence is a GitHub Actions check run started no later than the merge, or not yet
// started: check runs started after it (closed-trigger workflows on the merged head) and other
// apps' check runs are not. Three pages without evidence and a further page: Err(Capped).
pub(super) fn cross_check_page(
    page: usize,
    check_runs: &[CheckRun],
    more: bool,
    merged_at: &str,
) -> Result<CrossCheck, CiVerdict> {
    let evidence = check_runs
        .iter()
        .any(|check_run| check_run.by_actions() && check_run.by_merge(merged_at));
    if evidence {
        Ok(CrossCheck::Evidence)
    } else if !more {
        Ok(CrossCheck::Clean)
    } else if page < CROSS_CHECK_PAGES {
        Ok(CrossCheck::NextPage)
    } else {
        Err(CiVerdict::Capped)
    }
}

// A pull request's verdict, and whether any head read had an unfinished reporter, red or not,
// including a head after the one that settled it. Such a verdict is shown but never saved.
pub(super) struct PrRead {
    pub(super) verdict: CiVerdict,
    pub(super) unfinished_heads: bool,
}

pub(super) fn pr_read(heads: &[HeadVerdict]) -> PrRead {
    PrRead {
        verdict: pr_verdict(heads),
        unfinished_heads: heads.iter().any(|head| head.unfinished),
    }
}

impl PrRead {
    // Folds in the heads the walk did not reach, judged on evidence already read. An unfinished
    // reporter on one keeps the verdict from being saved, and so does a head whose evidence cannot
    // be judged, which may hide one; the verdict itself is unchanged.
    pub(super) fn with_unreached(
        mut self,
        unreached: impl IntoIterator<Item = Result<HeadVerdict, CiVerdict>>,
    ) -> Self {
        self.unfinished_heads |= unreached
            .into_iter()
            .any(|head| head.map_or(true, |head| head.unfinished));
        self
    }
}

// Walks the heads in order: red heads before the first witnessed green head count (that head
// counting once if it is red too); an unfinished head that is not red, before it, leaves the pull
// request Incomplete, carrying that head's `unplaceable`; no red, witnessed green or unfinished head
// at all is NoChecks.
fn pr_verdict(heads: &[HeadVerdict]) -> CiVerdict {
    let mut failed_heads = 0;
    for head in heads {
        if head.unfinished && !head.red {
            return CiVerdict::Incomplete {
                unplaceable: head.unplaceable,
            };
        }
        failed_heads += u32::from(head.red);
        if head.witnessed_green {
            return CiVerdict::Counted {
                failed_heads,
                green: true,
            };
        }
    }
    if failed_heads == 0 {
        CiVerdict::NoChecks
    } else {
        CiVerdict::Counted {
            failed_heads,
            green: false,
        }
    }
}

#[cfg(test)]
mod tests;
