// Cumulative-flow results checked in src/script/18a-cfd.js and src/script/16-cfd-advisory.js.
type CfdDailyBucket = {date: Date; created: number; done: number; withdrawn: number; wip: number};
type CfdDailyBuckets = CfdDailyBucket[] & {dropped?: number};
type CfdLevelBucket = {date: Date; levels: number[]};
type CfdLevelBuckets = CfdLevelBucket[] & {dropped?: number};
type CfdClosure = {at: number; band: number};
type CfdBand = {name: unknown; category: unknown; fill?: string; border?: string};
type CfdUnavailableReason = `Cumulative flow unavailable: ${string}`;
type CfdStageBands = {
  unavailable?: undefined; bands: CfdBand[]; buckets: CfdLevelBuckets; mode: 'column'|'stage'|'category';
  statusCount: number; dropped: number; closureAccounting: boolean; virtualTerminalBands: boolean;
};
type CfdStageBandsResult = CfdStageBands|{unavailable: CfdUnavailableReason};
type CfdBoardShape = {columns?: readonly ({name?: unknown; statusNames?: readonly unknown[]|null}|null|undefined)[]|null};
type CfdTooltipItem = {datasetIndex: number; dataIndex: number; parsed: {x: number; y: number}; dataset: {label?: string}};
type CfdDysfunctionBucket = Pick<CfdDailyBucket, 'date'|'created'|'wip'> & {resolved: number};
type CfdDysfunctionSignal =
  |{kind: 'wip-creep'; startWip: number; endWip: number; growth: number; days: number}
  |{kind: 'delivery-stall'; endWip: number; delivered: number; days: number};
type CfdDysfunctionResult = {signals: CfdDysfunctionSignal[]; windowDays: number};
