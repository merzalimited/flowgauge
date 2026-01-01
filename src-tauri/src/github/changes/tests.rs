use super::*;

const MERGE: &str = "merge";
const OTHER: &str = "other";

fn deployment(id: u64, sha: &str, environment: &str, flag: Option<bool>, at: &str) -> Deployment {
    Deployment {
        id,
        node_id: format!("D_{id}"),
        sha: sha.into(),
        environment: environment.into(),
        production_environment: flag,
        created_at: at.into(),
    }
}

fn production(id: u64, sha: &str, at: &str) -> Deployment {
    deployment(id, sha, "live", Some(true), at)
}

fn statuses(id: u64, states: &[(&str, &str)], capped: bool) -> (u64, DeploymentStatuses) {
    (
        id,
        DeploymentStatuses {
            states: states
                .iter()
                .map(|(state, at)| (state.to_string(), at.to_string()))
                .collect(),
            capped,
        },
    )
}

fn traced(at: &str) -> Trace {
    Trace::Traced {
        deployed_at: at.into(),
    }
}

// A case, whether the inventory was capped, the deployments newest first, each production
// deployment's statuses, the merge commit's merge instant, and the class.
type Row = (
    &'static str,
    bool,
    Vec<Deployment>,
    Vec<(u64, DeploymentStatuses)>,
    &'static str,
    Trace,
);

