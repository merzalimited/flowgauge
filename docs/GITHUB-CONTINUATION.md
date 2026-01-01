---
description: Attach original history to a copied GitHub Project and recover from missing or invalid evidence.
---

# Copied GitHub Project history

Use **Continue copied board** when a replacement GitHub Project continues the same workflow and you hold a complete record of the original history. A copy's setup moves are not original work dates. Flowgauge combines the owner-supplied original record with genuine later moves on the replacement while keeping standard metric definitions and quality limits.

This reference owns the attachment format, preparation, provenance, and repair. Read [Copied Project history in Privacy](PRIVACY.md#copied-project-history) for storage, upload, Snapshot, and recovery promises, and [the Project integration](ARCHITECTURE.md#the-desktop-github-project-read) for the application boundary. Flowgauge cannot authenticate a private original Project through the replacement's sign-in. Confirming an attachment asserts that the record is complete, both Projects continue the same workflow, and the original stops changing at `boundaryAt`.

## Prepare the record

Preparation requires an owner-authorized read of both Projects, including archived issues and every page of native issue timelines; a replacement-only read cannot recover original history. Preserve the original Project and capture evidence before moving work. Preparing or confirming neither modifies nor deletes anything on GitHub, and no exporter is bundled.

1. **Choose a fixed boundary after replacement setup.** Capture both complete inventories and all timeline pages establishing original history and the replacement's setup prefix through `boundaryAt`. A source event at `boundaryAt` belongs to original history; a replacement event at `boundaryAt` belongs to setup.
2. **Match issues by immutable identity.** Match issues across Projects by repository ID, issue ID, and original creation time, including archived issues. Current `Status` option names and order must match across Projects (native option IDs may differ); never invent mappings for renamed, deleted, or reordered options.
3. **Emit exact Version 1 JSON.** Preserve native event IDs, timestamps, and equal-timestamp order. Complete empty lists are valid; unread or truncated lists are not. Counts reflect evidence actually read, never estimated board totals.
4. **Include only contract fields.** Exclude credentials, people, issue titles and descriptions, labels, pull request bodies, and raw GraphQL envelopes. Project `title` is displayed literally.
5. **Retain the original file** for verification and recovery, and inspect both Project identities, `boundaryAt`, and issue count before confirming.

## Version 1 attachment format

Only the exact keys below are accepted at each object. Required nullable fields must remain present as `null`; missing or extra keys are refused. Native IDs and owner names must identify the actual objects. Every timestamp must be a valid UTC calendar instant in whole-second `YYYY-MM-DDTHH:mm:ssZ` form.

| Object | Exact keys and contract |
|---|---|
| Root | `format: "flowgauge-github-continuation"`, `version: 1`, `boundaryAt`, `capturedAt`, `source`, `target`. `boundaryAt` is no later than `capturedAt`. |
| `source`, `target` | `projectId`, `ownerKind`, `owner`, `number`, `title`, `statusField`, `inventory`, `items`. `ownerKind` is `"user"` or `"organization"`; `target` must be `"organization"`. Project IDs differ. `number` is the native positive Project number; `title` is a string. |
| `statusField` | `id`, `name: "Status"`, `options`. Each option has exact keys `id` and `name`. Names are unique and nonblank; names and order match between `source` and `target`. |
| `inventory` | `totalCount`, `readCount`, `excludedCount`, `complete: true`. Nonnegative integers with `totalCount = readCount = items.length + excludedCount`. `items` holds issues only; unsupported content counts in `excludedCount`. |
| Each `items` entry | `id`, `createdAt`, `isArchived`, `status`, `issue`, `coverage`. `id` and `createdAt` describe the current native Project item and join. `isArchived` is a boolean; `status` is the current Status name or `null`. |
| `issue` | `id`, `number`, `repositoryId`, `createdAt`, `state`, `stateReason`, `closedAt`, `statusEvents`, `membershipEvents`. Identity and `createdAt` describe the immutable repository issue. `state`, `stateReason`, and `closedAt` follow the existing GitHub issue-state contract, including nullable unavailable evidence. |
| Each `statusEvents` entry | `id`, `projectId`, `createdAt`, `previousStatus`, `status`, `wasAutomated`. Status names are strings (`""` for blank); `wasAutomated` is a boolean. Keep retired historical Status names unchanged. |
| Each `membershipEvents` entry | `id`, `projectId`, `kind`, `createdAt`. `kind` is `"added"` or `"removed"`. |
| `coverage` | `totalCount`, `readCount`, `retainedCount`, `complete: true` for the item's complete native all-Project timeline query. `totalCount = readCount`; `retainedCount` equals retained `statusEvents` plus `membershipEvents` and cannot exceed `readCount`. |

### Consistency and size rules

- **Size and syntax:** Files over **25 MiB** are refused before reading or parsing; malformed JSON reports a file error.
- **Scope and uniqueness:** `source` events name only `source.projectId`; `target` events name only `target.projectId`. Issue, item, and event IDs cannot repeat.
- **Time bounds:** No event may follow `boundaryAt`. Status and `removed` events cannot predate `issue.createdAt`; joins and `added` events may (a draft card can join before its issue exists). Neither baseline current join may follow `boundaryAt`.
- **Baseline agreement:** Current `source` and `target` baseline `status` values must agree.
- **Owner-supplied completeness:** Validation checks internal consistency, not omitted events. Never substitute issue closure dates for native Done moves or synthesize moves for empty histories; complete empty histories retain ordinary added-at, added-after-close, and missing-history behavior, and retired names keep unmapped-Status limits.

## Confirm and load

1. In the desktop app's GitHub chooser, select **Continue copied board** and choose the file to preview (**Cancel** discards the draft).
2. Verify both Project identities, `boundaryAt`, and issue count, then confirm completeness, same workflow, and that the original stopped changing at `boundaryAt`.
3. Select **Load Project**.

**Load Project** checks the live replacement's native identity, inventory, Status options, and ordered setup prefix against the confirmed record (title changes alone do not alter identity). New replacement issues are accepted only if they joined after `boundaryAt`. Calculations include only currently readable issues; absent issues are not reconstructed from saved history (which stays retained), since absence alone cannot distinguish deliberate removal from access changes.

Composed history uses original events through `boundaryAt` and genuine replacement events strictly after it, excluding setup Added and Done moves. The original join remains effective until a genuine replacement remove and re-add sets a later join (existing off-board-gap rules apply). Current issue fields and archive state come from the replacement read.

Standard completion and metric availability rules still apply. An inferred Done opening before issue creation is never a delivery date: Flowgauge picks the earliest later non-Done-to-Done move at or after creation, else a usable completed-issue close date at or after creation. Without either, completion and Lead Time stay unavailable, the item is excluded from Throughput and forecasts, and the notification names the item and next action. This derived choice is recomputed on Snapshot restore without changing saved history or attachment bytes; see [Project completion selection](ARCHITECTURE.md#the-desktop-github-project-read).

The Project disclosure names both Projects, `boundaryAt`, owner-supplied provenance, retained original/later move counts, and the replacement read's foreign-event count. Continued history never turns unknown or empty evidence into recorded work.

Confirming a revised attachment creates a new revision rather than overwriting an earlier one. Loading a Snapshot reconstructs its own captured evidence without replacing the latest confirmed revision; **Load Project** returns to live replacement evidence. A restored attachment can support that read when no stored revision exists, but never silently overrides a corrupt stored revision. See [Privacy](PRIVACY.md#copied-project-history).

## Refusal and repair

A refused import or read keeps the previous dataset intact, displays the cause and next action, and commits no partial history or substitute completion date. Broken pages, native read failures, and inventories with no supported issues each refuse visibly and preserve the previous dataset.

| Cause | Repair |
|---|---|
| Malformed JSON, extra/missing keys, wrong types, invalid timestamps, or contradictory counts | Rebuild the file from preserved native captures in the exact Version 1 format above. |
| Incomplete inventory or timeline, changed setup prefix, or incompatible Status options | Reconcile both Projects and prepare a fresh complete record; workflow-stage edits cannot repair captured evidence. |
| Replacement Status changed without a recorded move | Load again once the timeline is available, or attach a fresh reconciled record; never clear the quality flag or substitute issue closure for the original Done move. |
| Local storage write failed | Keep the original file, fix the device storage issue, and confirm again; a failed write never confirms a revision. |
| Stored revision unreadable or corrupt | Recover the preserved file or saved evidence and fix storage before loading again; damaged revisions are never silently ignored. |
| Snapshot evidence missing, corrupt, or disagrees with rows | Open an intact saved record or load the Project with valid continuation evidence; damaged Snapshots never replace the current dataset. |
| GitHub read failed or later action superseded a pending load | Resolve the GitHub error or keep the later action's dataset, then load again if needed. |
