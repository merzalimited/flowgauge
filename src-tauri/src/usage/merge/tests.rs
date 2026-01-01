use super::*;
use crate::test_support::TempDir;
use crate::usage::test_support::{
    read_usage, regenerate_into, row, store_text, turn_line, view_row, with_stop_reason, write,
    SESSION,
};
use serde_json::{json, Value};

#[test]
fn recorded_copy_beats_placeholder_copy() {
    let copy = |output_tokens: u64, output_recorded: bool| -> UsageRow {
        let mut row = serde_json::to_value(view_row("2026-05-01T09:00:00Z")).unwrap();
        row["outputTokens"] = json!(output_tokens);
        row["outputRecorded"] = json!(output_recorded);
        row["outputSource"] = json!("transcript");
        serde_json::from_value(row).unwrap()
    };
    // The placeholder's count is the larger, so only the flag can keep the recorded copy.
    for placeholder_first in [true, false] {
        let (recorded, placeholder) = (copy(5, true), copy(8, false));
        let copies = if placeholder_first {
            [placeholder, recorded]
        } else {
            [recorded, placeholder]
        };
        let mut rows = BTreeMap::new();
        for row in copies {
            keep_preferred(&mut rows, "req_1", row);
        }
        assert_eq!(
            rows["req_1"].counts.output_tokens, 5,
            "placeholder first: {placeholder_first}"
        );
    }
}

#[test]
fn store_duplicate_turn_across_transcripts_is_order_independent() {
    let tmp = TempDir::new("duplicate");
    let home = tmp.home();
    // The measured shapes of a session copied to a moved project folder: the original's
    // subagents carry their specific type, the copy's carry none or `general-purpose`. The
    // copy sorts after the original, so neither path order nor read order picks the answer.
    let subagents = format!("projects/-b-moved/{SESSION}/subagents");
    let original_subagents = format!("projects/-a-original/{SESSION}/subagents");
    let original = [
        (
            format!("{original_subagents}/agent-a1"),
            Some("reviewer"),
            "req_dup_1",
        ),
        (
            format!("{original_subagents}/agent-a2"),
            Some("builder"),
            "req_dup_2",
        ),
    ];
    let copy = [
        (format!("{subagents}/agent-b1"), None, "req_dup_1"),
        (
            format!("{subagents}/agent-b2"),
            Some("general-purpose"),
            "req_dup_2",
        ),
    ];
    let place = |root: &Path, transcripts: &[(String, Option<&str>, &str)]| {
        for (stem, agent_type, turn_id) in transcripts {
            let line = turn_line(
                turn_id,
                "/nowhere/x",
                "claude-opus-5",
                json!(40),
                "2026-05-01T09:00:00.000Z",
            );
            write(&root.join(format!("{stem}.jsonl")), &(line + "\n"));
            if let Some(agent_type) = agent_type {
                write(
                    &root.join(format!("{stem}.meta.json")),
                    &json!({ "agentType": agent_type }).to_string(),
                );
            }
        }
    };
    let history = |label: &str, first: &[_], second: &[_]| {
        let root = home.join(label);
        let data = tmp.0.join(label);
        place(&root, first);
        regenerate_into(&root, &home, &data, None);
        place(&root, second);
        regenerate_into(&root, &home, &data, None);
        store_text(&data)
    };
    let original_first = history("original-first", &original, &copy);
    let copy_first = history("copy-first", &copy, &original);
    let scratch_root = home.join("scratch");
    place(&scratch_root, &original);
    place(&scratch_root, &copy);
    let scratch = tmp.0.join("scratch");
    regenerate_into(&scratch_root, &home, &scratch, None);

    assert_eq!(original_first, store_text(&scratch));
    assert_eq!(copy_first, store_text(&scratch));
    let agent_types: Vec<Value> = store_text(&scratch)
        .lines()
        .skip(1)
        .map(|line| serde_json::from_str::<Value>(line).unwrap()["agentType"].clone())
        .collect();
    assert_eq!(agent_types, [json!("reviewer"), json!("builder")]);
}

// One copy of turn `req_dup` as the subagent transcript `stem` under `root`, typed by a meta
// file when `agent_type` is set, holding a recorded count or a placeholder without a stop_reason.
fn place_copy(
    root: &Path,
    (stem, agent_type, output_tokens, recorded): &(String, Option<&str>, u64, bool),
) -> PathBuf {
    let line = turn_line(
        "req_dup",
        "/nowhere/x",
        "claude-opus-5",
        json!(output_tokens),
        "2026-05-01T09:00:00.000Z",
    );
    let line = if *recorded {
        line
    } else {
        with_stop_reason(line, None)
    };
    let transcript = root.join(format!("{stem}.jsonl"));
    write(&transcript, &(line + "\n"));
    if let Some(agent_type) = agent_type {
        write(
            &root.join(format!("{stem}.meta.json")),
            &json!({ "agentType": agent_type }).to_string(),
        );
    }
    transcript
}

