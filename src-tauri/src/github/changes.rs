// Change lead time evidence for one repository: what its deployments, their statuses, its closed
// pull requests and the traced pull requests' commits say, narrowed on arrival. Nothing here makes
// a request. Every instant has passed `repository_instant`, so string order is time order. A
// commit id, an environment name or a node id is compared here and never kept.

use std::collections::{HashMap, HashSet};

use serde::{de::Error as _, Deserialize, Deserializer, Serialize};
use serde_json::Value;

// One deployment from the REST list; serde drops its creator, payload, description and every
// other field GitHub sends.
#[derive(Deserialize)]
pub(super) struct Deployment {
    pub(super) id: u64,
    pub(super) node_id: String,
    pub(super) sha: String,
    pub(super) environment: String,
    pub(super) production_environment: Option<bool>,
    #[serde(deserialize_with = "instant")]
    pub(super) created_at: String,
}

impl Deployment {
    // GitHub's own production flag, or an environment named production in any letter case.
    pub(super) fn is_production(&self) -> bool {
        self.production_environment == Some(true)
            || self.environment.eq_ignore_ascii_case("production")
    }
}

// One production deployment's statuses as the GraphQL read gave them, each state with its
// instant, and whether GitHub holds more than the answer carried.
pub(super) struct DeploymentStatuses {
    pub(super) states: Vec<(String, String)>,
    pub(super) capped: bool,
}

impl DeploymentStatuses {
    // When the deployment first succeeded: a later success is a redeploy of what already shipped.
    fn success_at(&self) -> Option<&str> {
        self.states
            .iter()
            .filter(|(state, _)| state == "SUCCESS")
            .map(|(_, at)| at.as_str())
            .min()
    }
}

// One closed pull request from the REST list; serde drops its title, body, accounts and branches.
#[derive(Deserialize)]
pub(super) struct ClosedPull {
    pub(super) number: u64,
    pub(super) merge_commit_sha: Option<String>,
    #[serde(deserialize_with = "instant")]
    pub(super) created_at: String,
    #[serde(deserialize_with = "optional_instant")]
    pub(super) merged_at: Option<String>,
}

// One commit of a traced pull request: its id, to refuse a list naming one twice or by an id that
// is no `Sha`, and when it was committed. Its author, committer name and email, and message are dropped on arrival.
#[derive(Deserialize)]
pub(super) struct DatedCommit {
    sha: String,
    commit: CommitDetail,
}

#[derive(Deserialize)]
struct CommitDetail {
    committer: Committer,
}

#[derive(Deserialize)]
struct Committer {
    #[serde(deserialize_with = "instant")]
    date: String,
}

impl super::ci::CommitSha for DatedCommit {
    fn sha(&self) -> &str {
        &self.sha
    }
}

// An instant from a REST answer, held to `repository_instant` on arrival: an impossible calendar
// date fails the answer.
fn instant<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    optional_instant(deserializer)?.ok_or_else(|| D::Error::custom("no instant"))
}

fn optional_instant<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    match Value::deserialize(deserializer)? {
        Value::Null => Ok(None),
        value => super::repository_instant(&value)
            .map(|at| Some(at.to_string()))
            .ok_or_else(|| D::Error::custom("not an instant")),
    }
}

// Every deployment names a commit id, a node id the statuses read can ask for, and an id of its
// own.
pub(super) fn valid_deployments(deployments: &[Deployment]) -> bool {
    let mut ids = HashSet::new();
    deployments.iter().all(|deployment| {
        super::Sha::new(&deployment.sha).is_some()
            && super::repository_node_id(&Value::from(deployment.node_id.as_str())).is_some()
            && ids.insert(deployment.id)
    })
}

// Every pull request has a number of its own, and every merged one a merge commit id.
pub(super) fn valid_pulls(pulls: &[ClosedPull]) -> bool {
    let mut numbers = HashSet::new();
    pulls.iter().all(|pull| {
        (1..=super::JS_SAFE_INTEGER).contains(&pull.number)
            && numbers.insert(pull.number)
            && (pull.merged_at.is_none()
                || pull
                    .merge_commit_sha
                    .as_deref()
                    .and_then(super::Sha::new)
                    .is_some())
    })
}

