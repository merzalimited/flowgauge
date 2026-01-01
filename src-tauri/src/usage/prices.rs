use serde::de::IgnoredAny;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt;
use std::sync::LazyLock;

/// The local calendar date a Turn is priced on; the caller converts the time zone.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct CalendarDate {
    pub(crate) year: u16,
    pub(crate) month: u8,
    pub(crate) day: u8,
}

/// The `YYYY-MM-DD` form of the catalogue's `effectiveFrom`, which sorts as the date does.
impl fmt::Display for CalendarDate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }
}

/// A Turn's token counts; `None` is a count the ledger did not report, and `output: None` is output not recorded.
pub(crate) struct TurnTokens {
    pub(crate) input: u64,
    pub(crate) output: Option<u64>,
    pub(crate) cache_read: Option<u64>,
    pub(crate) cache_write_5m: Option<u64>,
    pub(crate) cache_write_1h: Option<u64>,
    pub(crate) cache_write_unclassified: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum UnpricedReason {
    UnknownModel,
    BeforeFirstEpoch,
    BeforeFirstMapping,
    CacheWriteTtlUnknown,
    UnknownRuntime,
    LongContextUnknown,
}

pub(crate) enum TurnPrice {
    Priced(PricedTurn),
    Unpriced(UnpricedReason),
}

pub(crate) struct ClassCosts {
    pub(crate) input: f64,
    pub(crate) cache_read: f64,
    pub(crate) cache_write: f64,
    pub(crate) output: f64,
}

/// Each class's exact amount in billionths of a dollar; the Turn's exact amount is their sum.
#[derive(Clone, Copy)]
pub(crate) struct ClassNanodollars {
    pub(crate) input: u128,
    pub(crate) cache_read: u128,
    pub(crate) cache_write: u128,
    pub(crate) output: u128,
}

impl ClassNanodollars {
    pub(crate) fn total(&self) -> u128 {
        self.input + self.cache_read + self.cache_write + self.output
    }

