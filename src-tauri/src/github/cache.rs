// The at-rest cache of final CI verdicts: one fixed file in the app data folder that lets a
// later read skip the REST requests for a merged pull request whose verdict could not change. A
// verdict is reused only under the same sign-in and the same withheld permissions, and only while
// the pull request's merge time is byte-equal to the one it was read for. The file holds the
// login, the logins of accounts withholding a read, and per pull request its node id, merge time
// and verdict, and for a pull request that showed no checks when it was first read and whether a
// read a day later agreed: no repository, number, branch, commit, run or title.
//
// The file is untrusted on the way back in: anything outside the shape written here is ignored
// whole, never partly reused, and replaced by the first verdict saved. A file that could not be
// read at all is not replaced, so what it holds stays.

use std::collections::BTreeMap;
use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{github_instant, saved_file, valid_login, CiEvidence, CiPermissions};

pub(super) const CI_CACHE_FILE: &str = "github-ci-cache.json";
const VERSION: u32 = 5;
// A no-checks read is final once a read this long after the first one agrees with it.
const CONFIRM_AFTER_MS: u64 = 24 * 60 * 60 * 1000;
// A file larger than this is refused before it is parsed.
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
// No pull request fails on more heads than this; a file claiming more is not one this app wrote.
const MAX_FAILED_HEADS: u32 = 10_000;
// A GitHub node id is short and base64url-like; the bound keeps a hostile key out of memory.
const MAX_PR_ID_LEN: usize = 128;

// Who the verdicts were read for: the sign-in and, sorted, the accounts withholding the Checks,
// the Actions and the Commit statuses read, which decide the route every verdict took.
#[derive(Serialize, Deserialize, PartialEq, Eq, Clone)]
#[serde(deny_unknown_fields)]
pub(super) struct Fingerprint {
    login: String,
    checks_missing: Vec<String>,
    actions_missing: Vec<String>,
    statuses_missing: Vec<String>,
}

// Only the two final kinds exist here: every other kind is read again next time. A no-checks read
// stays pending, and is read again, until a read at least a day after the first one agrees.
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum FinalCi {
    Counted { failed_heads: u32, green: bool },
    NoChecks { first_read_ms: u64, confirmed: bool },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    merged_at: String,
    ci: FinalCi,
}

// The file, and the in-memory copy a read loads or settles.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CiCache {
    version: u32,
    fingerprint: Fingerprint,
    entries: BTreeMap<String, Entry>,
}

// A file that exists but is not one this app could have written.
pub(super) struct Corrupt;

impl CiCache {
    pub(super) fn new(fingerprint: Fingerprint) -> Self {
        CiCache {
            version: VERSION,
            fingerprint,
            entries: BTreeMap::new(),
        }
    }

    // Keeps a verdict only when it is final, and says whether it did. `read_ms` is when it was read.
    pub(super) fn settle(
        &mut self,
        id: &str,
        merged_at: &str,
        evidence: &CiEvidence,
        read_ms: u64,
    ) -> bool {
        let ci = match evidence {
            CiEvidence::Counted {
                failed_heads,
                green,
            } => FinalCi::Counted {
                failed_heads: *failed_heads,
                green: *green,
            },
            CiEvidence::NoChecks => FinalCi::NoChecks {
                first_read_ms: read_ms,
                confirmed: false,
            },
            CiEvidence::Incomplete { .. }
            | CiEvidence::ForcePushedNoActions
            | CiEvidence::ForcePushedOtherReporter
            | CiEvidence::Capped
            | CiEvidence::Unreadable
            | CiEvidence::BudgetExhausted { .. }
            | CiEvidence::NotRead
            | CiEvidence::OutsideWindow { .. } => return false,
        };
        self.entries.insert(
            id.to_string(),
            Entry {
                merged_at: merged_at.to_string(),
                ci,
            },
        );
        true
    }
}

// Only a permission list that was read has a fingerprint; without one no verdict is read either.
pub(super) fn ci_fingerprint(login: &str, permissions: &CiPermissions) -> Option<Fingerprint> {
    match permissions {
        CiPermissions::Read {
            checks_missing,
            actions_missing,
            statuses_missing,
        } => Some(Fingerprint {
            login: login.to_string(),
            checks_missing: checks_missing.clone(),
            actions_missing: actions_missing.clone(),
            statuses_missing: statuses_missing.clone(),
        }),
        CiPermissions::Unreadable { .. } => None,
    }
}