// A production deployment's statuses, from the GraphQL node asked for by its node id. The node
// must be that deployment: the same id, commit and environment the REST list gave.
pub(super) fn statuses(deployment: &Deployment, node: &Value) -> Option<DeploymentStatuses> {
    let same = node["databaseId"].as_u64() == Some(deployment.id)
        && node["commitOid"].as_str() == Some(deployment.sha.as_str())
        && node["environment"].as_str() == Some(deployment.environment.as_str());
    let capped = node["statuses"]["pageInfo"]["hasNextPage"].as_bool()?;
    let states = node["statuses"]["nodes"]
        .as_array()?
        .iter()
        .map(|status| {
            let state = status["state"].as_str()?;
            let at = super::repository_instant(&status["createdAt"])?;
            Some((state.to_string(), at.to_string()))
        })
        .collect::<Option<Vec<_>>>()?;
    same.then_some(DeploymentStatuses { states, capped })
}

// The deployments read, newest first, whether more lay past them, and the production ones'
// statuses by deployment id.
pub(super) struct History<'a> {
    pub(super) capped: bool,
    pub(super) deployments: &'a [Deployment],
    pub(super) statuses: &'a HashMap<u64, DeploymentStatuses>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Trace {
    OutsideHistory,
    StatusesCapped,
    Traced { deployed_at: String },
    Awaiting,
    Untraced,
}

// What the deployments say of one merge, first match wins: merged before the oldest deployment a
// capped list read; a production deployment of the merge commit whose statuses ran past the
// answer; the earliest success, at or after the merge, of a production deployment of the merge
// commit; merged after the latest production success; anything else is untraced. A production
// deployment whose statuses ran past the answer and show no success may have succeeded at an
// unknown time, so while one exists no merge is awaiting; one that shows a success is bounded by
// it, since its first success is at or before the one seen.
pub(super) fn classify(sha: &str, merged_at: &str, history: &History) -> Trace {
    let oldest = history
        .deployments
        .iter()
        .map(|deployment| deployment.created_at.as_str())
        .min();
    if history.capped && oldest.is_some_and(|oldest| merged_at < oldest) {
        return Trace::OutsideHistory;
    }
    let production = || {
        history
            .deployments
            .iter()
            .filter(|deployment| deployment.is_production())
            .filter_map(|deployment| {
                history
                    .statuses
                    .get(&deployment.id)
                    .map(|statuses| (deployment, statuses))
            })
    };
    let of_merge = || production().filter(|(deployment, _)| deployment.sha == sha);
    if of_merge().any(|(_, statuses)| statuses.capped) {
        return Trace::StatusesCapped;
    }
    if let Some(at) = of_merge()
        .filter_map(|(_, statuses)| statuses.success_at())
        .filter(|at| *at >= merged_at)
        .min()
    {
        return Trace::Traced {
            deployed_at: at.to_string(),
        };
    }
    if production().any(|(_, statuses)| statuses.capped && statuses.success_at().is_none()) {
        return Trace::Untraced;
    }
    match production()
        .filter_map(|(_, statuses)| statuses.success_at())
        .max()
    {
        Some(latest) if merged_at > latest => Trace::Awaiting,
        _ => Trace::Untraced,
    }
}

// The change evidence the page receives for one repository: the two lists' counts and oldest
// instants, each production deployment's first success, and each merge's trace and commit times,
// or why there is none.
#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub(super) enum EngineeringChanges {
    Read {
        read_at: String,
        deployments: DeploymentsRead,
        production_deployments: Vec<ProductionDeployment>,
        pulls: PullsRead,
        merges: Vec<Merge>,
    },
    Unavailable {
        reason: &'static str,
        reset: Option<String>,
        deployments_missing: Vec<String>,
    },
}

