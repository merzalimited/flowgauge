// Consumed Dexie vendor surface; persisted reads do not establish current record validity.
interface SnapshotStoreTable {
  get(id: string): Promise<unknown>;
  count(): Promise<number>;
  delete(id: string): Promise<void>;
}
interface SnapshotMetaTable extends SnapshotStoreTable {
  put(value: CapturedSnapshotMeta): Promise<unknown>;
  bulkPut(values: LegacySnapshotMeta[]): Promise<unknown>;
  orderBy(key: 'createdAt'): {reverse(): {toArray(): Promise<unknown[]>}};
}
interface SnapshotBlobTable extends SnapshotStoreTable {
  put(value: CapturedSnapshotBlob): Promise<unknown>;
  bulkPut(values: LegacySnapshotBlob[]): Promise<unknown>;
}
interface SnapshotCauseTagsTable extends SnapshotStoreTable {
  put(value: StoredCauseTags): Promise<unknown>;
}
interface BoardCopiesTable {
  get(id: string): Promise<unknown>;
  put(value: LiveSavedPullRecord): Promise<unknown>;
  bulkDelete(ids: IDBValidKey[]): Promise<void>;
  toCollection(): {each(visit: (value: unknown, cursor: {primaryKey: IDBValidKey}) => void): Promise<void>};
  where(key: 'source'): {
    equals(value: LiveSavedPullKey): {toArray(): Promise<unknown[]>};
    anyOf(values: LiveSavedPullKey[]): {toArray(): Promise<unknown[]>; primaryKeys(): Promise<unknown[]>};
  };
}
interface BoardCopyDataTable {
  get(id: string): Promise<unknown>;
  put(value: BoardCopyData): Promise<unknown>;
  bulkDelete(ids: IDBValidKey[]): Promise<void>;
}
interface GithubContinuationsTable {
  add(value: StoredGithubContinuation): Promise<number>;
  where(key: 'targetProjectId'): {equals(value: string): {toArray(): Promise<unknown[]>}};
}
// The transaction version 5's upgrade runs in: it reaches tables by name, the livePulls table version 6 drops included.
interface SnapshotUpgradeTransaction {
  table(name: 'livePulls'|'boardCopies'|'boardCopyData'): {toArray(): Promise<unknown[]>; bulkPut(values: unknown[]): Promise<unknown>};
}
interface SnapshotDatabase {
  githubContinuations: GithubContinuationsTable;
  boardCopies: BoardCopiesTable;
  boardCopyData: BoardCopyDataTable;
  meta: SnapshotMetaTable;
  blobs: SnapshotBlobTable;
  causeTags: SnapshotCauseTagsTable;
  version(version: number): {
    stores(schema: Record<string, string|null>): {upgrade(upgrade: (tx: SnapshotUpgradeTransaction) => Promise<void>): unknown};
  };
  transaction(mode: 'rw', causeTags: SnapshotCauseTagsTable, write: () => Promise<void>): Promise<void>;
  transaction(mode: 'rw', boardCopies: BoardCopiesTable, boardCopyData: BoardCopyDataTable, write: () => Promise<void>): Promise<void>;
  transaction(mode: 'rw', meta: SnapshotMetaTable, blobs: SnapshotBlobTable, write: () => Promise<void>): Promise<void>;
}
declare const Dexie: {new(name: string): SnapshotDatabase};
