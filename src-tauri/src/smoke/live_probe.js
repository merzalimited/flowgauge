// The desktop timing run's page half (smoke.rs evaluates it after settle_and_time.js, with the run's
// target appended). It starts the named load through the page's own entries, with no clicks, and
// emits one report of counts, flags, fixed names and times: no board, site, account or repository
// text leaves the page.

/**
 * @typedef {{source: 'jira', site: string, project: string, boardId: number|null}
 *   | {source: 'github-project', address: string}
 *   | {source: 'github-repository', nameWithOwner: string}} LiveProbeTarget
 */

// No load holds the guard and no GitHub read after the dashboard is still running.
function liveProbeIdle() {
  return !state.liveLoading && !state.githubLoad.busy && state.githubLoad.stagedRead?.phase !== 'reading';
}

/** @param {LiveProbeTarget} target */
async function runLiveProbe(target) {
  const PROBE_READY_MS = 20000;
  const ready = () =>
    document.readyState === 'complete' &&
    typeof Chart !== 'undefined' && typeof Papa !== 'undefined' &&
    typeof Dexie !== 'undefined' && typeof loadSampleData === 'function';
  const start = Date.now();
  while (!ready() && Date.now() - start < PROBE_READY_MS) {
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  const report = {
    source: target.source,
    failure: /** @type {string|null} */ (null),
    jiraMode: /** @type {'board'|'project'|null} */ (null),
    readyAfterMs: Date.now() - start,
    rowsAtStart: 0, kpiTilesAtStart: 0, freshIngests: 0, otherIngests: 0, partial: false, targetMatched: false,
    startedAt: 0, settledAt: 0, shownAt: 0, loadMs: 0, issues: 0, kpiTiles: 0, canvases: 0,
  };
  const kpiTiles = () => document.getElementById('kpiRow')?.children.length ?? 0;
  // Each failure is a fixed name the native side knows; the report keeps its zeroes then.
  const measure = async () => {
    const invoke = tauriInvoke();
    if (!invoke) return 'no-bridge';
    await Promise.all([jiraRehydrated, githubStart]);
    const signedIn = target.source === 'jira'
      ? liveConnect.site !== ''
      : (await invoke('github_session_status').catch(() => null))?.connected === true;
    if (!signedIn) return 'sign-in-timeout';
    report.rowsAtStart = state.rows.length;
    report.kpiTilesAtStart = kpiTiles();
    /** @type {() => Promise<unknown>} */
    let load;
    /** @type {() => boolean} */
    let targetMatched;
    if (target.source === 'jira') {
      const jiraMode = liveConnect.method === 'oauth' ? 'project' : 'board';
      report.jiraMode = jiraMode;
      if (jiraMode === 'board' && target.boardId === null) return 'board-id-needed';
      const site = target.site;
      if (liveConnect.site !== site) return 'jira-site-differs';
      /** @type {JiraLiveRequest} */
      const lastPull = { project: target.project, boardId: jiraMode === 'project' ? null : target.boardId,
        boardShape: null, boardLabel: null };
      load = () => {
        liveConnect.lastPull = lastPull;
        return liveRefreshBoard();
      };
      targetMatched = () => liveConnect.site === site
        && liveConnect.lastPull?.project === lastPull.project && liveConnect.lastPull.boardId === lastPull.boardId;
    } else if (target.source === 'github-project') {
      const address = target.address;
      load = () => {
        /** @type {HTMLInputElement} */ (document.getElementById('githubProjectUrl')).value = address;
        return githubLoadProject();
      };
      targetMatched = () => GITHUB_SOURCE.restoreRequest(liveReadRestore(GITHUB_SOURCE.restoreKey))?.projectRef === address;
    } else {
      // Listing the granted repositories is not part of the timed load.
      // The picker keeps a failed read and an empty result apart only in its status text, so the read's own outcome is watched.
      let listFailed = false;
      const picker = tauriInvoke;
      Object.assign(globalThis, { tauriInvoke: () => {
        const real = picker();
        return real && /** @type {TauriInvoke} */ ((command, args) => {
          const result = real(command, args);
          if (command === 'github_repositories') result.catch(() => { listFailed = true; });
          return result;
        });
      } });
      try {
        await githubChooseRepository();
      } finally {
        Object.assign(globalThis, { tauriInvoke: picker });
      }
      if (listFailed) return 'repository-list-unavailable';
      const inventory = [...state.githubRepositoryPicker.repositories];
      const wanted = target.nameWithOwner.toLowerCase();
      const named = inventory.filter(entry => entry.nameWithOwner.toLowerCase() === wanted);
      if (named.length === 0) return 'repository-not-granted';
      if (named.length > 1) return 'repository-ambiguous';
      const repository = named[0];
      // The call githubLoadRepository makes once its size check lets the load start: this run loads anyway.
      load = () => githubWithLoadGuard(() => githubStartRepositoryLoad([repository],
        { installationId: repository.installationId, repositoryId: repository.id }));
      targetMatched = () => {
        const ref = GITHUB_REPOSITORY_SOURCE.restoreRequest(liveReadRestore(GITHUB_REPOSITORY_SOURCE.restoreKey));
        const entry = ref && 'repositoryId' in ref
          ? inventory.find(choice => choice.installationId === ref.installationId && choice.id === ref.repositoryId)
          : undefined;
        return entry?.nameWithOwner.toLowerCase() === wanted;
      };
    }
    // A GitHub load commits as 'pending' while its follow-up reads run; both kinds are a fresh read.
    const ingest = liveIngestOutcome;
    /** @param {Parameters<typeof liveIngestOutcome>} args */
    const counted = async (...args) => {
      const outcome = await ingest(...args);
      if (outcome.kind === 'fresh' || outcome.kind === 'pending') report.freshIngests++;
      else report.otherIngests++;
      return outcome;
    };
    Object.assign(globalThis, { liveIngestOutcome: counted });
    let timed;
    try {
      timed = await settleAndTime({ isIdle: liveProbeIdle,
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), now: () => performance.now(),
        requestFrame: () => new Promise(resolve => requestAnimationFrame(resolve)),
        load, settleLimitMs: 120000, drainLimitMs: 600000 });
    } catch {
      return 'load-threw';
    } finally {
      Object.assign(globalThis, { liveIngestOutcome: ingest });
    }
    if ('failure' in timed) return timed.failure;
    report.startedAt = timed.startedAt;
    report.settledAt = timed.settledAt;
    report.shownAt = timed.shownAt;
    report.loadMs = Math.round(timed.shownAt - timed.startedAt);
    report.partial = state.livePartial !== null;
    report.targetMatched = targetMatched();
    report.issues = state.rows.length;
    report.kpiTiles = kpiTiles();
    report.canvases = document.querySelectorAll('canvas').length;
    return null;
  };
  report.failure = await measure();
  const bridge = /** @type {{emit(event: string, payload: unknown): Promise<void>}} */ (
    /** @type {unknown} */ (window.__TAURI__.event));
  await bridge.emit('smoke-live-result', report);
}
