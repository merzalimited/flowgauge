// ── USAGE PRICES — list prices for the Usage view's equivalent cost ─────────────────────
// One table per runtime, keyed by model id. USD per million tokens. One row per price epoch;
// effectiveFrom is a local calendar date (YYYY-MM-DD).
// UPDATE RULE: re-read the official pricing page; append a row dated the day a new rate took effect and
// bump retrievedOn; add the id of a model when it ships; never edit or delete an old row. A new
// USAGE_CODEX_ALIASES mapping row carries the URL of the official OpenAI statement it rests on. A new
// USAGE_ANTIGRAVITY_MODELS id maps to a base model with a row, or to a Claude id USAGE_PRICES['claude-code'] prices.
// The catalogue is strict JSON (double-quoted keys, no comments or trailing commas) because the desktop crate
// reads this literal; notes go in the comment above it, under the heading of the table they describe.
/**
 * @typedef {{effectiveFrom: string, input: number, cacheRead: number, output: number,
 *   longContext?: boolean, longContextAbove?: number, longContextInputFactor?: number,
 *   longContextOutputFactor?: number}} UsagePriceEpoch
 * @typedef {UsagePriceEpoch & {cacheWrite5m: number, cacheWrite1h: number}} UsageClaudePriceEpoch
 * @typedef {{'claude-code': Record<string, UsageClaudePriceEpoch[]>, codex: Record<string, UsagePriceEpoch[]>,
 *   antigravity: Record<string, UsagePriceEpoch[]>}} UsagePrices
 * @typedef {{effectiveFrom: string, model: string, source: string}} UsageCodexAlias
 * @typedef {{above: number, inputRates: number, output: number}} UsageOpenAiLongContext
 * @typedef {{above: number, inputFactor: number, outputFactor: number}} UsageClaudeLongContext
 * @typedef {{prices: UsagePrices, codexAliases: Record<string, UsageCodexAlias[]>,
 *   antigravityModels: Record<string, string>, openaiLongContext: UsageOpenAiLongContext,
 *   claudeLongContext: UsageClaudeLongContext}} UsagePriceCatalogue
 */
