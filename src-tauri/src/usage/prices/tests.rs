use super::{price_turn, CalendarDate, TurnPrice, TurnTokens};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
struct Snapshot {
    turns: Vec<Turn>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Turn {
    runtime: String,
    model: String,
    local_date: String,
    input_tokens: u64,
    output_tokens: Option<u64>,
    cache_read_tokens: Option<u64>,
    cache_write5m_tokens: Option<u64>,
    cache_write1h_tokens: Option<u64>,
    cache_write_tokens: Option<u64>,
    js: Value,
}

fn parse_date(text: &str) -> CalendarDate {
    let mut parts = text.split('-');
    let mut next = || parts.next().expect("localDate has three parts");
    CalendarDate {
        year: next().parse().expect("year"),
        month: next().parse().expect("month"),
        day: next().parse().expect("day"),
    }
}

fn close(rust: f64, js: f64) -> bool {
    (rust - js).abs() <= 1e-12 * js.abs().max(1.0)
}

fn flag(js: &Value, key: &str) -> bool {
    js[key].as_bool().expect("js flag is a boolean")
}

fn compare_priced(rust: &super::PricedTurn, js: &Value, mismatch: &mut impl FnMut(&str, String)) {
    let js_cost = js["cost"].as_f64().expect("js cost");
    if !close(rust.cost, js_cost) {
        mismatch("cost", format!("rust {} js {js_cost}", rust.cost));
    }
    let classes = [
        ("input", rust.by_class.input),
        ("cacheRead", rust.by_class.cache_read),
        ("cacheWrite", rust.by_class.cache_write),
        ("output", rust.by_class.output),
    ];
    for (name, value) in classes {
        let js_value = js["byClass"][name].as_f64().expect("js byClass");
        if !close(value, js_value) {
            mismatch(
                &format!("byClass.{name}"),
                format!("rust {value} js {js_value}"),
            );
        }
    }
    let js_exact: Option<u128> = js["exactCost"]
        .as_str()
        .map(|text| text.parse().expect("exactCost is decimal text"));
    let rust_exact = rust.exact.map(|exact| exact.total());
    if rust_exact != js_exact {
        mismatch("exactCost", format!("rust {rust_exact:?} js {js_exact:?}"));
    }
    let js_long_context = js
        .get("longContext")
        .map(|v| v.as_bool().expect("longContext"));
    if rust.long_context != js_long_context {
        mismatch(
            "longContext",
            format!("rust {:?} js {js_long_context:?}", rust.long_context),
        );
    }
    let flags = [
        ("unreportedCache", rust.unreported_cache),
        ("outputUnrecorded", rust.output_unrecorded),
        ("chargesUnlogged", rust.charges_unlogged),
    ];
    for (name, value) in flags {
        if value != flag(js, name) {
            mismatch(name, format!("rust {value} js {}", flag(js, name)));
        }
    }
}

#[test]
fn every_turn_in_the_price_conformance_snapshot_prices_as_the_javascript_engine_did() {
    let snapshot: Snapshot = serde_json::from_str(include_str!(
        "../../../../fixtures/usage_price_conformance.json"
    ))
    .expect("the price conformance snapshot parses");
    let mut mismatches = Vec::new();
    for (index, turn) in snapshot.turns.iter().enumerate() {
        let tokens = TurnTokens {
            input: turn.input_tokens,
            output: turn.output_tokens,
            cache_read: turn.cache_read_tokens,
            cache_write_5m: turn.cache_write5m_tokens,
            cache_write_1h: turn.cache_write1h_tokens,
            cache_write_unclassified: turn.cache_write_tokens,
        };
        let price = price_turn(
            &turn.runtime,
            &turn.model,
            parse_date(&turn.local_date),
            &tokens,
        );
        let mut mismatch = |field: &str, detail: String| {
            mismatches.push(format!(
                "turn {index} {} {} {field}: {detail}",
                turn.model, turn.local_date
            ));
        };
        match (&price, turn.js.get("unpriced")) {
            (TurnPrice::Unpriced(reason), Some(js_reason)) => {
                let rust_reason =
                    serde_json::to_value(reason).expect("the unpriced reason serializes");
                if &rust_reason != js_reason {
                    mismatch("unpriced", format!("rust {rust_reason} js {js_reason}"));
                }
            }
            (TurnPrice::Unpriced(_), None) => mismatch("priced", "rust unpriced, js priced".into()),
            (TurnPrice::Priced(_), Some(js_reason)) => {
                mismatch("priced", format!("rust priced, js unpriced {js_reason}"));
            }
            (TurnPrice::Priced(rust), None) => compare_priced(rust, &turn.js, &mut mismatch),
        }
    }
    assert!(
        mismatches.is_empty(),
        "{} of {} Turns differ from the JavaScript engine:\n{}",
        mismatches.len(),
        snapshot.turns.len(),
        mismatches.join("\n")
    );
}