// A saved verdict stands for this read only under its fingerprint and for the same merge.
pub(super) fn reusable_ci(
    saved: &CiCache,
    fingerprint: &Fingerprint,
    id: &str,
    merged_at: &str,
) -> Option<CiEvidence> {
    if saved.fingerprint != *fingerprint {
        return None;
    }
    let entry = saved.entries.get(id).filter(|e| e.merged_at == merged_at)?;
    match entry.ci {
        FinalCi::Counted {
            failed_heads,
            green,
        } => Some(CiEvidence::Counted {
            failed_heads,
            green,
        }),
        FinalCi::NoChecks { confirmed, .. } => confirmed.then_some(CiEvidence::NoChecks),
    }
}

// A settled entry replaces the saved one, except a no-checks read of the same merge: that keeps the
// earliest first read time and is confirmed once a read at least a day after the saved first one
// agrees, or was already. A different merge time starts a new pending entry.
fn settle_entry(saved: Option<Entry>, read: Entry) -> Entry {
    match (saved, read.ci) {
        (
            Some(Entry {
                merged_at,
                ci:
                    FinalCi::NoChecks {
                        first_read_ms,
                        confirmed,
                    },
            }),
            FinalCi::NoChecks {
                first_read_ms: read_ms,
                ..
            },
        ) if merged_at == read.merged_at => Entry {
            merged_at,
            ci: FinalCi::NoChecks {
                first_read_ms: first_read_ms.min(read_ms),
                confirmed: confirmed || read_ms.saturating_sub(first_read_ms) >= CONFIRM_AFTER_MS,
            },
        },
        (_, ci) => Entry {
            merged_at: read.merged_at,
            ci,
        },
    }
}

// A settled read adds or updates its own entries and leaves every other one alone; a file under
// another fingerprint, or none, is replaced by what this read settled.
fn ci_cache_merge(on_disk: Option<CiCache>, settled: CiCache) -> CiCache {
    match on_disk {
        Some(mut file) if file.fingerprint == settled.fingerprint => {
            for (id, read) in settled.entries {
                let entry = settle_entry(file.entries.remove(&id), read);
                file.entries.insert(id, entry);
            }
            file
        }
        _ => settled,
    }
}

fn parse(bytes: &[u8]) -> Result<CiCache, Corrupt> {
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(Corrupt);
    }
    let cache: CiCache = serde_json::from_slice(bytes).map_err(|_| Corrupt)?;
    if well_formed(&cache) {
        Ok(cache)
    } else {
        Err(Corrupt)
    }
}

// None when there is no file.
pub(super) fn load_ci_cache(path: &Path) -> Result<Option<CiCache>, Corrupt> {
    match saved_file::read_bounded(path, MAX_FILE_BYTES) {
        Ok(Some(bytes)) => parse(&bytes).map(Some),
        Ok(None) => Ok(None),
        Err(_) => Err(Corrupt),
    }
}

fn well_formed(cache: &CiCache) -> bool {
    let fingerprint = &cache.fingerprint;
    cache.version == VERSION
        && valid_login(&fingerprint.login)
        && fingerprint
            .checks_missing
            .iter()
            .chain(&fingerprint.actions_missing)
            .chain(&fingerprint.statuses_missing)
            .all(|login| valid_login(login))
        && cache.entries.iter().all(|(id, entry)| {
            valid_pr_id(id)
                && github_instant(&Value::from(entry.merged_at.as_str())).is_some()
                && match entry.ci {
                    // No failed head and no pass is not a counted verdict.
                    FinalCi::Counted {
                        failed_heads,
                        green,
                    } => failed_heads <= MAX_FAILED_HEADS && (failed_heads > 0 || green),
                    FinalCi::NoChecks { .. } => true,
                }
        })
}

fn valid_pr_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_PR_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'=' | b'-'))
}

// Merges into the file as it is now, not as the read loaded it, so entries another read stored
// meanwhile survive. A file that exists but cannot be read fails the write, so what it holds
// stays; a malformed or oversized one is replaced.
pub(super) fn write_ci_cache(path: &Path, settled: CiCache) -> io::Result<()> {
    let on_disk =
        saved_file::read_bounded(path, MAX_FILE_BYTES)?.and_then(|bytes| parse(&bytes).ok());
    let merged = ci_cache_merge(on_disk, settled);
    let bytes = serde_json::to_vec(&merged).map_err(io::Error::other)?;
    saved_file::write_owner_only(path, &bytes)
}