    /// `None` when any class has a rate outside the exact scale.
    fn of(
        input: &[(Option<u64>, f64, f64)],
        cache_read: &[(Option<u64>, f64, f64)],
        cache_write: &[(Option<u64>, f64, f64)],
        output: &[(Option<u64>, f64, f64)],
    ) -> Option<Self> {
        Some(Self {
            input: exact_cost(input)?,
            cache_read: exact_cost(cache_read)?,
            cache_write: exact_cost(cache_write)?,
            output: exact_cost(output)?,
        })
    }
}

pub(crate) struct PricedTurn {
    pub(crate) cost: f64,
    pub(crate) by_class: ClassCosts,
    /// `None` when a rate has no exact amount; the summaries then add `cost` and `by_class` as they are.
    pub(crate) exact: Option<ClassNanodollars>,
    /// Set for Codex only, as the JavaScript engine sets it.
    pub(crate) long_context: Option<bool>,
    pub(crate) unreported_cache: bool,
    pub(crate) output_unrecorded: bool,
    pub(crate) charges_unlogged: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Catalogue {
    prices: Prices,
    codex_aliases: HashMap<String, Vec<CodexAlias>>,
    antigravity_models: HashMap<String, String>,
    openai_long_context: OpenAiLongContext,
    claude_long_context: ClaudeLongContext,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Prices {
    #[serde(rename = "claude-code")]
    claude_code: HashMap<String, Vec<ClaudeEpoch>>,
    codex: HashMap<String, Vec<Epoch>>,
    antigravity: HashMap<String, Vec<Epoch>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ClaudeEpoch {
    effective_from: String,
    input: f64,
    cache_write_5m: f64,
    cache_write_1h: f64,
    cache_read: f64,
    output: f64,
    #[serde(default)]
    long_context: bool,
    long_context_above: Option<u64>,
    long_context_input_factor: Option<f64>,
    long_context_output_factor: Option<f64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Epoch {
    effective_from: String,
    input: f64,
    cache_read: f64,
    output: f64,
    #[serde(default)]
    long_context: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CodexAlias {
    effective_from: String,
    model: String,
    #[serde(rename = "source")]
    _source: IgnoredAny,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct OpenAiLongContext {
    above: u64,
    input_rates: f64,
    output: f64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ClaudeLongContext {
    above: u64,
    input_factor: f64,
    output_factor: f64,
}

trait Dated {
    fn effective_from(&self) -> &str;
}

impl Dated for ClaudeEpoch {
    fn effective_from(&self) -> &str {
        &self.effective_from
    }
}

impl Dated for Epoch {
    fn effective_from(&self) -> &str {
        &self.effective_from
    }
}

impl Dated for CodexAlias {
    fn effective_from(&self) -> &str {
        &self.effective_from
    }
}

const CATALOGUE_MARKER: &str = "const USAGE_PRICE_CATALOGUE = ";

static CATALOGUE: LazyLock<Catalogue> = LazyLock::new(load_catalogue);

/// Reads the one strict-JSON literal in `01d-usage-prices.js` that the webview's engine reads too.
fn load_catalogue() -> Catalogue {
    let source = include_str!("../../../src/script/01d-usage-prices.js");
    let mut markers = source.match_indices(CATALOGUE_MARKER);
    let (start, _) = markers
        .next()
        .expect("01d-usage-prices.js holds no USAGE_PRICE_CATALOGUE literal");
    assert!(
        markers.next().is_none(),
        "01d-usage-prices.js holds more than one USAGE_PRICE_CATALOGUE literal"
    );
    serde_json::Deserializer::from_str(&source[start + CATALOGUE_MARKER.len()..])
        .into_iter()
        .next()
        .expect("01d-usage-prices.js holds nothing after the USAGE_PRICE_CATALOGUE marker")
        .expect("01d-usage-prices.js holds a USAGE_PRICE_CATALOGUE literal that is not strict JSON")
}

/// The last row in force on `day`, or `None` before the first.
fn row_on<'a, T: Dated>(rows: &'a [T], day: &str) -> Option<&'a T> {
    rows.iter().rfind(|row| row.effective_from() <= day)
}

/// The id with one trailing `-` and eight digits removed, as a vendor's dated model id names its alias.
fn without_date_suffix(model: &str) -> &str {
    model
        .len()
        .checked_sub(9)
        .and_then(|cut| model.split_at_checked(cut))
        .filter(|(_, suffix)| {
            suffix
                .strip_prefix('-')
                .is_some_and(|digits| digits.bytes().all(|byte| byte.is_ascii_digit()))
        })
        .map_or(model, |(head, _)| head)
}

fn epoch_for<'a, T: Dated>(
    table: &'a HashMap<String, Vec<T>>,
    model: &str,
    day: &str,
) -> Result<&'a T, UnpricedReason> {
    let rows = table
        .get(model)
        .or_else(|| table.get(without_date_suffix(model)))
        .ok_or(UnpricedReason::UnknownModel)?;
    row_on(rows, day).ok_or(UnpricedReason::BeforeFirstEpoch)
}

/// Thousandths of dollars per million tokens are billionths of dollars per token. A billed rate outside that scale
/// has no exact amount.
fn exact_cost(classes: &[(Option<u64>, f64, f64)]) -> Option<u128> {
    const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
    let mut total = 0u128;
    for &(count, base_rate, factor) in classes {
        let Some(count) = count.filter(|&count| count != 0) else {
            continue;
        };
        let base = (base_rate * 1000.0).round();
        let doubled_factor = factor * 2.0;
        if base.abs() > MAX_SAFE
            || base / 1000.0 != base_rate
            || doubled_factor.fract() != 0.0
            || doubled_factor.abs() > MAX_SAFE
        {
            return None;
        }
        let doubled_rate = base as u128 * doubled_factor as u128;
        if !doubled_rate.is_multiple_of(2) {
            return None;
        }
        total += u128::from(count) * (doubled_rate / 2);
    }
    Some(total)
}

fn priced(
    by_class: ClassCosts,
    exact: Option<ClassNanodollars>,
    unreported_cache: bool,
    output_unrecorded: bool,
) -> PricedTurn {
    PricedTurn {
        cost: by_class.input + by_class.cache_read + by_class.cache_write + by_class.output,
        by_class,
        exact,
        long_context: None,
        unreported_cache,
        output_unrecorded,
        charges_unlogged: false,
    }
}

fn price_claude(
    catalogue: &Catalogue,
    model: &str,
    day: &str,
    tokens: &TurnTokens,
) -> Result<PricedTurn, UnpricedReason> {
    let epoch = epoch_for(&catalogue.prices.claude_code, model, day)?;
    if tokens.cache_write_unclassified.is_some()
        && tokens.cache_write_5m.is_none()
        && tokens.cache_write_1h.is_none()
    {
        return Err(UnpricedReason::CacheWriteTtlUnknown);
    }
    // A positive unclassified write is additional to the TTL fields, not a duplicate total.
    if epoch.long_context && tokens.cache_write_unclassified.unwrap_or(0) > 0 {
        return Err(UnpricedReason::CacheWriteTtlUnknown);
    }
    let unreported_cache = tokens.cache_read.is_none()
        || tokens.cache_write_5m.is_none()
        || tokens.cache_write_1h.is_none();
    let known_prompt = u128::from(tokens.input)
        + u128::from(tokens.cache_read.unwrap_or(0))
        + u128::from(tokens.cache_write_5m.unwrap_or(0))
        + u128::from(tokens.cache_write_1h.unwrap_or(0));
    let defaults = &catalogue.claude_long_context;
    let above = u128::from(epoch.long_context_above.unwrap_or(defaults.above));
    if epoch.long_context && unreported_cache && known_prompt <= above {
        return Err(UnpricedReason::LongContextUnknown);
    }
    let long_context = epoch.long_context && known_prompt > above;
    let input_factor = if long_context {
        epoch
            .long_context_input_factor
            .unwrap_or(defaults.input_factor)
    } else {
        1.0
    };
    let output_factor = if long_context {
        epoch
            .long_context_output_factor
            .unwrap_or(defaults.output_factor)
    } else {
        1.0
    };
    let input = tokens.input as f64;
    let cache_read = tokens.cache_read.unwrap_or(0) as f64;
    let write_5m = tokens.cache_write_5m.unwrap_or(0) as f64;
    let write_1h = tokens.cache_write_1h.unwrap_or(0) as f64;
    let output = tokens.output.unwrap_or(0) as f64;
    let by_class = ClassCosts {
        input: input * epoch.input * input_factor / 1e6,
        cache_read: cache_read * epoch.cache_read * input_factor / 1e6,
        cache_write: (write_5m * epoch.cache_write_5m + write_1h * epoch.cache_write_1h)
            * input_factor
            / 1e6,
        output: output * epoch.output * output_factor / 1e6,
    };
    let exact = ClassNanodollars::of(
        &[(Some(tokens.input), epoch.input, input_factor)],
        &[(tokens.cache_read, epoch.cache_read, input_factor)],
        &[
            (tokens.cache_write_5m, epoch.cache_write_5m, input_factor),
            (tokens.cache_write_1h, epoch.cache_write_1h, input_factor),
        ],
        &[(
            Some(tokens.output.unwrap_or(0)),
            epoch.output,
            output_factor,
        )],
    );
    Ok(priced(
        by_class,
        exact,
        unreported_cache,
        tokens.output.is_none(),
    ))
}

/// A Codex alias prices as the model OpenAI said served it on the date; Codex charges no cache writes.
fn price_codex(
    catalogue: &Catalogue,
    model: &str,
    day: &str,
    tokens: &TurnTokens,
) -> Result<PricedTurn, UnpricedReason> {
    let served = match catalogue.codex_aliases.get(model) {
        Some(mappings) => {
            &row_on(mappings, day)
                .ok_or(UnpricedReason::BeforeFirstMapping)?
                .model
        }
        None => model,
    };
    let epoch = epoch_for(&catalogue.prices.codex, served, day)?;
    let rule = &catalogue.openai_long_context;
    if epoch.long_context && tokens.cache_read.is_none() && tokens.input <= rule.above {
        return Err(UnpricedReason::LongContextUnknown);
    }
    let prompt = u128::from(tokens.input) + u128::from(tokens.cache_read.unwrap_or(0));
    let long_context = epoch.long_context && prompt > u128::from(rule.above);
    let input_factor = if long_context { rule.input_rates } else { 1.0 };
    let output_factor = if long_context { rule.output } else { 1.0 };
    let by_class = ClassCosts {
        input: tokens.input as f64 * epoch.input * input_factor / 1e6,
        cache_read: tokens.cache_read.unwrap_or(0) as f64 * epoch.cache_read * input_factor / 1e6,
        cache_write: 0.0,
        output: tokens.output.unwrap_or(0) as f64 * epoch.output * output_factor / 1e6,
    };
    let exact = ClassNanodollars::of(
        &[(Some(tokens.input), epoch.input, input_factor)],
        &[(tokens.cache_read, epoch.cache_read, input_factor)],
        &[],
        &[(
            Some(tokens.output.unwrap_or(0)),
            epoch.output,
            output_factor,
        )],
    );
    Ok(PricedTurn {
        long_context: Some(long_context),
        ..priced(
            by_class,
            exact,
            tokens.cache_read.is_none(),
            tokens.output.is_none(),
        )
    })
}

/// An Antigravity id prices as the base model it maps to: a Claude base at Anthropic's rates, a Gemini base at
/// Google's. Antigravity does not log everything a model charges for, so a priced Turn is a lower bound.
fn price_antigravity(
    catalogue: &Catalogue,
    model: &str,
    day: &str,
    tokens: &TurnTokens,
) -> Result<PricedTurn, UnpricedReason> {
    let base = catalogue
        .antigravity_models
        .get(model)
        .ok_or(UnpricedReason::UnknownModel)?;
    if base.starts_with("claude-") {
        return Ok(PricedTurn {
            charges_unlogged: true,
            ..price_claude(catalogue, base, day, tokens)?
        });
    }
    let epoch = epoch_for(&catalogue.prices.antigravity, base, day)?;
    let by_class = ClassCosts {
        input: tokens.input as f64 * epoch.input / 1e6,
        cache_read: tokens.cache_read.unwrap_or(0) as f64 * epoch.cache_read / 1e6,
        cache_write: 0.0,
        output: tokens.output.unwrap_or(0) as f64 * epoch.output / 1e6,
    };
    let exact = ClassNanodollars::of(
        &[(Some(tokens.input), epoch.input, 1.0)],
        &[(tokens.cache_read, epoch.cache_read, 1.0)],
        &[],
        &[(Some(tokens.output.unwrap_or(0)), epoch.output, 1.0)],
    );
    Ok(PricedTurn {
        charges_unlogged: true,
        ..priced(
            by_class,
            exact,
            tokens.cache_read.is_none(),
            tokens.output.is_none(),
        )
    })
}

/// Prices one Turn from its token counts and local calendar date.
pub(crate) fn price_turn(
    runtime: &str,
    model: &str,
    local_date: CalendarDate,
    tokens: &TurnTokens,
) -> TurnPrice {
    let catalogue = &*CATALOGUE;
    let day = local_date.to_string();
    let result = match runtime {
        "antigravity" => price_antigravity(catalogue, model, &day, tokens),
        "codex" => price_codex(catalogue, model, &day, tokens),
        "claude-code" => price_claude(catalogue, model, &day, tokens),
        _ => Err(UnpricedReason::UnknownRuntime),
    };
    match result {
        Ok(priced) => TurnPrice::Priced(priced),
        Err(reason) => TurnPrice::Unpriced(reason),
    }
}

#[cfg(test)]
mod tests;