// The row kept for `req_dup` when the transcripts are read in the order given.
fn kept_copy(home: &Path, transcripts: &[&PathBuf]) -> Value {
    let transcripts: Vec<(Source, PathBuf)> = transcripts
        .iter()
        .map(|path| (Source::ClaudeCode, (*path).clone()))
        .collect();
    let usage = read_usage(&transcripts, home, &[]).expect("the transcripts read");
    serde_json::to_value(row(&usage, "req_dup")).unwrap()
}

fn counts_and_type(row: &Value) -> (Value, Value, Value) {
    (
        row["outputTokens"].clone(),
        row["outputRecorded"].clone(),
        row["agentType"].clone(),
    )
}

// The copy naming the subagent's type holds the streaming placeholder and the general-purpose
// copy the final count, so the kept row needs one copy's count and the other's type.
#[test]
fn duplicate_turn_keeps_recorded_count_and_specific_type() {
    let tmp = TempDir::new("duplicate-recorded");
    let home = tmp.home();
    let specific = place_copy(
        &home,
        &(
            format!("projects/-a-original/{SESSION}/subagents/agent-a1"),
            Some("reviewer"),
            8,
            false,
        ),
    );
    let general = place_copy(
        &home,
        &(
            format!("projects/-b-moved/{SESSION}/subagents/agent-b1"),
            Some("general-purpose"),
            40,
            true,
        ),
    );
    for order in [[&specific, &general], [&general, &specific]] {
        assert_eq!(
            counts_and_type(&kept_copy(&home, &order)),
            (json!(40), json!(true), json!("reviewer"))
        );
    }
}

#[test]
fn duplicate_turn_kept_row_is_read_order_independent() {
    let tmp = TempDir::new("duplicate-permutations");
    let home = tmp.home();
    let copies = [
        (
            format!("projects/-a-original/{SESSION}/subagents/agent-a1"),
            Some("builder"),
            8,
            false,
        ),
        (
            format!("projects/-b-moved/{SESSION}/subagents/agent-b1"),
            Some("general-purpose"),
            90,
            false,
        ),
        (
            format!("projects/-c-moved/{SESSION}/subagents/agent-c1"),
            None,
            50,
            true,
        ),
    ]
    .map(|copy| place_copy(&home, &copy));
    let kept: Vec<Value> = [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
    ]
    .iter()
    .map(|order| kept_copy(&home, &order.map(|index| &copies[index])))
    .collect();
    assert_eq!(
        counts_and_type(&kept[0]),
        (json!(50), json!(true), json!("builder"))
    );
    for row in &kept[1..] {
        assert_eq!(row, &kept[0]);
    }
}

// A run folds the copies its changed transcripts hold with those the unchanged ones sharing the
// turn hold, so the kept row must not depend on how the copies split between the two.
#[test]
fn store_duplicate_turn_split_across_runs_matches_scratch() {
    let tmp = TempDir::new("duplicate-split");
    let home = tmp.home();
    // Both recorded, the general-purpose copy outranks the untyped one for the count; the
    // placeholder copy supplies only the type.
    let untyped_and_specific = [
        (
            format!("projects/-a-original/{SESSION}/subagents/agent-a1"),
            None,
            50,
            true,
        ),
        (
            format!("projects/-b-moved/{SESSION}/subagents/agent-b1"),
            Some("reviewer"),
            90,
            false,
        ),
    ];
    let general = [(
        format!("projects/-c-moved/{SESSION}/subagents/agent-c1"),
        Some("general-purpose"),
        40,
        true,
    )];
    let history = |label: &str, first: &[_], second: &[_]| {
        let root = home.join(label);
        let data = tmp.0.join(label);
        for copy in first {
            place_copy(&root, copy);
        }
        regenerate_into(&root, &home, &data, None);
        for copy in second {
            place_copy(&root, copy);
        }
        regenerate_into(&root, &home, &data, None);
        store_text(&data)
    };
    let general_first = history("general-first", &general, &untyped_and_specific);
    let general_last = history("general-last", &untyped_and_specific, &general);
    let scratch_root = home.join("scratch");
    for copy in untyped_and_specific.iter().chain(&general) {
        place_copy(&scratch_root, copy);
    }
    let scratch = tmp.0.join("scratch");
    regenerate_into(&scratch_root, &home, &scratch, None);

    let scratch = store_text(&scratch);
    let kept: Value = serde_json::from_str(scratch.lines().nth(1).unwrap()).unwrap();
    assert_eq!(
        counts_and_type(&kept),
        (json!(40), json!(true), json!("reviewer"))
    );
    assert_eq!(general_first, scratch);
    assert_eq!(general_last, scratch);
}
