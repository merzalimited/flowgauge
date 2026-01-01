# Frozen old-save regression fixtures

**DO NOT REGENERATE these files.** They are hand-authored payloads that pin the
*exact* on-disk schema of a save written by an older app version. A
perpetual-license desktop user opens saves written by versions they installed
months ago; these fixtures are the oracle that proves an upgrade never silently
eats that saved work.

`tests/frozen-old-save.spec.ts` injects each payload into the **real** read-back
path (`loadSnapshot` for the Dexie blobs, `loadCachedCsv` for the localStorage
cache) and asserts the dataset + settings rebuild. If a future change drops or
renames a field on the read side, the restore assertion goes red — which is the
whole point.

Because they are the regression oracle, regenerating them from current code would
defeat them (they'd silently track whatever the code does today). Edit only to
*add* a new frozen version alongside the existing ones — never to refresh one.

| File | Pins | Read path under test |
|---|---|---|
| `snapshot-csv.v1.json` | Dexie `meta`+`blobs` **CSV** snapshot (`{csv, settings, ts}`) — the full `captureSnapshotSettings()` schema | `loadSnapshot` → `parseCSVFromText` |
| `snapshot-csv.v2.json` | Dexie **CSV** snapshot saved with the old tasks switch on (`excludeTasksSubtasks: true`), holding a Task, a Sub-task and a `Task` cell padded with a trailing space | `loadSnapshot` → `parseCSVFromText`, then the old rule in `filterRow` |
| `snapshot-live.v1.json` | Dexie **live** snapshot (`{live:{rawRows, liveBoardConfig, blockedByKey}, settings, ts}`) — incl. blocked-time | `loadSnapshot` → `restoreLiveSnapshot` → `normalizeRows` |
| `cached-csv.v1.json` | The versioned `flowDash.cachedCsv.*` localStorage keys (reopen-your-last-upload) | `loadCachedCsv` |
