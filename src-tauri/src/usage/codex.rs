use super::repositories::{
    recorded_repository, valid_jira_key, valid_work_item_number, RepositoryRule,
};
use super::view_readable::{is_rfc3339_date_time, view_reads_counts};
use super::{
    jsonl_lines, CodexWorkItem, OutputSource, RowKind, StartType, Thread, TranscriptRead, UsageRow,
    WeeklyAllowance, RUNTIME_CODEX,
};

use std::borrow::Cow;
use std::collections::{btree_map::Entry, BTreeMap};

use reqwest::Url;

use serde::de::{DeserializeOwned, IgnoredAny};
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::Value;

// A rollout line: read with `IgnoredAny` for its `type`, then with the payload that type needs.
#[derive(Deserialize)]
struct RolloutLine<P> {
    timestamp: Option<String>,
    #[serde(rename = "type")]
    kind: String,
    payload: P,
}

#[derive(Deserialize)]
struct SessionMeta {
    id: String,
    session_id: Option<Value>,
    // A name ("cli", "exec") or an object; `{"subagent": …}` marks a subagent thread.
    source: Option<Value>,
    thread_source: Option<Value>,
    agent_role: Option<String>,
    git: Option<SessionGit>,
}

// Optional route fields are read separately so malformed evidence cannot compromise row admission.
#[derive(Deserialize)]
struct SessionRoute {
    originator: Option<Value>,
    parent_thread_id: Option<IgnoredAny>,
    forked_from_id: Option<Value>,
}

#[derive(Clone, Copy, Default)]
pub(super) enum CodexStartEvidence {
    #[default]
    Unidentified,
    Replay,
    Direct(StartType),
}

impl SessionRoute {
    fn start_evidence(&self, meta: &SessionMeta) -> CodexStartEvidence {
        let thread_source = meta.thread_source.as_ref().and_then(Value::as_str);
        if meta.thread_source.is_some() && thread_source != Some("user") {
            return CodexStartEvidence::Unidentified;
        }
        let session_id = meta.session_id.as_ref().and_then(Value::as_str);
        let forked_from = self.forked_from_id.as_ref().and_then(Value::as_str);
        if self.parent_thread_id.is_none()
            && (forked_from.is_some_and(|id| !id.is_empty())
                || session_id.is_some_and(|id| !id.is_empty() && id != meta.id))
        {
            return CodexStartEvidence::Replay;
        }
        let originator = self.originator.as_ref().and_then(Value::as_str);
        if self.parent_thread_id.is_some()
            || self.forked_from_id.is_some()
            || (meta.session_id.is_some() && session_id != Some(meta.id.as_str()))
            || (self.originator.is_some() && originator.is_none())
        {
            return CodexStartEvidence::Unidentified;
        }
        match (meta.source.as_ref().and_then(Value::as_str), originator) {
            (Some("exec"), _) => CodexStartEvidence::Direct(StartType::Launcher),
            (Some("cli"), _) => CodexStartEvidence::Direct(StartType::Terminal),
            (Some("vscode"), Some("Codex Desktop")) => {
                CodexStartEvidence::Direct(StartType::DesktopApp)
            }
            _ => CodexStartEvidence::Unidentified,
        }
    }
}

#[derive(Deserialize)]
struct SessionGit {
    branch: Option<String>,
}

#[derive(Deserialize)]
struct CheckoutHeader<'a> {
    cwd: String,
    #[serde(borrow)]
    git: CheckoutGit<'a>,
}

#[derive(Deserialize)]
struct CheckoutGit<'a> {
    #[serde(borrow)]
    repository_url: Cow<'a, str>,
}

#[derive(Deserialize)]
struct EvidencePayload<P> {
    payload: P,
}

#[derive(Deserialize)]
struct ContextDirectory {
    turn_id: String,
    cwd: Option<Value>,
}

#[derive(Deserialize)]
struct ContextTurnId {
    turn_id: String,
}

#[derive(Deserialize)]
struct ExecutionCompleted<'a> {
    #[serde(rename = "type")]
    kind: String,
    thread_id: String,
    turn_id: String,
    #[serde(borrow)]
    item: &'a RawValue,
}

