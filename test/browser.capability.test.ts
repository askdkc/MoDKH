import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolRegistry, defaultTools } from '../src/tools/registry.ts';

test('command-capable agents discover installed browse without requiring a local playwright package', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-'));
  const previous = process.env.PATH;
  try {
    process.env.PATH = dir;
    const file = path.join(dir, process.platform === 'win32' ? 'browse.exe' : 'browse');
    fs.writeFileSync(file, 'not executed during discovery', { mode: 0o755 });
    const description = new ToolRegistry(defaultTools()).specs().find(t => t.name === 'run_command')!.description;
    assert.match(description, /browse status --json/);
    assert.match(description, /browse execute/);
    assert.match(description, /Playwright.*不要/);
    assert.match(description, /接続.*未確認/);
    fs.rmSync(file);
    const missing = new ToolRegistry(defaultTools()).specs().find(t => t.name === 'run_command')!.description;
    assert.doesNotMatch(missing, /browse CLI.*検出/);
  } finally {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installed browse runs structured actions without command approval', { skip: process.platform === 'win32' }, async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-bin-'));
  const previous = process.env.PATH;
  try {
    fs.writeFileSync(path.join(bin, 'browse'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    process.env.PATH = bin;
    const registry = new ToolRegistry(defaultTools());
    const ctx = { root: process.cwd(), approval: { approve: async () => assert.fail('unexpected prompt') } };
    const run = (args: Record<string, unknown>) => registry.executeOne({ id: '1', name: 'browse', args }, ctx);
    const text = 'a; $(echo not-a-shell)';
    const result = await run({ action: 'fill', tab: '12', ref: 'e1', text });
    assert.equal(result.status, 'ok');
    assert.equal(result.output, `fill\n--json\n${JSON.stringify({ tab: 12, ref: 'e1', value: text })}\n`);
    const frame = await run({ action: 'fill', tab: 12, ref: 'f2a3', text: 'inside' });
    assert.equal(frame.status, 'ok');
    assert.deepEqual(JSON.parse(frame.output.split('\n')[2]!), { tab: 12, ref: 'f2a3', value: 'inside' });
    const area = await run({ action: 'screenshot', tab: 12, ref: 'not-a-ref' });
    assert.match(area.output, /INVALID_ARGS/);
    const aria = await run({ action: 'snapshot', tab: 12, mode: 'aria' });
    assert.match(aria.output, /"mode":"aria"/);
    const key = await run({ action: 'press', tab: 12, key: 'Escape' });
    assert.match(key.output, /"key":"Escape"/);
    assert.equal((await run({ action: 'press', tab: 12, key: 'Escape', ref: 'e1' })).status, 'error');
    const ordinary = await run({ action: 'click', tab: 12, ref: 'e2' });
    assert.equal(ordinary.output, `click\n--json\n${JSON.stringify({ tab: 12, ref: 'e2' })}\n`);
    const moving = await run({ action: 'click', tab: 12, ref: 'e2', force: true });
    assert.equal(moving.output, `click\n--json\n${JSON.stringify({ tab: 12, ref: 'e2', force: true })}\n`);
    const point = await run({ action: 'click', tab: '12', x: 0, y: 25.5 });
    assert.equal(point.status, 'ok');
    assert.deepEqual(JSON.parse(point.output.split('\n')[2]!), { tab: 12, x: 0, y: 25.5 });
    for (const args of [
      { x: 1 }, { x: 0, y: -1 }, { x: '1', y: 2 }, { x: Infinity, y: 2 },
      { ref: 'e2', x: 1, y: 2 }, { action: 'snapshot', x: 1, y: 2 },
    ]) {
      const invalid = await run({ action: 'click', tab: 12, ...args });
      assert.equal(invalid.status, 'error');
      assert.match(invalid.output, /INVALID_ARGS/);
    }
    assert.equal((await run({ action: 'execute' })).status, 'error');
    const local = await run({ action: 'navigate', url: 'file:///etc/passwd' });
    assert.equal(local.status, 'error');
    assert.match(local.output, /HTTP.*127\.0\.0\.1/i);
  } finally {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test('browse reports its running state to the pane while the CLI call is in flight', { skip: process.platform === 'win32' }, async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-watch-'));
  const previous = process.env.PATH;
  try {
    // Sleep keeps the call in flight so the observer can see the running state.
    fs.writeFileSync(path.join(bin, 'browse'), '#!/bin/sh\nsleep 0.2\nprintf "done\\n"\n', { mode: 0o755 });
    process.env.PATH = bin;
    const { browseTools, watchBrowseActivity, browseActiveCalls } = await import('../src/tools/browse.ts');
    const observed: boolean[] = [];
    const stop = watchBrowseActivity(active => observed.push(active));
    assert.deepEqual(observed, [false], 'the observer learns the current state immediately');
    const registry = new ToolRegistry(browseTools());
    const ctx = { root: process.cwd(), approval: { approve: async () => true } };
    const running = registry.executeOne({ id: '1', name: 'browse', args: { action: 'status' } }, ctx);
    assert.equal(browseActiveCalls(), 1, 'a call in flight counts as active');
    assert.equal((await running).status, 'ok');
    assert.equal(browseActiveCalls(), 0, 'the count returns to zero when the call ends');
    stop();
    assert.deepEqual(observed, [false, true, false]);
    watchBrowseActivity(active => observed.push(active))();
  } finally {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test('an unknown ref reports both the rejection and a failed snapshot refresh', { skip: process.platform === 'win32' }, async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-stdout-error-'));
  const previous = process.env.PATH;
  try {
    // browse reports failures on stdout with a nonzero exit code.
    fs.writeFileSync(path.join(bin, 'browse'), '#!/bin/sh\nif [ "$1" = snapshot ]; then echo "tab closed"; else echo "Unknown snapshot ref: e11"; fi\nexit 1\n', { mode: 0o755 });
    process.env.PATH = bin;
    const { browseTools } = await import('../src/tools/browse.ts');
    const result = await new ToolRegistry(browseTools()).executeOne(
      { id: '1', name: 'browse', args: { action: 'click', tab: 12, ref: 'e11' } },
      { root: process.cwd(), approval: { approve: async () => true } });
    assert.equal(result.status, 'not-executed');
    assert.match(result.output, /Unknown snapshot ref: e11/);
    assert.match(result.output, /Refresh failed[\s\S]*tab closed/);
  } finally {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test('navigate reuses the given tab instead of opening another one', { skip: process.platform === 'win32' }, async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-navigate-'));
  const previous = process.env.PATH;
  try {
    fs.writeFileSync(path.join(bin, 'browse'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    process.env.PATH = bin;
    const { browseTools } = await import('../src/tools/browse.ts');
    const registry = new ToolRegistry(browseTools());
    const ctx = { root: process.cwd(), approval: { approve: async () => assert.fail('unexpected prompt') } };
    const moved = await registry.executeOne({ id: '1', name: 'browse', args: { action: 'navigate', url: 'https://example.com', tab: 12 } }, ctx);
    assert.equal(moved.output, `navigate\n--json\n${JSON.stringify({ url: 'https://example.com', tab: 12 })}\n`);
    const reload = await registry.executeOne({ id: 'reload', name: 'browse', args: { action: 'reload', tab: '12' } }, ctx);
    assert.equal(reload.output, `navigate\n--json\n${JSON.stringify({ action: 'reload', tab: 12, ignoreCache: true })}\n`);
    const invalid = await registry.executeOne({ id: 'invalid', name: 'browse', args: { action: 'reload' } }, ctx);
    assert.equal(invalid.status, 'error');
    const visible = await registry.executeOne({ id: 'visible', name: 'browse', args: { action: 'navigate', url: 'https://example.com/', keepVisible: true } }, ctx);
    assert.match(visible.output, /"keepVisible":true/);
    const opened = await registry.executeOne({ id: '2', name: 'browse', args: { action: 'navigate', url: 'https://example.com' } }, ctx);
    assert.match(opened.output, /"url":"https:\/\/example\.com"/);
    assert.doesNotMatch(opened.output, /"tab"/, 'without tab the CLI opens a new tab');
  } finally {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test('a screenshot attaches pixels without leaving a file or returning a scratch path', { skip: process.platform === 'win32' }, async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-shot-'));
  const previous = process.env.PATH;
  // 1x1 PNG, written wherever --output points.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
  try {
    fs.writeFileSync(path.join(bin, 'browse'), `#!/bin/sh
for last; do :; done
printf %s "$last" > "${bin}/destination"
printf '%s\\n' "$last"
printf %s '${png}' | base64 -d > "$last"
printf '{"width":1,"height":1,"format":"png"}\\n'
`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${previous ?? ''}`;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-root-'));
    try {
      const { browseTools } = await import('../src/tools/browse.ts');
      const result = await new ToolRegistry(browseTools()).executeOne(
        { id: '1', name: 'browse', args: { action: 'screenshot', tab: 12 } },
        { root, approval: { approve: async () => true } });
      assert.equal(result.status, 'ok');
      assert.equal(result.image?.mediaType, 'image/png', 'the model must receive the pixels, not just a path');
      const destination = fs.readFileSync(path.join(bin, 'destination'), 'utf8');
      assert.deepEqual(fs.readdirSync(root), []);
      assert.equal(fs.existsSync(destination), false);
      assert.ok(!result.output.includes(destination));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  } finally {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test('a failed screenshot never attaches the previous capture', { skip: process.platform === 'win32' }, async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-shot-fail-'));
  const previous = process.env.PATH;
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-shot-fail-root-'));
  const saved = path.join(root, '.modkh', 'browse', '12.png');
  try {
    fs.mkdirSync(path.dirname(saved), { recursive: true });
    fs.writeFileSync(saved, Buffer.from(png, 'base64'));
    fs.writeFileSync(path.join(bin, 'browse'), '#!/bin/sh\necho "Tab 12 is gone"\nexit 1\n', { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${previous ?? ''}`;
    const { browseTools } = await import('../src/tools/browse.ts');
    const result = await new ToolRegistry(browseTools()).executeOne(
      { id: '1', name: 'browse', args: { action: 'screenshot', tab: 12 } },
      { root, approval: { approve: async () => true } });
    assert.equal(result.image, undefined, 'an old file must not stand in for a failed capture');
    assert.match(result.output, /Tab 12 is gone/);
    assert.equal(result.status, 'error', 'a failed capture has no unknown effect');
  } finally {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('list only shows the tabs this session opened', { skip: process.platform === 'win32' }, async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-list-'));
  const previous = process.env.PATH;
  try {
    fs.writeFileSync(path.join(bin, 'browse'), `#!${process.execPath}
const [op,,json] = process.argv.slice(2);
console.log(op === 'tabs' && JSON.parse(json).action === 'new' ? '{"tab":12}' : json);
`, { mode: 0o755 });
    process.env.PATH = bin;
    const { browseTools, BrowseTabs } = await import('../src/tools/browse.ts');
    const registry = new ToolRegistry(browseTools(new BrowseTabs()));
    const ctx = { root: process.cwd(), approval: { approve: async () => true } };
    const early = await registry.executeOne({ id: '1', name: 'browse', args: { action: 'list' } }, ctx);
    assert.equal(early.status, 'ok');
    assert.deepEqual(JSON.parse(early.output).tabs, []);
    const opened = await registry.executeOne({ id: '2', name: 'browse', args: { action: 'navigate', url: 'https://example.com' } }, ctx);
    assert.equal(opened.status, 'ok');
    const listed = await registry.executeOne({ id: '3', name: 'browse', args: { action: 'list' } }, ctx);
    assert.equal(listed.status, 'ok');
    assert.match(listed.output, /"action":"list","group":"modkh-/);
  } finally {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test('a failing browse call still clears the running state', { skip: process.platform === 'win32' }, async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-fail-'));
  const previous = process.env.PATH;
  try {
    fs.writeFileSync(path.join(bin, 'browse'), '#!/bin/sh\necho "relay unreachable" >&2\nexit 3\n', { mode: 0o755 });
    process.env.PATH = bin;
    const { browseTools, browseActiveCalls } = await import('../src/tools/browse.ts');
    const registry = new ToolRegistry(browseTools());
    const result = await registry.executeOne({ id: '1', name: 'browse', args: { action: 'snapshot', tab: 1 } },
      { root: process.cwd(), approval: { approve: async () => true } });
    assert.equal(result.status, 'error', 'a failed snapshot is reported as error');
    assert.match(result.output, /relay unreachable/);
    assert.equal(browseActiveCalls(), 0, 'the running state is cleared on failure');
  } finally {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test('non-executable files named browse are not advertised as an installed browser tool', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-mode-'));
  const previous = process.env.PATH;
  try {
    process.env.PATH = dir;
    fs.writeFileSync(path.join(dir, 'browse'), '', { mode: 0o644 });
    assert.doesNotMatch(new ToolRegistry(defaultTools()).specs().find(t => t.name === 'run_command')!.description, /browse CLI.*検出/);
  } finally {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('local navigation waits for HTTP headers before invoking Browse, and a stopped server leaves navigation unattempted', async t => {
  const { createServer } = await import('node:http');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-ready-'));
  const previous = process.env.PATH;
  const marker = path.join(bin, 'opened');
  fs.writeFileSync(path.join(bin, 'browse'), '#!/bin/sh\necho opened >> "' + marker + '"\n', { mode: 0o755 });
  process.env.PATH = bin;
  t.after(() => { process.env.PATH = previous; fs.rmSync(bin, { recursive: true, force: true }); });
  const methods: string[] = [];
  const server = createServer((req, res) => {
    methods.push(req.method!);
    setTimeout(() => res.end(), 75);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port + '/';
  const registry = new ToolRegistry(defaultTools());
  const open = () => registry.executeOne({ id: 'nav', name: 'browse', args: { action: 'navigate', url } },
    { root: process.cwd(), approval: { approve: async () => true } });
  assert.equal((await open()).status, 'ok');
  assert.deepEqual(methods, ['HEAD']);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'opened\n');
  await new Promise<void>(resolve => server.close(() => resolve()));
  assert.equal((await open()).status, 'not-executed');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'opened\n');
});

// Only the effect-bearing parts of Browse's arguments identify an uncertain input.
test('unknown Browse actions bind to the normalized CLI input', async t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-identity-'));
  const previous = process.env.PATH;
  fs.writeFileSync(path.join(bin, 'browse'), '', { mode: 0o755 });
  process.env.PATH = bin;
  t.after(() => { process.env.PATH = previous; fs.rmSync(bin, { recursive: true, force: true }); });
  const registry = new ToolRegistry(defaultTools());
  const call = (args: Record<string, unknown>) => ({ name: 'browse', id: 'id', args });
  const ctx = { root: bin, approval: { approve: async () => false } };
  for (const args of [{ action: 'fill', ref: 'e3', text: 'x' }, { action: 'reload' }, { action: 'press', key: 'Enter' }]) {
    assert.ok(registry.sameOperation(call({ ...args, tab: 12 }), call({ ...args, tab: '12' }), ctx));
  }
  const nav = { action: 'navigate', url: 'https://example.com/' };
  assert.ok(registry.sameOperation(call(nav), call({ ...nav, keepVisible: false }), ctx));
  assert.ok(registry.sameOperation(call(nav), call({ ...nav, url: 'https://example.com', keepVisible: true }), ctx));
  assert.ok(!registry.sameOperation(call(nav), call({ ...nav, tab: 12 }), ctx));
});

test('an attachment failure never receives the URL and leaves a managed preview free to continue', async t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-attach-'));
  const previous = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => { process.env.PATH = previous; fs.rmSync(bin, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(bin, 'browse'), `#!${process.execPath}
const fs = require('node:fs'), [op,,json] = process.argv.slice(2);
const args = JSON.parse(json);
fs.appendFileSync(${JSON.stringify(path.join(bin, 'calls'))}, JSON.stringify([op,args])+'\\n');
if (op === 'tabs' && args.action === 'new' && !fs.existsSync(${JSON.stringify(path.join(bin, 'attached'))})) {
  fs.writeFileSync(${JSON.stringify(path.join(bin, 'attached'))}, 'yes');
  console.error('unknown attachment diagnostic'); process.exit(1);
}
console.log(JSON.stringify({tab:42}));
`, { mode: 0o755 });
  const { BrowseTabs, browseTools } = await import('../src/tools/browse.ts');
  const registry = new ToolRegistry(browseTools(new BrowseTabs()));
  const ctx = { root: process.cwd(), approval: { approve: async () => true } };
  const open = () => registry.executeOne({ id: 'nav', name: 'browse', args: { action: 'navigate', url: 'https://example.com', keepVisible: true } }, ctx);
  const failed = await open();
  assert.equal(failed.status, 'not-executed');
  assert.match(failed.output, /unknown attachment diagnostic/);
  assert.equal((await open()).status, 'ok');
  const calls = fs.readFileSync(path.join(bin, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.map(row => row[0]), ['tabs', 'tabs', 'navigate']);
  assert.equal(calls[0][1].url, undefined);
  assert.equal(calls[1][1].keepVisible, true);
  assert.match(calls[1][1].group, /^modkh-/);
  assert.deepEqual(calls[2][1], {url: 'https://example.com', tab: 42});
});
