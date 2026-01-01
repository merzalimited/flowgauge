use super::*;

#[test]
fn boards_step_orders_done_before_the_cap_and_backstop() {
    // A clean end AT the cap is Done, NOT Truncated — startat_done wins even when
    // values_len has also reached BOARD_CAP. Reverting the ordering (checking the cap
    // first) flips this to Truncated and fails the assert.
    assert!(matches!(boards_step(true, BOARD_CAP, 1), BoardsStep::Done));
    // Over the count cap, not done → Truncated.
    assert!(matches!(
        boards_step(false, BOARD_CAP, 1),
        BoardsStep::Truncated
    ));
    assert!(matches!(
        boards_step(false, BOARD_CAP + 1, 1),
        BoardsStep::Truncated
    ));
    // Page-count backstop reached, not done, under the cap → Truncated.
    assert!(matches!(
        boards_step(false, 10, MAX_SEARCH_PAGES),
        BoardsStep::Truncated
    ));
    // Normal mid-fetch: not done, under the cap, under the backstop → Continue.
    assert!(matches!(boards_step(false, 10, 1), BoardsStep::Continue));
}

#[test]
fn projects_step_orders_done_before_the_cap_and_backstop() {
    // Exact mirror of boards_step_orders_done_before_the_cap_and_backstop — the ordering
    // (startat_done checked BEFORE the cap) locked down for projects_step/PROJECT_CAP too.
    assert!(matches!(
        projects_step(true, PROJECT_CAP, 1),
        BoardsStep::Done
    ));
    assert!(matches!(
        projects_step(false, PROJECT_CAP, 1),
        BoardsStep::Truncated
    ));
    assert!(matches!(
        projects_step(false, PROJECT_CAP + 1, 1),
        BoardsStep::Truncated
    ));
    assert!(matches!(
        projects_step(false, 10, MAX_SEARCH_PAGES),
        BoardsStep::Truncated
    ));
    assert!(matches!(projects_step(false, 10, 1), BoardsStep::Continue));
}
