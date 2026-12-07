export function tabId(value: unknown): unknown {
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
}

export function isKnownTab(tab: unknown): tab is number | string {
  return (typeof tab === 'number' && Number.isSafeInteger(tab) && tab > 0) ||
    (typeof tab === 'string' && /^[a-z][a-z0-9-]{0,127}$/.test(tab));
}

export const staleBrowseRef = '[STALE_BROWSE_REF]';

export function browseRef(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const match = /^@?(e\d+|(?:f\d+)?a\d+)$/.exec(value);
  return match?.[1];
}

export function readOnlyBrowseAction(action: unknown): boolean {
  return action === 'status' || action === 'list' || action === 'snapshot' || action === 'screenshot';
}

const coveredHint = ' Close or dismiss what covers it (for example press Escape, or click its close button), scroll, or pass force: true to send the input anyway.';

// Match diagnostics from the CLI's tab lookup, ref resolution and input checks.
// Errors from focus, input dispatch and aftermath can follow an actual input.
export function rejectedBrowseTarget(args: Record<string, unknown>, reason: string): 'tab' | 'ref' | undefined {
  if (!args) return;
  const { action } = args;
  const tab = tabId(args.tab);
  if (!isKnownTab(tab)) return;
  if (['navigate', 'reload', 'click', 'fill', 'press', 'screenshot', 'snapshot'].includes(String(action))
    && reason === `Tab ${tab} is gone (the tab was closed in the browser). Open another with navigate (without tab), or list the tabs you can use with tabs.`) return 'tab';

  if (action === 'click' && args.ref === undefined && typeof args.x === 'number' && typeof args.y === 'number'
    && reason.startsWith(`x/y (${args.x}, ${args.y}) is outside the viewport (`)
    && /^x\/y \([\d., ]+\) is outside the viewport \(\d+(?:\.\d+)?×\d+(?:\.\d+)? CSS pixels\); x\/y are viewport coordinates\. Scroll first, or click a ref$/.test(reason)) return 'ref';

  const ref = browseRef(args.ref);
  if (!ref || !['click', 'fill', 'screenshot'].includes(String(action))) return;
  if (reason === 'Snapshot refs are stale after a page change; call snapshot again'
    || reason === 'Aria snapshot refs are stale after a page change; call snapshot again'
    || reason === `Unknown snapshot ref: ${ref}`
    || reason === `Unknown snapshot ref: ${ref}; call snapshot to get current refs`
    || reason === `Snapshot ref ${ref} was captured in an iframe that has navigated or detached; call snapshot again`
    || reason === `Unknown aria snapshot ref: ${ref}; call snapshot with mode "aria" first`
    || reason === `Unknown aria snapshot ref: ${ref}; the last aria snapshot has no such ref. Call snapshot with mode "aria" again for current refs`
    || reason === `Aria ref ${ref} was captured in an iframe that is gone; call snapshot again`
    || reason === `Aria ref ${ref} no longer matches an element (the page re-rendered it); call snapshot again`) return 'ref';

  if (/^Ref (\w+) \([^\r\n]+\) is hidden \(waited \d+ ms for it to become visible\)$/.exec(reason)?.[1] === ref
    || /^ref (\w+) is stale: [^\r\n]+; call snapshot again$/.exec(reason)?.[1] === ref
    || /^Ref (\w+) \([^\r\n]+\) now matches \d+ elements, so browse can't tell which one it was; call snapshot again for fresh refs, or use a more specific selector:(?:\n  [^\r\n]*)+$/.exec(reason)?.[1] === ref
    || /^Snapshot ref (\w+) belongs to tab (\d+); call snapshot on this tab, or pass tab: \2$/.exec(reason)?.[1] === ref
    || /^Aria ref (\w+) belongs to tab \d+; call snapshot on this tab$/.exec(reason)?.[1] === ref) return 'ref';

  if (reason.startsWith('Filled ') || reason.startsWith('No field was filled;')) return;
  if (action === 'click' || action === 'fill') {
    if ((action === 'click' || /^Can't reach (?:checkbox|radio|switch)\b/.test(reason)) && args.force !== true && reason.endsWith(coveredHint)
      && /^Can't reach [^\r\n]+: <[^\r\n]+> is on top of it at \(-?\d+, -?\d+\)\.$/.test(reason.slice(0, -coveredHint.length))) return 'ref';
    if (args.force !== true && /^[^\r\n]+ (?:is (?:not visible|disabled|read-only|not editable)|keeps moving \(it is animating\)); waited \d+ ms$/.test(reason)) return 'ref';
    if (/^[^\r\n]+ has no visible box to click$/.test(reason)
      || reason.endsWith(` (${ref}) kept re-rendering or detaching from the page; take a new snapshot and retry`) && !/[\r\n]/.test(reason)) return 'ref';
  }
}