impl EngineeringChanges {
    pub(super) fn unavailable(reason: &'static str, reset: Option<String>) -> Self {
        EngineeringChanges::Unavailable {
            reason,
            reset,
            deployments_missing: Vec::new(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeploymentsRead {
    read: usize,
    capped: bool,
    oldest_created_at: Option<String>,
    production: usize,
    statuses_capped: usize,
}

// One production deployment whose statuses were read: when it first succeeded, or null when
// GitHub holds more statuses than the answer carried, since the success may lie past them.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProductionDeployment {
    succeeded_at: Option<String>,
    statuses_capped: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PullsRead {
    read: usize,
    capped: bool,
    oldest_created_at: Option<String>,
}

// One merged pull request. `commits` is set only for a traced one: `read` with its committer
// dates in the list's order, or `capped`, `unreadable` or `not-read` without them.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Merge {
    pub(super) number: u64,
    merged_at: String,
    trace: &'static str,
    deployed_at: Option<String>,
    commits: Option<&'static str>,
    committed_at: Vec<String>,
}

impl Merge {
    // The commit list read's outcome: the list, or why it gives no times. An empty list cannot
    // be a merged pull request's, nor can one naming a commit by an id that is no `Sha`.
    pub(super) fn commits_read(&mut self, read: Result<Vec<DatedCommit>, &'static str>) {
        match read {
            Ok(commits)
                if !commits.is_empty()
                    && commits
                        .iter()
                        .all(|commit| super::Sha::new(&commit.sha).is_some()) =>
            {
                self.commits = Some("read");
                self.committed_at = commits
                    .into_iter()
                    .map(|commit| commit.commit.committer.date)
                    .collect();
            }
            Ok(_) => self.commits = Some("unreadable"),
            Err(reason) => self.commits = Some(reason),
        }
    }
}

// Each merged pull request, in the order the list gave them, with its trace.
pub(super) fn merges(pulls: &[ClosedPull], history: &History) -> Vec<Merge> {
    pulls
        .iter()
        .filter_map(|pull| {
            let merged_at = pull.merged_at.as_deref()?;
            let sha = pull.merge_commit_sha.as_deref()?;
            let (trace, deployed_at) = match classify(sha, merged_at, history) {
                Trace::Traced { deployed_at } => ("traced", Some(deployed_at)),
                Trace::Awaiting => ("awaiting", None),
                Trace::OutsideHistory => ("outside-history", None),
                Trace::Untraced => ("untraced", None),
                Trace::StatusesCapped => ("statuses-capped", None),
            };
            Some(Merge {
                number: pull.number,
                merged_at: merged_at.to_string(),
                trace,
                commits: deployed_at.is_some().then_some("not-read"),
                deployed_at,
                committed_at: Vec::new(),
            })
        })
        .collect()
}

// Which merges have their commit lists read, as indexes in read order: the traced ones, latest
// merge first and then the higher number, up to `limit`. The rest stay `not-read`.
pub(super) fn commit_reads(merges: &[Merge], limit: usize) -> Vec<usize> {
    let mut traced: Vec<usize> = (0..merges.len())
        .filter(|&i| merges[i].deployed_at.is_some())
        .collect();
    traced.sort_by(|&a, &b| {
        (&merges[b].merged_at, merges[b].number).cmp(&(&merges[a].merged_at, merges[a].number))
    });
    traced.truncate(limit);
    traced
}

// The repository's change evidence. Its `readAt` is `now`, or the latest instant GitHub's own
// clock gave the lists if that is later; committer dates come from the committer's clock and are
// left out.
pub(super) fn read(
    now: String,
    history: &History,
    pulls: &[ClosedPull],
    pulls_capped: bool,
    merges: Vec<Merge>,
) -> EngineeringChanges {
    let latest = history
        .deployments
        .iter()
        .map(|deployment| deployment.created_at.as_str())
        .chain(
            history
                .statuses
                .values()
                .flat_map(|statuses| statuses.states.iter().map(|(_, at)| at.as_str())),
        )
        .chain(
            pulls
                .iter()
                .flat_map(|pull| [Some(pull.created_at.as_str()), pull.merged_at.as_deref()])
                .flatten(),
        )
        .max();
    EngineeringChanges::Read {
        read_at: latest.map_or(now.clone(), |latest| now.max(latest.to_string())),
        deployments: DeploymentsRead {
            read: history.deployments.len(),
            capped: history.capped,
            oldest_created_at: history
                .deployments
                .iter()
                .map(|deployment| deployment.created_at.clone())
                .min(),
            production: history.statuses.len(),
            statuses_capped: history
                .statuses
                .values()
                .filter(|statuses| statuses.capped)
                .count(),
        },
        production_deployments: history
            .deployments
            .iter()
            .filter(|deployment| deployment.is_production())
            .filter_map(|deployment| history.statuses.get(&deployment.id))
            .map(|statuses| ProductionDeployment {
                succeeded_at: if statuses.capped {
                    None
                } else {
                    statuses.success_at().map(str::to_string)
                },
                statuses_capped: statuses.capped,
            })
            .collect(),
        pulls: PullsRead {
            read: pulls.len(),
            capped: pulls_capped,
            oldest_created_at: pulls.iter().map(|pull| pull.created_at.clone()).min(),
        },
        merges,
    }
}

#[cfg(test)]
mod tests;