#[derive(Deserialize)]
struct ExecutionResult {
    #[serde(rename = "type")]
    kind: String,
    status: String,
    exit_code: i64,
}

#[derive(Deserialize)]
struct ExecutionDirectory {
    cwd: Option<Value>,
}

struct RecordedCheckout {
    thread_id: String,
    directory: String,
    repository: String,
}

impl RecordedCheckout {
    fn from_header(line: &[u8], meta: &SessionMeta, route: &SessionRoute) -> Option<Self> {
        if meta.id.is_empty()
            || route.parent_thread_id.is_some()
            || route.forked_from_id.is_some()
            || meta
                .session_id
                .as_ref()
                .is_some_and(|id| id.as_str() != Some(&meta.id))
            || meta
                .thread_source
                .as_ref()
                .is_some_and(|source| source.as_str() != Some("user"))
            || meta
                .source
                .as_ref()
                .is_some_and(|source| source.get("subagent").is_some())
            || meta.agent_role.is_some()
        {
            return None;
        }
        let original: EvidencePayload<CheckoutHeader> = serde_json::from_slice(line).ok()?;
        Some(Self {
            thread_id: meta.id.clone(),
            directory: normalise_directory(&original.payload.cwd)?,
            repository: recorded_repository(&original.payload.git.repository_url)?,
        })
    }

    fn named_work_item(&self, startup_branch: Option<&str>) -> Option<String> {
        let branch_number = startup_branch
            .and_then(|branch| branch.strip_prefix("job/"))
            .filter(|number| valid_work_item_number(number));
        let directory_number = ["/jobs/", "/.claude/worktrees/job-", "/worktrees/issue-"]
            .into_iter()
            .filter_map(|marker| self.directory.rsplit_once(marker))
            .map(|(_, number)| number)
            .find(|number| valid_work_item_number(number));
        if let (Some(branch), Some(directory)) = (branch_number, directory_number) {
            if branch != directory {
                return None;
            }
        }
        if let Some(number) = directory_number.or(branch_number) {
            return Some(format!("{}#{number}", self.repository.to_ascii_lowercase()));
        }
        let key = startup_branch.and_then(jira_branch_key)?;
        Some(format!("jira:{key}"))
    }
}

fn jira_branch_key(branch: &str) -> Option<&str> {
    if branch.len() > 255
        || branch.starts_with('-')
        || branch.ends_with('.')
        || branch.contains("..")
        || branch.contains("@{")
        || branch
            .split('/')
            .any(|part| part.is_empty() || part.starts_with('.') || part.ends_with(".lock"))
        || !branch
            .bytes()
            .all(|byte| byte.is_ascii_graphic() && !b"~^:?*[\\".contains(&byte))
    {
        return None;
    }
    let separator = |ch: char| !ch.is_ascii_alphanumeric();
    let mut found = None;
    for (at, _) in branch.match_indices('-') {
        let start = branch[..at].rfind(separator).map_or(0, |from| from + 1);
        let end = branch[at + 1..]
            .find(separator)
            .map_or(branch.len(), |from| at + 1 + from);
        let key = &branch[start..end];
        if valid_jira_key(key) {
            if found.is_some_and(|previous| previous != key) {
                return None;
            }
            found = Some(key);
        }
    }
    found
}

pub(super) fn normalise_directory(raw: &str) -> Option<String> {
    if raw.chars().any(char::is_control) || raw.contains(['?', '#']) {
        return None;
    }
    let file_url = raw
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file:"));
    let path = if file_url {
        let raw_path = raw[5..].strip_prefix("//").unwrap_or(&raw[5..]);
        if !raw_path.starts_with('/') || raw_path.contains('\\') {
            return None;
        }
        let parsed = Url::parse(raw).ok()?;
        if parsed.host().is_some() {
            return None;
        }
        // URL parsing removes dot segments. Compare the decoded original before trusting its path.
        let parsed_path = decode_file_path(parsed.path())?;
        if decode_file_path(raw_path)? != parsed_path {
            return None;
        }
        let rooted = parsed_path.strip_prefix('/')?;
        if windows_drive(rooted) {
            rooted.to_owned()
        } else {
            parsed_path
        }
    } else if windows_drive(raw) {
        raw.replace('\\', "/")
    } else {
        raw.to_owned()
    };
    if path.chars().any(char::is_control)
        || path.starts_with("//")
        || path.split('/').any(|part| matches!(part, "." | ".."))
    {
        return None;
    }
    let drive = windows_drive(&path);
    if !drive && !path.starts_with('/') {
        return None;
    }
    let mut path = path.trim_end_matches('/').to_owned();
    if drive {
        path[..1].make_ascii_lowercase();
        if path.len() == 2 {
            path.push('/');
        }
    } else if path.is_empty() {
        path.push('/');
    }
    Some(path)
}

