// ============================================================================
// MULTI-PROJECT BLEND ADVISORY
// ============================================================================
// The canonical "Export Excel CSV (all fields)" export can blend MANY projects
// into one file.
// Different projects usually have different workflows,
// WIP limits, and definitions of done, so pooling them into one cycle-time /
// throughput / CFD analysis misrepresents any single team — yet nothing detected
// or warned about it. This advisory flags the blend (it changes NO metric — the
// user can already narrow with the Project filter; it just makes the blend
// visible) so the picture is honestly "several boards at once," not one team.
//
// project key resolution: snapshot exports carry a "Project key" / "Project name"
// column (→ norm.project); the Jira Cloud for Sheets transition export carries NO
// project column, so we fall back to the key prefix (SCRUM-123 → SCRUM). One
// resolver keeps both paths consistent.
//
// Like the other data-shape advisories, detection reads the WHOLE dataset
// (state.rows, no date/filter window) so a narrow view can't manufacture or hide
// it, and the detector is pure → unit-testable with synthetic rows.
const MULTI_PROJECT = {
  MIN_PROJECT_ABS: 5,     // a project needs ≥5 items to count as a real board (not a stray cross-project link)
  MIN_PROJECT_FRAC: 0.01, // …and ≥1% of the dataset — together these reject a handful of linked items from another project
};

// Resolve a row's project key: the parsed Project column when present, else the
// issue-key prefix (PROJ-123 → PROJ). Returns '' when neither is available.
/** @param {NormalizedIssue|null|undefined} r */
function rowProjectKey(r) {
  if (r && r.project && String(r.project).trim()) return String(r.project).trim();
  const m = /^([A-Za-z][A-Za-z0-9]*)-\d+$/.exec(String((r && r.key) || '').trim());
  return m ? m[1] : '';
}

// Pure: given the normalized rows, return { count, projects:[{key,count}], total }
// describing a MATERIAL multi-project blend (≥2 projects each clearing both gates),
// sorted by count desc. Returns null for a single-project dataset (or one where
// only one project is material). No `state`, no DOM.
/** @param {readonly NormalizedIssue[]|null|undefined} rows */
function detectMultiProject(rows) {
  if (!rows || rows.length === 0) return null;
  const counts = new Map();
  for (const r of rows) {
    const k = rowProjectKey(r);
    if (!k) continue;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  if (counts.size < 2) return null;
  // Anchor the fraction gate to ATTRIBUTED rows (the ones we resolved a project for),
  // NOT rows.length — keyless rows (malformed keys, a stray empty PapaParse row) would
  // otherwise inflate the denominator and suppress a real blend.
  let total = 0;
  for (const c of counts.values()) total += c;
  const projects = [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  const material = projects.filter(p =>
    p.count >= MULTI_PROJECT.MIN_PROJECT_ABS && p.count / total >= MULTI_PROJECT.MIN_PROJECT_FRAC);
  if (material.length < 2) return null;
  return { count: material.length, projects: material, total };
}