const USAGE_PRICE_SOURCES = {
  'claude-code': { vendor: 'Anthropic', url: 'https://platform.claude.com/docs/en/about-claude/pricing', retrievedOn: '2026-12-25' },
  codex: {
    vendor: 'OpenAI',
    url: 'https://developers.openai.com/api/docs/pricing',
    rateCard: { url: 'https://help.openai.com/en/articles/11481834-chatgpt-rate-card-business-enterpriseedu-credit-based-pricing', retrievedOn: '2026-10-04' },
    retrievedOn: '2026-12-25',
    modelPages: {
      'gpt-6.1-sol': { url: 'https://developers.openai.com/api/docs/models/gpt-6.1-sol', retrievedOn: '2026-09-29' },
      'gpt-5': { url: 'https://developers.openai.com/api/docs/models/gpt-5', retrievedOn: '2026-10-04' },
      'gpt-5.1': { url: 'https://developers.openai.com/api/docs/models/gpt-5.1', retrievedOn: '2026-10-04' },
      'gpt-5-mini': { url: 'https://developers.openai.com/api/docs/models/gpt-5-mini', retrievedOn: '2026-10-04' },
      'gpt-5-codex': { url: 'https://developers.openai.com/api/docs/models/gpt-5-codex', retrievedOn: '2026-10-17' },
      'gpt-5.1-codex': { url: 'https://developers.openai.com/api/docs/models/gpt-5.1-codex', retrievedOn: '2026-10-17' },
      'gpt-5.1-codex-mini': { url: 'https://developers.openai.com/api/docs/models/gpt-5.1-codex-mini', retrievedOn: '2026-10-17' },
      'gpt-5.1-codex-max': { url: 'https://developers.openai.com/api/docs/models/gpt-5.1-codex-max', retrievedOn: '2026-10-17' },
    },
  },
  antigravity: {
    vendor: 'Google',
    url: 'https://aistudio.google.com/docs/pricing',
    changelog: { url: 'https://aistudio.google.com/docs/changelog', retrievedOn: '2026-12-11' },
    models: { url: 'https://antigravity.google/docs/models', retrievedOn: '2026-12-11' },
    retrievedOn: '2026-12-11',
  },
};
// USAGE_PRICES['claude-code']:
// Prices from https://platform.claude.com/docs/en/about-claude/pricing, retrieved 2026-12-25.
// Release epochs carry standard rates; sourced historical long-context cutovers add dated rows.
// longContext marks a prompt tier, counting input and every charged cache class.
// Haiku 5.5 overrides the historical 200K threshold and factors with its 100K, fivefold tier.
// Release dates: https://platform.claude.com/docs/en/release-notes/overview and
// https://www.anthropic.com/claude/mythos; https://www.anthropic.com/news/claude-4 and
// /news/claude-opus-4-{1,5,6,7}, /news/claude-sonnet-4-5, retrieved 2026-10-04.
// Historical sources retrieved 2026-10-04:
// https://www.anthropic.com/news/claude-opus-4-6: premium from February 5, 2026.
// https://claude.com/blog/1m-context: Sonnet 4 premium from August 12, 2025.
// https://platform.claude.com/docs/en/release-notes/overview: Opus premium ends March 13,
// Sonnet 4/4.5 beta retires April 30, 2026; retirement does not price oversized requests.
// Historical official pricing search-index content (the current page redirects):
// https://docs.anthropic.com/en/docs/about-claude/pricing?4810b549_page=3&73cdfb14_page=2&939688b5_page=1&e768fcd2_page=2
// Sonnet 4.5 inference: https://www.anthropic.com/news/claude-sonnet-4-5 promises Sonnet 4's
// pricing and drop-in replacement; combined with Sonnet 4's premium and the continuing beta,
// captured >200K prompts use $6/$22.50. No historical 4.5 premium table was directly read.
// Its release epoch prices captured records, not a claim that beta access existed at launch.
// Haiku 3.5's API release is 2024-11-04, not its snapshot date or October announcement.
// Haiku 3.5 (claude-haiku-3-5, claude-3-5-haiku) is delisted from the pricing page: retired February 19,
// 2026 (https://platform.claude.com/docs/en/about-claude/model-deprecations), retrieved 2026-12-01.
// Its rows stay, pricing Turns recorded before retirement. The report reverses family and version; the
// vendor id claude-3-5-haiku also covers claude-3-5-haiku-20241022.
// Sonnet 5.5's cache-read cut: https://www.anthropic.com/claude-haiku-5-5, effective 2026-10-07.
// Fable 5.2's release: https://platform.claude.com/docs/en/release-notes/overview, November 9, 2026, retrieved 2026-11-18.
// Mythos 5.2's release: the same entry, November 9, 2026, retrieved 2026-12-01.
// Opus 5.6's and Sonnet 5.6's release: the same page, December 21, 2026, retrieved 2026-12-25.
// USAGE_PRICES.codex:
// Prices from https://developers.openai.com/api/docs/pricing, the API changelog
// (https://developers.openai.com/api/docs/changelog), retrieved 2026-12-25; model-page retrieval
// dates are recorded in USAGE_PRICE_SOURCES.codex.modelPages.
// cacheRead is the cached-input rate; Codex does not charge for cache writes (the rate card in
// USAGE_PRICE_SOURCES.codex.rateCard), so no row carries a write rate. effectiveFrom is the changelog's
// launch or price-change date. gpt-5.2-codex, gpt-5-codex, gpt-5.1-codex, gpt-5.1-codex-mini and
// gpt-5.1-codex-max are priced from their model pages, which the pricing page omits.
// gpt-6.1-sol's rates were read from its model page (USAGE_PRICE_SOURCES.codex.modelPages); the pricing
// page lists it too. The GPT-5.6 launch rows' cacheRead is the prompt-caching guide's 0.1x-of-input rule,
// since the launch post (https://openai.com/index/gpt-5-6/) quotes input and output only. longContext marks
// a model whose page prices a prompt over 272K tokens higher. gpt-reserve has no published price and stays
// unpriced. The GPT-5.6 Sol promotion (4 / 0.40 / 20) ended 2026-11-30; the pricing page, retrieved
// 2026-12-01, shows the launch rate again.
// USAGE_PRICES.antigravity:
// Prices from https://aistudio.google.com/docs/pricing (paid tier, Standard), retrieved 2026-12-11;
// effectiveFrom is the date of the Gemini API changelog entry (https://aistudio.google.com/docs/changelog)
// that made the model generally available. Implicit caching only: cacheRead is the caching rate, and no
// row carries a write rate. Gemini 3.8 Flash's page lists its 0.75 / 0.075 / 3.75 rates through
// December 31, 2026 and 1.50 / 0.15 / 7.50 from January 1, 2027, so it has two rows. Its cache storage is
// billed per hour and never logged.
// USAGE_ANTIGRAVITY_MODELS:
// The base model each Antigravity id prices as. https://antigravity.google/docs/models: adjustable Gemini models
// offer Low, Medium and High thinking levels, and Gemini 4 Neon and Gemini 4 Hydrogen add xhigh; a level is one
// model's price. claude-opus-5-5-high is Anthropic's model, priced from USAGE_PRICES['claude-code']. Any other id,
// gemini-4-hydrogen-tiered-* included (no page names it), stays unpriced.
// USAGE_OPENAI_LONG_CONTEXT:
// OpenAI's long-context rate, from each longContext model's page: a prompt (input plus cache read) of more
// than `above` tokens bills input and cache read at `inputRates` times the row's rates and output at `output`.
// USAGE_CLAUDE_LONG_CONTEXT:
// Claude's default long-context rule: above 200K, every input/cache rate doubles and output is 1.5x, stacking
// with cache TTL rates. A row's longContextAbove, longContextInputFactor and longContextOutputFactor override it.
// USAGE_CODEX_ALIASES:
// The model OpenAI said served a Codex alias, one row per mapping from its local calendar date. The
// cutover is a local date, so a 30 July Turn from before the announcement prices as Luna too. Each row's
// source is the URL of the official OpenAI statement it rests on.
/** @type {UsagePriceCatalogue} */
const USAGE_PRICE_CATALOGUE = {
  "prices": {
    "claude-code": {
      "claude-mythos-5-2": [{ "effectiveFrom": "2026-11-09", "input": 8, "cacheWrite5m": 10, "cacheWrite1h": 16, "cacheRead": 0.2, "output": 40 }],
      "claude-mythos-5-1": [{ "effectiveFrom": "2026-09-01", "input": 10, "cacheWrite5m": 12.5, "cacheWrite1h": 20, "cacheRead": 0.25, "output": 50 }],
      "claude-mythos-5": [{ "effectiveFrom": "2026-06-09", "input": 10, "cacheWrite5m": 12.5, "cacheWrite1h": 20, "cacheRead": 1, "output": 50 }],
      "claude-opus-4-7": [{ "effectiveFrom": "2026-04-16", "input": 5, "cacheWrite5m": 6.25, "cacheWrite1h": 10, "cacheRead": 0.5, "output": 25 }],
      "claude-opus-4-6": [
        { "effectiveFrom": "2026-02-05", "input": 5, "cacheWrite5m": 6.25, "cacheWrite1h": 10, "cacheRead": 0.5, "output": 25, "longContext": true },
        { "effectiveFrom": "2026-03-13", "input": 5, "cacheWrite5m": 6.25, "cacheWrite1h": 10, "cacheRead": 0.5, "output": 25, "longContext": false }
      ],
      "claude-opus-4-5": [{ "effectiveFrom": "2025-11-24", "input": 5, "cacheWrite5m": 6.25, "cacheWrite1h": 10, "cacheRead": 0.5, "output": 25 }],
      "claude-opus-4-1": [{ "effectiveFrom": "2025-08-05", "input": 15, "cacheWrite5m": 18.75, "cacheWrite1h": 30, "cacheRead": 1.5, "output": 75 }],
      "claude-opus-4": [{ "effectiveFrom": "2025-05-22", "input": 15, "cacheWrite5m": 18.75, "cacheWrite1h": 30, "cacheRead": 1.5, "output": 75 }],
      "claude-sonnet-4-5": [
        { "effectiveFrom": "2025-09-29", "input": 3, "cacheWrite5m": 3.75, "cacheWrite1h": 6, "cacheRead": 0.3, "output": 15, "longContext": true },
        { "effectiveFrom": "2026-04-30", "input": 3, "cacheWrite5m": 3.75, "cacheWrite1h": 6, "cacheRead": 0.3, "output": 15, "longContext": false }
      ],
      "claude-sonnet-4": [
        { "effectiveFrom": "2025-05-22", "input": 3, "cacheWrite5m": 3.75, "cacheWrite1h": 6, "cacheRead": 0.3, "output": 15, "longContext": false },
        { "effectiveFrom": "2025-08-12", "input": 3, "cacheWrite5m": 3.75, "cacheWrite1h": 6, "cacheRead": 0.3, "output": 15, "longContext": true },
        { "effectiveFrom": "2026-04-30", "input": 3, "cacheWrite5m": 3.75, "cacheWrite1h": 6, "cacheRead": 0.3, "output": 15, "longContext": false }
      ],
      "claude-haiku-3-5": [{ "effectiveFrom": "2024-11-04", "input": 0.8, "cacheWrite5m": 1, "cacheWrite1h": 1.6, "cacheRead": 0.08, "output": 4 }],
      "claude-3-5-haiku": [{ "effectiveFrom": "2024-11-04", "input": 0.8, "cacheWrite5m": 1, "cacheWrite1h": 1.6, "cacheRead": 0.08, "output": 4 }],
      "claude-haiku-4-5": [{ "effectiveFrom": "2025-10-15", "input": 1, "cacheWrite5m": 1.25, "cacheWrite1h": 2, "cacheRead": 0.1, "output": 5 }],
      "claude-haiku-5-5": [{ "effectiveFrom": "2026-10-07", "input": 0.1, "cacheWrite5m": 0.125, "cacheWrite1h": 0.2, "cacheRead": 0.01, "output": 0.5, "longContext": true, "longContextAbove": 100000, "longContextInputFactor": 5, "longContextOutputFactor": 5 }],
      "claude-sonnet-4-6": [{ "effectiveFrom": "2026-02-17", "input": 3, "cacheWrite5m": 3.75, "cacheWrite1h": 6, "cacheRead": 0.3, "output": 15 }],
      "claude-opus-4-8": [{ "effectiveFrom": "2026-05-28", "input": 5, "cacheWrite5m": 6.25, "cacheWrite1h": 10, "cacheRead": 0.5, "output": 25 }],
      "claude-fable-5": [{ "effectiveFrom": "2026-06-09", "input": 10, "cacheWrite5m": 12.5, "cacheWrite1h": 20, "cacheRead": 1, "output": 50 }],
      "claude-sonnet-5": [{ "effectiveFrom": "2026-06-30", "input": 2, "cacheWrite5m": 2.5, "cacheWrite1h": 4, "cacheRead": 0.2, "output": 10 }],
      "claude-opus-5": [{ "effectiveFrom": "2026-07-24", "input": 5, "cacheWrite5m": 6.25, "cacheWrite1h": 10, "cacheRead": 0.5, "output": 25 }],
      "claude-fable-5-1": [{ "effectiveFrom": "2026-09-01", "input": 10, "cacheWrite5m": 12.5, "cacheWrite1h": 20, "cacheRead": 0.25, "output": 50 }],
      "claude-fable-5-2": [{ "effectiveFrom": "2026-11-09", "input": 8, "cacheWrite5m": 10, "cacheWrite1h": 16, "cacheRead": 0.2, "output": 40 }],
      "claude-opus-5-5": [{ "effectiveFrom": "2026-09-22", "input": 4, "cacheWrite5m": 5, "cacheWrite1h": 8, "cacheRead": 0.2, "output": 20 }],
      "claude-opus-5-6": [{ "effectiveFrom": "2026-12-21", "input": 4, "cacheWrite5m": 5, "cacheWrite1h": 8, "cacheRead": 0.2, "output": 20 }],
      "claude-sonnet-5-6": [{ "effectiveFrom": "2026-12-21", "input": 2, "cacheWrite5m": 2.5, "cacheWrite1h": 4, "cacheRead": 0.1, "output": 10 }],
      "claude-sonnet-5-5": [
        { "effectiveFrom": "2026-09-28", "input": 2, "cacheWrite5m": 2.5, "cacheWrite1h": 4, "cacheRead": 0.2, "output": 10 },
        { "effectiveFrom": "2026-10-07", "input": 2, "cacheWrite5m": 2.5, "cacheWrite1h": 4, "cacheRead": 0.1, "output": 10 }
      ]
    },
    "codex": {
      "gpt-5": [{ "effectiveFrom": "2025-08-07", "input": 1.25, "cacheRead": 0.125, "output": 10, "longContext": false }],
      "gpt-5.1": [{ "effectiveFrom": "2025-11-13", "input": 1.25, "cacheRead": 0.125, "output": 10, "longContext": false }],
      "gpt-5-mini": [{ "effectiveFrom": "2025-08-07", "input": 0.25, "cacheRead": 0.025, "output": 2, "longContext": false }],
      "gpt-5-codex": [{ "effectiveFrom": "2025-09-23", "input": 1.25, "cacheRead": 0.125, "output": 10, "longContext": false }],
      "gpt-5.1-codex": [{ "effectiveFrom": "2025-11-13", "input": 1.25, "cacheRead": 0.125, "output": 10, "longContext": false }],
      "gpt-5.1-codex-mini": [{ "effectiveFrom": "2025-11-13", "input": 0.25, "cacheRead": 0.025, "output": 2, "longContext": false }],
      "gpt-5.1-codex-max": [{ "effectiveFrom": "2025-12-04", "input": 1.25, "cacheRead": 0.125, "output": 10, "longContext": false }],
      "gpt-5.2": [{ "effectiveFrom": "2025-12-11", "input": 1.75, "cacheRead": 0.175, "output": 14, "longContext": false }],
      "gpt-5.2-codex": [{ "effectiveFrom": "2026-01-14", "input": 1.75, "cacheRead": 0.175, "output": 14, "longContext": false }],
      "gpt-5.3-codex": [{ "effectiveFrom": "2026-02-24", "input": 1.75, "cacheRead": 0.175, "output": 14, "longContext": false }],
      "gpt-5.4": [{ "effectiveFrom": "2026-03-05", "input": 2.5, "cacheRead": 0.25, "output": 15, "longContext": true }],
      "gpt-5.4-mini": [{ "effectiveFrom": "2026-03-17", "input": 0.75, "cacheRead": 0.075, "output": 4.5, "longContext": false }],
      "gpt-5.5": [{ "effectiveFrom": "2026-04-24", "input": 5, "cacheRead": 0.5, "output": 30, "longContext": true }],
      "gpt-5.6-luna": [
        { "effectiveFrom": "2026-07-09", "input": 1, "cacheRead": 0.1, "output": 6, "longContext": true },
        { "effectiveFrom": "2026-07-30", "input": 0.2, "cacheRead": 0.02, "output": 1.2, "longContext": true }
      ],
      "gpt-5.6-terra": [
        { "effectiveFrom": "2026-07-09", "input": 2.5, "cacheRead": 0.25, "output": 15, "longContext": true },
        { "effectiveFrom": "2026-07-30", "input": 2, "cacheRead": 0.2, "output": 12, "longContext": true }
      ],
      "gpt-5.6-sol": [
        { "effectiveFrom": "2026-07-09", "input": 5, "cacheRead": 0.5, "output": 30, "longContext": true },
        { "effectiveFrom": "2026-08-21", "input": 4, "cacheRead": 0.4, "output": 20, "longContext": true },
        { "effectiveFrom": "2026-12-01", "input": 5, "cacheRead": 0.5, "output": 30, "longContext": true }
      ],
      "gpt-6-astra": [{ "effectiveFrom": "2026-09-03", "input": 10, "cacheRead": 1, "output": 50, "longContext": true }],
      "gpt-6-sol": [{ "effectiveFrom": "2026-09-22", "input": 2, "cacheRead": 0.2, "output": 10, "longContext": true }],
      "gpt-6-luna": [{ "effectiveFrom": "2026-09-22", "input": 0.1, "cacheRead": 0.01, "output": 0.5, "longContext": true }],
      "gpt-6.1-sol": [{ "effectiveFrom": "2026-09-29", "input": 2, "cacheRead": 0.1, "output": 10, "longContext": true }],
      "gpt-6.1-terra": [{ "effectiveFrom": "2026-10-26", "input": 1, "cacheRead": 0.05, "output": 5, "longContext": true }],
      "gpt-6.2-astra": [{ "effectiveFrom": "2026-11-17", "input": 8, "cacheRead": 0.4, "output": 40, "longContext": true }],
      "gpt-6.2-sol": [{ "effectiveFrom": "2026-11-17", "input": 2, "cacheRead": 0.1, "output": 10, "longContext": true }],
      "gpt-6.3-astra": [{ "effectiveFrom": "2026-12-11", "input": 8, "cacheRead": 0.4, "output": 40, "longContext": true }]
    },
    "antigravity": {
      "gemini-4-neon": [{ "effectiveFrom": "2026-11-18", "input": 3, "cacheRead": 0.15, "output": 15 }],
      "gemini-4-hydrogen": [{ "effectiveFrom": "2026-11-12", "input": 1.5, "cacheRead": 0.075, "output": 7.5 }],
      "gemini-3.8-flash": [
        { "effectiveFrom": "2026-09-02", "input": 0.75, "cacheRead": 0.075, "output": 3.75 },
        { "effectiveFrom": "2027-01-01", "input": 1.5, "cacheRead": 0.15, "output": 7.5 }
      ]
    }
  },
  "codexAliases": {
    "codex-auto-review": [
      { "effectiveFrom": "2026-04-16", "model": "gpt-5.4", "source": "https://github.com/openai/codex/pull/18169" },
      { "effectiveFrom": "2026-07-30", "model": "gpt-5.6-luna", "source": "https://x.com/OpenAIDevs/status/2082878497043923265" }
    ]
  },
  "antigravityModels": {
    "gemini-4-neon-low": "gemini-4-neon",
    "gemini-4-neon-medium": "gemini-4-neon",
    "gemini-4-neon-high": "gemini-4-neon",
    "gemini-4-neon-xhigh": "gemini-4-neon",
    "gemini-4-hydrogen-low": "gemini-4-hydrogen",
    "gemini-4-hydrogen-medium": "gemini-4-hydrogen",
    "gemini-4-hydrogen-high": "gemini-4-hydrogen",
    "gemini-4-hydrogen-xhigh": "gemini-4-hydrogen",
    "gemini-3.8-flash-high": "gemini-3.8-flash",
    "claude-opus-5-5-high": "claude-opus-5-5"
  },
  "openaiLongContext": { "above": 272000, "inputRates": 2, "output": 1.5 },
  "claudeLongContext": { "above": 200000, "inputFactor": 2, "outputFactor": 1.5 }
};
const USAGE_OPENAI_LONG_CONTEXT = USAGE_PRICE_CATALOGUE.openaiLongContext;
const USAGE_CODEX_ALIASES = USAGE_PRICE_CATALOGUE.codexAliases;