fn windows_drive(path: &str) -> bool {
    matches!(path.as_bytes(), [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic())
}

fn decode_file_path(path: &str) -> Option<String> {
    let mut decoded = Vec::with_capacity(path.len());
    let mut bytes = path.bytes();
    while let Some(byte) = bytes.next() {
        let byte = if byte == b'%' {
            let high = (bytes.next()? as char).to_digit(16)?;
            let low = (bytes.next()? as char).to_digit(16)?;
            let decoded = (high * 16 + low) as u8;
            if matches!(decoded, b'/' | b'\\') {
                return None;
            }
            decoded
        } else {
            byte
        };
        decoded.push(byte);
    }
    String::from_utf8(decoded).ok()
}

fn record_directory<K: Ord>(
    directories: &mut BTreeMap<K, Option<String>>,
    key: K,
    cwd: Option<Value>,
) {
    let directory = cwd
        .as_ref()
        .and_then(Value::as_str)
        .and_then(normalise_directory);
    match directories.entry(key) {
        Entry::Vacant(entry) => {
            entry.insert(directory);
        }
        Entry::Occupied(mut entry) if entry.get() != &directory => {
            entry.insert(None);
        }
        Entry::Occupied(_) => {}
    }
}

#[derive(Deserialize)]
struct TurnContext {
    turn_id: Option<String>,
    model: Option<String>,
    cwd: Option<String>,
}

#[derive(Deserialize)]
struct LineKind {
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
struct TokenCount {
    info: Option<TokenCountInfo>,
}

const WEEKLY_WINDOW_MINUTES: u64 = 10_080;

#[derive(Deserialize)]
struct AllowanceEvent<'a> {
    #[serde(borrow)]
    timestamp: Option<&'a RawValue>,
    #[serde(borrow)]
    payload: AllowancePayload<'a>,
}

#[derive(Deserialize)]
struct AllowancePayload<'a> {
    #[serde(rename = "type")]
    kind: String,
    #[serde(borrow)]
    rate_limits: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct RateLimits<'a> {
    limit_id: Option<String>,
    #[serde(borrow)]
    primary: Option<&'a RawValue>,
    #[serde(borrow)]
    secondary: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct RateLimitWindow<'a> {
    window_minutes: u64,
    #[serde(borrow)]
    used_percent: Option<&'a RawValue>,
    #[serde(borrow)]
    resets_at: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct RateLimitWindowDuration {
    window_minutes: u64,
}

#[derive(Deserialize)]
struct TokenCountInfo {
    total_token_usage: CodexTokenUsage,
    last_token_usage: CodexTokenUsage,
}

#[derive(Deserialize)]
struct TokenUsageRecord {
    turn_id: String,
    response_id: String,
    usage: CodexTokenUsage,
}

// As for Claude Code, a count that is not a non-negative integer fails the line. Codex counts
// cached input inside `input_tokens` and reasoning inside `output_tokens`.
#[derive(Clone, Copy, Deserialize, PartialEq)]
struct CodexTokenUsage {
    input_tokens: u64,
    cached_input_tokens: u64,
    output_tokens: u64,
    reasoning_output_tokens: u64,
}

// What every row of a rollout shares, from its first readable `session_meta`.
struct CodexSession {
    session_id: String,
    thread: Thread,
    agent_type: Option<String>,
    branch: Option<String>,
}

// A turn's model and working directory, from its first `turn_context`.
struct CodexTurn {
    model: String,
    cwd: String,
}

// A usage line admitted, waiting for its key.
struct CodexCount {
    timestamp: String,
    usage: CodexTokenUsage,
}

impl CodexCount {
    // A line with no timestamp, or one the Usage view would refuse, is not admitted. The row's
    // input is input less cached, so it is never above the raw counts checked here.
    fn readable(timestamp: Option<String>, usage: CodexTokenUsage) -> Option<Self> {
        let timestamp = timestamp.filter(|timestamp| is_rfc3339_date_time(timestamp))?;
        let counts = [
            usage.input_tokens,
            usage.cached_input_tokens,
            usage.output_tokens,
            usage.reasoning_output_tokens,
        ];
        view_reads_counts(counts).then_some(Self { timestamp, usage })
    }
}

// A rollout read so far. Rows are keyed once the whole file is read, because whether a turn's
// `token_count` lines are rows at all depends on whether it has any `token_usage_record`.
#[derive(Default)]
struct RolloutRead {
    yielded: TranscriptRead,
    allowance_readings: Vec<WeeklyAllowance>,
    session: Option<CodexSession>,
    initial_header_may_have_passed: bool,
    start_evidence: CodexStartEvidence,
    checkout: Option<RecordedCheckout>,
    replay: bool,
    first_context_seen: bool,
    first_turn: Option<String>,
    context_directories: BTreeMap<String, Option<String>>,
    command_directories: BTreeMap<(String, String), Option<String>>,
    contexts: BTreeMap<String, CodexTurn>,
    current: Option<String>,
    previous_total: Option<CodexTokenUsage>,
    counts: BTreeMap<String, Vec<CodexCount>>,
    records: BTreeMap<String, Vec<(String, CodexCount)>>,
}

pub(super) struct CodexRollout {
    pub(super) turns: BTreeMap<String, UsageRow>,
    pub(super) read: TranscriptRead,
    pub(super) start_evidence: CodexStartEvidence,
    pub(super) allowance_readings: Vec<WeeklyAllowance>,
}

// One Codex rollout's rows, one per model response. A turn with any `token_usage_record` gives a
// row per record, keyed by its response id; a turn without one gives a row per counted
// `token_count`, keyed `<session id>:<turn id>:<n>`, since Codex reuses turn ids across sessions.
// Counts are the line's own usage, never a difference of running totals, and a fork records its
// parent's session id, so a fork's replayed turns carry their parent's keys and counts.
// A weekly allowance reading needs neither a session nor a Turn.
pub(super) fn read_codex_rollout(bytes: &[u8]) -> CodexRollout {
    let mut read = RolloutRead::default();
    for line in jsonl_lines(bytes) {
        read.line(line);
    }
    read.finish()
}

fn rollout_line<P: DeserializeOwned>(line: &[u8]) -> Option<RolloutLine<P>> {
    serde_json::from_slice(line).ok()
}

impl RolloutRead {
    fn line(&mut self, line: &[u8]) {
        let Some(head) = rollout_line::<IgnoredAny>(line) else {
            let kind = serde_json::from_slice::<LineKind>(line)
                .ok()
                .map(|head| head.kind);
            if kind.as_deref() == Some("event_msg") {
                // A weekly candidate can still be identified when its timestamp is malformed.
                self.weekly_allowance(line);
                self.command_directory(line);
            } else if kind.as_deref() == Some("turn_context") {
                self.context_directory(line);
                self.first_context_seen = true;
            }
            if !self.initial_header_may_have_passed {
                // Only a session header or an unreadable type can hide the true start.
                self.initial_header_may_have_passed =
                    kind.as_deref().is_none_or(|kind| kind == "session_meta");
            }
            self.yielded.skipped += 1;
            return;
        };
        match head.kind.as_str() {
            "session_meta" if self.session.is_none() => {
                match rollout_line::<SessionMeta>(line) {
                    Some(meta) => {
                        if !self.initial_header_may_have_passed {
                            if let Some(route) = rollout_line::<SessionRoute>(line) {
                                let route = route.payload;
                                self.start_evidence = route.start_evidence(&meta.payload);
                                self.checkout =
                                    RecordedCheckout::from_header(line, &meta.payload, &route);
                            }
                        }
                        self.replay = matches!(self.start_evidence, CodexStartEvidence::Replay)
                            || meta
                                .payload
                                .session_id
                                .as_ref()
                                .and_then(Value::as_str)
                                .is_some_and(|alias| alias != meta.payload.id);
                        self.session = Some(codex_session(meta.payload));
                    }
                    None => self.yielded.skipped += 1,
                }
                self.initial_header_may_have_passed = true;
            }
            "turn_context" => self.turn_context(line),
            "event_msg" => match rollout_line::<LineKind>(line) {
                Some(event) if event.payload.kind == "token_count" => self.token_count(line),
                Some(event) if event.payload.kind == "item_completed" => {
                    self.command_directory(line)
                }
                Some(_) => {}
                None => self.yielded.skipped += 1,
            },
            "token_usage_record" => self.token_usage_record(line),
            // Response items, compactions and every other line hold nothing a row needs.
            _ => {}
        }
    }

    // A context missing a field the rows need leaves no current turn, so the counts after it are
    // unkeyed rather than credited to the turn before.
    fn turn_context(&mut self, line: &[u8]) {
        self.current = None;
        let first = !self.first_context_seen;
        self.first_context_seen = true;
        self.context_directory(line);
        let Some(TurnContext {
            turn_id: Some(turn_id),
            model: Some(model),
            cwd: Some(cwd),
        }) = rollout_line::<TurnContext>(line).map(|line| line.payload)
        else {
            self.yielded.skipped += 1;
            return;
        };
        if first {
            self.first_turn = Some(turn_id.clone());
        }
        self.contexts
            .entry(turn_id.clone())
            .or_insert(CodexTurn { model, cwd });
        self.current = Some(turn_id);
    }

    fn context_directory(&mut self, line: &[u8]) {
        let (turn_id, cwd) = match serde_json::from_slice(line) {
            Ok(EvidencePayload {
                payload: ContextDirectory { turn_id, cwd },
            }) => (turn_id, cwd),
            Err(_) => {
                let Ok(EvidencePayload { payload }) =
                    serde_json::from_slice::<EvidencePayload<&RawValue>>(line)
                else {
                    return;
                };
                if !payload.get().starts_with('{') {
                    return;
                }
                let Ok(ContextTurnId { turn_id }) = serde_json::from_str(payload.get()) else {
                    return;
                };
                (turn_id, None)
            }
        };
        record_directory(&mut self.context_directories, turn_id, cwd);
    }

    fn command_directory(&mut self, line: &[u8]) {
        let Ok(EvidencePayload { payload }) =
            serde_json::from_slice::<EvidencePayload<&RawValue>>(line)
        else {
            return;
        };
        if !payload.get().starts_with('{') {
            return;
        }
        let Ok(event) = serde_json::from_str::<ExecutionCompleted>(payload.get()) else {
            return;
        };
        let item = event.item.get();
        if !item.starts_with('{') {
            return;
        }
        let Ok(result) = serde_json::from_str::<ExecutionResult>(item) else {
            return;
        };
        if event.kind == "item_completed"
            && result.kind == "CommandExecution"
            && result.status == "completed"
            && result.exit_code == 0
            && self
                .checkout
                .as_ref()
                .is_none_or(|checkout| checkout.thread_id == event.thread_id)
        {
            // An ambiguous directory still vetoes attribution for a matching completion.
            let cwd = serde_json::from_str::<ExecutionDirectory>(item)
                .ok()
                .and_then(|directory| directory.cwd);
            record_directory(
                &mut self.command_directories,
                (event.thread_id, event.turn_id),
                cwd,
            );
        }
    }

    // The recorded checkout, when every directory the Turn recorded is the checkout's own.
    fn turn_checkout(&self, turn_id: &str, turn: &CodexTurn) -> Option<&RecordedCheckout> {
        let checkout = self.checkout.as_ref()?;
        let directory = Some(&checkout.directory);
        let context = self
            .context_directories
            .get(turn_id)
            .and_then(Option::as_ref);
        let command = self
            .command_directories
            .get(&(checkout.thread_id.clone(), turn_id.to_owned()));
        (context == directory
            && normalise_directory(&turn.cwd).as_ref() == directory
            && !command.is_some_and(|cwd| cwd.as_ref() != directory))
        .then_some(checkout)
    }

    fn work_item(&self, turn_id: &str, turn: &CodexTurn, session: &CodexSession) -> CodexWorkItem {
        if self.replay {
            return CodexWorkItem::Replay;
        }
        let Some(checkout) = self.turn_checkout(turn_id, turn) else {
            return CodexWorkItem::Unattributed;
        };
        let startup_branch = session
            .branch
            .as_deref()
            .filter(|_| self.first_turn.as_deref() == Some(turn_id));
        checkout
            .named_work_item(startup_branch)
            .map_or(CodexWorkItem::Unattributed, CodexWorkItem::Named)
    }

    fn token_count(&mut self, line: &[u8]) {
        self.weekly_allowance(line);
        let Some(count) = rollout_line::<TokenCount>(line) else {
            self.yielded.skipped += 1;
            return;
        };
        // A null `info` reports rate limits alone.
        let Some(info) = count.payload.info else {
            return;
        };
        let (Some(admitted), Some(_)) = (
            CodexCount::readable(count.timestamp, info.last_token_usage),
            &self.session,
        ) else {
            self.yielded.skipped += 1;
            return;
        };
        // Codex writes one response's count more than once; a total unchanged since the previous
        // admitted count is that response again.
        if self.previous_total.replace(info.total_token_usage) == Some(info.total_token_usage) {
            return;
        }
        let Some(turn_id) = &self.current else {
            self.yielded.unkeyed += 1;
            return;
        };
        self.counts
            .entry(turn_id.clone())
            .or_default()
            .push(admitted);
    }

    fn weekly_allowance(&mut self, line: &[u8]) {
        let Ok(event) = serde_json::from_slice::<AllowanceEvent>(line) else {
            return;
        };
        if event.payload.kind != "token_count" {
            return;
        }
        let Some(limits) = event
            .payload
            .rate_limits
            .and_then(allowance_object::<RateLimits>)
        else {
            return;
        };
        // Older logs recorded a single default bucket without an identifier.
        if limits
            .limit_id
            .as_deref()
            .is_some_and(|id| id != RUNTIME_CODEX)
        {
            return;
        }
        let timestamp = event
            .timestamp
            .and_then(|raw| serde_json::from_str::<String>(raw.get()).ok());
        for raw in [limits.primary, limits.secondary].into_iter().flatten() {
            let Some(window) = allowance_object::<RateLimitWindow>(raw) else {
                if allowance_object::<RateLimitWindowDuration>(raw)
                    .is_some_and(|window| window.window_minutes == WEEKLY_WINDOW_MINUTES)
                {
                    self.yielded.allowance_skipped += 1;
                }
                continue;
            };
            if window.window_minutes != WEEKLY_WINDOW_MINUTES {
                continue;
            }
            let reading =
                timestamp
                    .as_deref()
                    .zip(window.used_percent)
                    .and_then(|(timestamp, percent)| {
                        WeeklyAllowance::new(timestamp, percent, window.resets_at)
                    });
            match reading {
                Some(reading) => self.allowance_readings.push(reading),
                None => self.yielded.allowance_skipped += 1,
            }
        }
    }

    fn token_usage_record(&mut self, line: &[u8]) {
        let (
            Some(RolloutLine {
                timestamp,
                payload: record,
                ..
            }),
            Some(_),
        ) = (rollout_line::<TokenUsageRecord>(line), &self.session)
        else {
            self.yielded.skipped += 1;
            return;
        };
        let Some(count) = CodexCount::readable(timestamp, record.usage) else {
            self.yielded.skipped += 1;
            return;
        };
        self.records
            .entry(record.turn_id)
            .or_default()
            .push((record.response_id, count));
    }

    // A record whose turn has no context anywhere in the file has no model or working directory.
    fn finish(mut self) -> CodexRollout {
        for (turn_id, records) in &self.records {
            if !self.contexts.contains_key(turn_id) {
                self.yielded.unkeyed += records.len() as u64;
            }
        }
        let mut rows: BTreeMap<String, UsageRow> = BTreeMap::new();
        if let Some(session) = &self.session {
            for (turn_id, turn) in &self.contexts {
                let keyed: Vec<(String, &CodexCount)> = match self.records.get(turn_id) {
                    Some(records) => records
                        .iter()
                        .map(|(response_id, count)| (response_id.clone(), count))
                        .collect(),
                    None => self
                        .counts
                        .get(turn_id)
                        .into_iter()
                        .flatten()
                        .enumerate()
                        .map(|(n, count)| (format!("{}:{turn_id}:{n}", session.session_id), count))
                        .collect(),
                };
                if !keyed.is_empty() {
                    let work_item = self.work_item(turn_id, turn, session);
                    let repository = (!self.replay)
                        .then(|| self.turn_checkout(turn_id, turn))
                        .flatten()
                        .map(|checkout| checkout.repository.clone());
                    for (key, count) in keyed {
                        let previous = rows.get(&key);
                        let decision = if previous.is_some_and(|previous| {
                            previous.codex_work_item.as_ref() != Some(&work_item)
                        }) {
                            CodexWorkItem::Unattributed
                        } else {
                            work_item.clone()
                        };
                        let repository =
                            if previous.is_some_and(|previous| previous.repository != repository) {
                                None
                            } else {
                                repository.clone()
                            };
                        let row =
                            codex_row(key.clone(), session, turn, count, decision, repository);
                        rows.insert(key, row);
                    }
                }
            }
        }
        self.yielded.turn_ids = rows.keys().cloned().collect();
        CodexRollout {
            turns: rows,
            read: self.yielded,
            start_evidence: self.start_evidence,
            allowance_readings: self.allowance_readings,
        }
    }
}

fn allowance_object<'a, T: Deserialize<'a>>(raw: &'a RawValue) -> Option<T> {
    if !raw.get().starts_with('{') {
        return None;
    }
    serde_json::from_str(raw.get()).ok()
}

fn codex_session(meta: SessionMeta) -> CodexSession {
    let subagent = meta
        .source
        .as_ref()
        .and_then(|source| source.get("subagent"));
    let is_subagent = subagent.is_some()
        || meta.thread_source.as_ref().and_then(Value::as_str) == Some("subagent");
    CodexSession {
        session_id: match meta.session_id {
            Some(Value::String(id)) => id,
            _ => meta.id,
        },
        thread: if is_subagent {
            Thread::Subagent
        } else {
            Thread::Main
        },
        agent_type: meta.agent_role.or_else(|| {
            subagent
                .and_then(|subagent| subagent.get("other"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        }),
        branch: meta.git.and_then(|git| git.branch),
    }
}

fn codex_row(
    turn_id: String,
    session: &CodexSession,
    turn: &CodexTurn,
    count: &CodexCount,
    work_item: CodexWorkItem,
    repository: Option<String>,
) -> UsageRow {
    let usage = count.usage;
    UsageRow {
        kind: RowKind::Turn,
        runtime: RUNTIME_CODEX.to_string(),
        turn_id,
        session_id: session.session_id.clone(),
        timestamp: count.timestamp.clone(),
        model: turn.model.clone(),
        input_tokens: usage.input_tokens.saturating_sub(usage.cached_input_tokens),
        output_tokens: usage.output_tokens,
        output_recorded: Some(true),
        output_source: Some(OutputSource::Transcript),
        cache_read_tokens: Some(usage.cached_input_tokens),
        // Codex reports no cache write it can be held to, so none is claimed, not even 0.
        cache_write_5m_tokens: None,
        cache_write_1h_tokens: None,
        cache_write_tokens: None,
        thinking_tokens: Some(usage.reasoning_output_tokens),
        thread: session.thread,
        agent_type: session.agent_type.clone(),
        working_directory: turn.cwd.replace('\\', "/"),
        branch: session.branch.clone(),
        // The remote recorded for the Turn's checkout, which resolve_repositories keeps only where
        // no repository holds the folder and its text is absolute and in plain spelling.
        repository_rule: if repository.is_some() {
            RepositoryRule::Remote
        } else {
            RepositoryRule::Unattributed
        },
        repository,
        start_type: None,
        codex_work_item: Some(work_item),
    }
}

#[cfg(test)]
mod tests;
