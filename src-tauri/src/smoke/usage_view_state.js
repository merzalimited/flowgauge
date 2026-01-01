// The desktop smoke run's Usage view check (smoke.rs evaluates this before the probe). It reads
// what the open Usage view shows and names the state, so a view still being built is never taken
// as settled.

/**
 * @returns {{state: string, tiles: number}|null} null while nothing the view settles on is shown
 */
function usageSmokeViewState() {
  const busy = /** @type {HTMLElement} */ (document.getElementById('usageView')).getAttribute('aria-busy') === 'true';
  const tiles = document.querySelector('#usageViewFigures .usage-tiles');
  if (tiles) {
    // An empty range paints its four cards in a grid marked empty, which counts no tiles.
    if (tiles.classList.contains('usage-view-empty')) return { state: busy ? 'mounting' : 'empty-range', tiles: 0 };
    return { state: busy ? 'mounting' : 'figures', tiles: tiles.children.length };
  }
  if (/** @type {HTMLElement} */ (document.getElementById('usageViewStatus')).textContent === USAGE_WAITING) return { state: 'waiting', tiles: 0 };
  const unreadable = /** @type {{kind: string}|null} */ (state.usage.unreadable);
  if (unreadable) return { state: unreadable.kind, tiles: 0 };
  if (document.querySelector('#usageViewContent .usage-view-actions')) return { state: 'no-turns', tiles: 0 };
  return null;
}
