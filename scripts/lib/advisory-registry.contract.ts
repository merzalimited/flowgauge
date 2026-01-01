// Compile-only calls exercise the real registry, its resolvers and the page-banner consumer.
const advisoryContractCoversEveryId: [Exclude<AdvisoryId, (typeof ADVISORIES)[number]['id']>] extends [never] ? true : false = true;
const githubHistoryCountsAreStored: [Exclude<GithubProjectHistoryCount, (typeof GITHUB_LEGACY_HISTORY_COUNTS)[number]>] extends [never] ? true : false = true;
const advisoryContractEntry = defineAdvisory({
  id: 'charset', tier: 1, slotId: 'pageCharsetBanner',
  detect: () => detectCharsetMojibake(state.rawRows),
  label: (v) => `${v.count} rows`,
  banner: (v) => ({iconSvg: html``, headline: `${v.count} rows`, bodyLines: [], detailHtml: null, primaryActions: html``}),
  afterRender: (slot: HTMLElement) => slot.querySelector('button'),
  affects: (v) => v.count > 0 ? ['throughput'] : [],
  bannerId: 'charsetBanner', stateKey: 'charsetBannerExpanded',
});
const advisoryContractBannerId: BannerId = advisoryContractEntry.bannerId;
for (const active of getActiveAdvisories()) {
  const collapsed: boolean = isNotifCollapsed(active.id);
  setNotifCollapsed(active.id, !collapsed);
  dismissNotif(active.id);
  revealAdvisories([active.id]);
  advisoryById(active.id)?.render();
  computeAdvisory(active.id);
}
restoreNotifChoices(captureNotifChoices());
getLimitationsFor(['lead-time']);
renderPageBanner(document.createElement('div'), {
  notifId: 'missing-data', bannerId: 'qualityBanner', stateKey: 'qualityBannerExpanded', iconSvg: html``, headline: '',
});

defineAdvisory({
  id: 'charset',
  // @ts-expect-error The tier is 1 or 2.
  tier: 3,
  slotId: 'pageCharsetBanner', detect: () => ({count: 1}), label: () => '', banner: () => ({iconSvg: html``, headline: ''}),
});
defineAdvisory({
  id: 'charset', tier: 1, slotId: 'pageCharsetBanner', detect: () => ({count: 1}),
  // @ts-expect-error A tray label is text.
  label: (v) => v.count,
  banner: () => ({iconSvg: html``, headline: ''}),
});
defineAdvisory({
  id: 'charset', tier: 1, slotId: 'pageCharsetBanner', detect: () => ({count: 1}), label: () => '',
  // @ts-expect-error Banner content cannot state the dismiss id; the registry derives it from id.
  banner: () => ({iconSvg: html``, headline: '', notifId: 'charset'}),
});
defineAdvisory({
  id: 'charset', tier: 1, slotId: 'pageCharsetBanner', detect: () => ({count: 1}), label: () => '',
  // @ts-expect-error Banner content cannot state the banner id; an override goes on the entry.
  banner: () => ({iconSvg: html``, headline: '', bannerId: 'charsetBanner'}),
});
defineAdvisory({
  id: 'charset', tier: 1, slotId: 'pageCharsetBanner', detect: () => ({count: 1}), label: () => '',
  // @ts-expect-error Primary actions are one markup built by html, not a list of strings.
  banner: () => ({iconSvg: html``, headline: '', primaryActions: ['<button></button>']}),
});
defineAdvisory({
  id: 'charset', tier: 1, slotId: 'pageCharsetBanner', detect: () => ({count: 1}), label: () => '',
  banner: () => ({iconSvg: html``, headline: ''}),
  // @ts-expect-error Every defineAdvisory entry starts in the bell.
  startsInline: true,
});
defineAdvisory({
  id: 'charset', tier: 1, slotId: 'pageCharsetBanner', detect: () => ({count: 1}), label: () => '',
  banner: () => ({iconSvg: html``, headline: ''}),
  // @ts-expect-error The hook receives the slot element.
  afterRender: (slot: string) => slot.trim(),
});
defineAdvisory({
  id: 'charset', tier: 1, slotId: 'pageCharsetBanner', detect: () => ({count: 1}), label: () => '',
  banner: () => ({iconSvg: html``, headline: ''}),
  // @ts-expect-error A banner id ends in Banner.
  bannerId: 'charsetNotice',
});
// @ts-expect-error The collapse resolver takes an advisory id.
isNotifCollapsed('pageCharsetBanner');
// @ts-expect-error The collapse writer takes an advisory id.
setNotifCollapsed('charsetBanner', true);
// @ts-expect-error The banner X takes an advisory id.
dismissNotif('charsetBanner');
// @ts-expect-error The reveal takes advisory ids.
revealAdvisories(['pageCharsetBanner']);
// @ts-expect-error A limited measure is one of the closed set.
getLimitationsFor(['lead']);
// @ts-expect-error The registry lookup takes an advisory id.
advisoryById('pageCharsetBanner');
// @ts-expect-error The detector accessor takes an advisory id.
computeAdvisory('charsetBanner');
// @ts-expect-error The carried choices are Sets of advisory ids.
restoreNotifChoices({expanded: ['charset'], dismissed: []});
// @ts-expect-error An active advisory names its id and label, never its slot.
getActiveAdvisories()[0].slotId;
