// Blocked-history text over stored blocked records, validated where they are read.
/** @param {readonly NormalizedIssue[]} allRows @param {boolean} isGithubProject @returns {BlockedHistoryResult} */
function headlineBlockedHistory(allRows, isGithubProject) {
  // Historical blocked-time (#blocked-time): per-item "how long was it blocked"
  // reconstructed from the Jira changelog's Flag (impediment) add/remove history.
  // Available ONLY on the live path (row.flow.blocked, attached by the live pull);
  // every CSV export carries just the CURRENT flag, never the history
  // (`docs/SPEC-jira-data-capture.md` §4). So it DEGRADES with an honest line (no
  // fabricated 0), gated on DATA availability (getBlockedTime), NEVER IS_DESKTOP —
  // the surface is identical in web and desktop and only lights up when flag history
  // is present. Read from allRows (the whole loaded dataset), NOT rows:
  // this is a board-history statistic, so "Historically …" must stay date-independent
  // (mirrors the bug snapshot / CFD-dysfunction detector), and availability is a
  // property of the DATASET (live vs CSV) — sourcing it from the filtered cohort let
  // an empty filter flip a live board back to the "include the Flagged field" CSV
  // hint. The median is over items that were EVER blocked (a never-blocked item's 0
  // would drag it); totalEpisodes is counted over that SAME ever-blocked subset so
  // the "median … across N episodes" sentence describes one cohort.
  // A stored record that cannot be read as a blocked record (isDamagedBlockedRecord) makes the whole
  // history unavailable with its reason and next action, never a figure built from part of it.
  const stored = allRows.map(getBlockedTime).filter(Boolean);
  const damagedCount = stored.filter(isDamagedBlockedRecord).length;
  if (damagedCount > 0) {
    return {
      blockedHistAvailable: false,
      blockedHistDamaged: true,
      blockedHistSentence: ` Historical blocked time is unavailable: ${plural(damagedCount, 'saved blocked record')} ${damagedCount === 1 ? 'is' : 'are'} damaged. Load the board from Jira again to rebuild ${damagedCount === 1 ? 'it' : 'them'}.`,
    };
  }
  const blockedEligible = stored.filter(isBlockedTimeRecord);
  const blockedHistAvailable = stored.length > 0
    && allRows.every(r => !isGithubRow(r) || getBlockedTime(r) !== null);
  let blockedHistSentence;
  let blockedHistContext = '';
  if (blockedHistAvailable) {
    const everBlocked = blockedEligible.filter(b => b.totalBlockedMs > 0);
    const totalEpisodes = everBlocked.reduce((s, b) => s + b.timesBlocked, 0);
    if (everBlocked.length > 0) {
      const medBlocked = percentile(everBlocked.map(b => b.totalBlockedDays), 50);
      blockedHistSentence = ` Historically, items that were blocked spent a median of ${medBlocked.toFixed(1)}d blocked across ${plural(totalEpisodes, isGithubProject ? 'recorded episode' : 'episode')}.`;
      blockedHistContext = `${medBlocked.toFixed(1)}d blocked (median)`;
    } else {
      // Observational, not absolute: we pulled flag history and found none — true
      // whether the board genuinely had no impediments or the tenant's flag field
      // wasn't recognised (don't assert "never blocked" as settled fact).
      blockedHistSentence = isGithubProject ? ' No recorded blocked episodes were found for these issues.' : ' No impediment-flag history was found for these items.';
    }
  } else {
    blockedHistSentence = isGithubProject ? ' ' + GITHUB_BLOCKED_HISTORY_GAP : ' Historical blocked-time per item needs live changelog data, which a CSV export doesn’t carry.';
  }
  return blockedHistAvailable ? { blockedHistAvailable, blockedHistSentence, blockedHistContext } : { blockedHistAvailable, blockedHistSentence };
}