// Each row worked by hand from the card's rules.
#[test]
fn change_trace_cases() {
    let rows: Vec<Row> = vec![
        (
            "traced at the deployment's earliest SUCCESS status",
            false,
            vec![production(1, MERGE, "2026-08-10T10:00:00Z")],
            vec![statuses(
                1,
                &[
                    ("SUCCESS", "2026-08-10T10:20:00Z"),
                    ("IN_PROGRESS", "2026-08-10T10:01:00Z"),
                    ("SUCCESS", "2026-08-10T10:05:00Z"),
                ],
                false,
            )],
            "2026-08-10T09:00:00Z",
            traced("2026-08-10T10:05:00Z"),
        ),
        (
            "a redeploy keeps the earliest success",
            false,
            vec![
                production(2, MERGE, "2026-08-12T10:00:00Z"),
                production(1, MERGE, "2026-08-10T10:00:00Z"),
            ],
            vec![
                statuses(2, &[("SUCCESS", "2026-08-12T10:05:00Z")], false),
                statuses(1, &[("SUCCESS", "2026-08-10T10:05:00Z")], false),
            ],
            "2026-08-10T09:00:00Z",
            traced("2026-08-10T10:05:00Z"),
        ),
        (
            "a success before the merge does not link",
            false,
            vec![
                production(2, MERGE, "2026-08-12T10:00:00Z"),
                production(1, MERGE, "2026-08-09T10:00:00Z"),
            ],
            vec![
                statuses(2, &[("SUCCESS", "2026-08-12T10:05:00Z")], false),
                statuses(1, &[("SUCCESS", "2026-08-09T10:05:00Z")], false),
            ],
            "2026-08-10T09:00:00Z",
            traced("2026-08-12T10:05:00Z"),
        ),
        (
            "a non-production match is ignored",
            false,
            vec![deployment(
                1,
                MERGE,
                "staging",
                Some(false),
                "2026-08-10T10:00:00Z",
            )],
            vec![statuses(1, &[("SUCCESS", "2026-08-10T10:05:00Z")], false)],
            "2026-08-10T09:00:00Z",
            Trace::Untraced,
        ),
        (
            "PRODUCTION in capitals counts",
            false,
            vec![deployment(
                1,
                MERGE,
                "PRODUCTION",
                None,
                "2026-08-10T10:00:00Z",
            )],
            vec![statuses(1, &[("SUCCESS", "2026-08-10T10:05:00Z")], false)],
            "2026-08-10T09:00:00Z",
            traced("2026-08-10T10:05:00Z"),
        ),
        (
            "FAILURE or INACTIVE only does not count",
            false,
            vec![
                production(3, OTHER, "2026-08-11T10:00:00Z"),
                production(2, MERGE, "2026-08-10T12:00:00Z"),
                production(1, MERGE, "2026-08-10T10:00:00Z"),
            ],
            vec![
                statuses(3, &[("SUCCESS", "2026-08-11T10:05:00Z")], false),
                statuses(2, &[("INACTIVE", "2026-08-10T12:05:00Z")], false),
                statuses(1, &[("FAILURE", "2026-08-10T10:05:00Z")], false),
            ],
            "2026-08-10T09:00:00Z",
            Trace::Untraced,
        ),
        (
            "awaiting: merged after the latest successful production deployment",
            false,
            vec![
                production(2, OTHER, "2026-08-10T10:00:00Z"),
                production(1, OTHER, "2026-08-08T10:00:00Z"),
            ],
            vec![
                statuses(2, &[("SUCCESS", "2026-08-10T10:05:00Z")], false),
                statuses(1, &[("SUCCESS", "2026-08-08T10:05:00Z")], false),
            ],
            "2026-08-11T09:00:00Z",
            Trace::Awaiting,
        ),
        (
            "untraced: another production deployment's capped statuses show no success",
            false,
            vec![
                production(2, OTHER, "2026-08-10T10:00:00Z"),
                production(1, OTHER, "2026-08-08T10:00:00Z"),
            ],
            vec![
                statuses(2, &[("SUCCESS", "2026-08-10T10:05:00Z")], false),
                statuses(1, &[("IN_PROGRESS", "2026-08-08T10:01:00Z")], true),
            ],
            "2026-08-11T09:00:00Z",
            Trace::Untraced,
        ),
        (
            "awaiting: a capped deployment with a visible success still bounds the latest",
            false,
            vec![
                production(2, OTHER, "2026-08-10T10:00:00Z"),
                production(1, OTHER, "2026-08-08T10:00:00Z"),
            ],
            vec![
                statuses(2, &[("SUCCESS", "2026-08-10T10:05:00Z")], false),
                statuses(1, &[("SUCCESS", "2026-08-08T10:05:00Z")], true),
            ],
            "2026-08-11T09:00:00Z",
            Trace::Awaiting,
        ),
        (
            "untraced: merged before a later success that did not ship it",
            false,
            vec![production(1, OTHER, "2026-08-10T10:00:00Z")],
            vec![statuses(1, &[("SUCCESS", "2026-08-10T10:05:00Z")], false)],
            "2026-08-09T09:00:00Z",
            Trace::Untraced,
        ),
        (
            "no success at all gives untraced, not awaiting",
            false,
            vec![production(1, OTHER, "2026-08-10T10:00:00Z")],
            vec![statuses(1, &[("FAILURE", "2026-08-10T10:05:00Z")], false)],
            "2026-08-11T09:00:00Z",
            Trace::Untraced,
        ),
        (
            "outside-history: capped and merged before the oldest deployment read",
            true,
            vec![production(1, MERGE, "2026-08-10T10:00:00Z")],
            vec![statuses(1, &[("SUCCESS", "2026-08-10T10:05:00Z")], false)],
            "2026-08-10T09:59:59Z",
            Trace::OutsideHistory,
        ),
        (
            "a merge exactly at the oldest instant, whose deployment then succeeds, is traced",
            true,
            vec![production(1, MERGE, "2026-08-10T10:00:00Z")],
            vec![statuses(1, &[("SUCCESS", "2026-08-10T10:05:00Z")], false)],
            "2026-08-10T10:00:00Z",
            traced("2026-08-10T10:05:00Z"),
        ),
        (
            "a whole inventory never puts a merge outside it",
            false,
            vec![production(1, OTHER, "2026-08-10T10:00:00Z")],
            vec![statuses(1, &[("SUCCESS", "2026-08-10T10:05:00Z")], false)],
            "2026-08-09T09:00:00Z",
            Trace::Untraced,
        ),
        (
            "statuses-capped: the merge commit's production deployment has more statuses",
            false,
            vec![production(1, MERGE, "2026-08-10T10:00:00Z")],
            vec![statuses(1, &[("SUCCESS", "2026-08-10T10:05:00Z")], true)],
            "2026-08-10T09:00:00Z",
            Trace::StatusesCapped,
        ),
        (
            "zero production deployments give untraced merges",
            false,
            vec![deployment(
                1,
                MERGE,
                "qa",
                Some(false),
                "2026-08-10T10:00:00Z",
            )],
            vec![],
            "2026-08-11T09:00:00Z",
            Trace::Untraced,
        ),
        (
            "zero deployments give untraced merges",
            false,
            vec![],
            vec![],
            "2026-08-11T09:00:00Z",
            Trace::Untraced,
        ),
    ];
    for (case, capped, deployments, statuses, merged_at, expected) in rows {
        let statuses = statuses.into_iter().collect();
        let history = History {
            capped,
            deployments: &deployments,
            statuses: &statuses,
        };
        assert_eq!(classify(MERGE, merged_at, &history), expected, "{case}");
    }
}
