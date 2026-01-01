// Row-selection implementations and browser effects outside the checked forecast exchange.
interface ForecastBreakdownGroup {
  key: string;
  label: string;
  color: string;
  fill: string;
  shape: string;
  glyph: string;
  rows: NormalizedIssue[];
  keys: readonly string[];
  isOther: boolean;
}
interface Window {
  __mcSimRuns?: number; __tweaksRebuild?: () => void;
  __FLOWGAUGE_WINDOW_BAR__?: string; __FLOWGAUGE_OS__?: string; __FLOWGAUGE_OMARCHY__?: unknown;
  __TAURI__: {event: {listen(event: string, handler: () => void): unknown}; core?: {invoke?: TauriInvoke; Channel?: new <T>() => LiveChannel<T>}; invoke?: TauriInvoke};
}

// Vendor and external effect boundaries; these declarations do not check their bodies. The headerless synchronous form returns string[][] rows while dynamic typing stays off.
// With header:true and dynamicTyping omitted, ordinary cells are text or absent;
// PapaParse's extra-column field remains unknown and cannot establish stored-row validity.
type PapaTextRow = RawIssueRow & Partial<Record<'Issue key'|'Issue Key'|'Key'|'Summary'|'Issue Type'|'Type'|'Status'|'Status Category'|'Resolution'|'Priority'|'Assignee'|'Reporter'|'Project key'|'Project name', string>>;
declare const Papa: {
  parse(text: string, options: {header: true, skipEmptyLines: true, transformHeader(header: string): string,
    complete(results: {data: PapaTextRow[], meta: {fields?: string[]}, errors: unknown[]}): void,
    error(error: {message: string}): void}): void;
  parse(text: string, options: {header: false; dynamicTyping?: false}): {data: string[][]};
  unparse(input: {fields: string[], data: unknown[][]}): string;
};
