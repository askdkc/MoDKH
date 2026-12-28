import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { resolveModel, parseModelRef, MissingKeyError, knownProviders } from '../src/model/factory.ts';
import { ToolRegistry, defaultTools } from '../src/tools/registry.ts';
import { runAgentLoop } from '../src/agent/loop.ts';
import type { AgentMessage } from '../src/agent/types.ts';

interface Chunk {
  delta: Record<string, unknown>;
  finishReason: string | null;
}

function sse(res: http.ServerResponse, chunks: Chunk[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  let i = 0;
  for (const c of chunks) {
    const body = {
      id: `chatcmpl-${i}`,
      object: 'chat.completion.chunk',
      created: 1700000000 + i,
      model: 'fake-1',
      choices: [{ index: 0, delta: c.delta, finish_reason: c.finishReason }],
    };
    res.write(`data: ${JSON.stringify(body)}\n\n`);
    i++;
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

interface RecordedRequest {
  body: Record<string, unknown>;
  url?: string;
  authorization?: string;
}

/** OpenAI互換の最小偽サーバ。1回目はツール要求、2回目は最終テキストを返す。 */
async function startFakeServer(requestedTool = { name: 'read_file', arguments: '{"path":"a.txt"}' },
  afterTool?: (body: Record<string, unknown>, res: http.ServerResponse) => void,
): Promise<{ url: string; close(): Promise<void>; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d: Buffer) => {
      raw += d.toString('utf8');
    });
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      requests.push({ body, url: req.url, authorization: req.headers.authorization });
      const messages = (body['messages'] ?? []) as { role: string }[];
      const hasToolResult = messages.some((m) => m.role === 'tool');
      if (!hasToolResult) {
        sse(res, [
          { delta: { role: 'assistant', content: 'ファ' }, finishReason: null },
          { delta: { content: 'イルを読みます' }, finishReason: null },
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_1',
                  type: 'function',
                  function: requestedTool,
                },
              ],
            },
            finishReason: null,
          },
          { delta: {}, finishReason: 'tool_calls' },
        ]);
      } else if (afterTool) {
        afterTool(body, res);
      } else {
        sse(res, [
          { delta: { role: 'assistant', content: 'hello world を確認した' }, finishReason: null },
          { delta: {}, finishReason: 'stop' },
        ]);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function chat(root: string, home: string, model: string, url: string, prompt: string) {
  const entry = process.env.MODKH_TEST_ENTRY ?? new URL('../src/index.ts', import.meta.url).pathname;
  const child = spawn(process.execPath, [entry, 'chat', '--cwd', root, '--model', model, '--base-url', url], {
    env: { ...process.env, MODKH_HOME: home, MODKH_PLAIN: '1' }, timeout: 20000,
  });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  const closed = once(child, 'close');
  child.stdin.end(prompt + '\n/exit\n');
  assert.equal((await closed)[0], 0, log);
  return log;
}

test('OpenAI互換アダプターが偽SSEサーバでストリーミング+ツール往復を完走する', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-compat-'));
  const fake = await startFakeServer();
  try {
    fs.writeFileSync(path.join(root, 'a.txt'), 'hello world\n');
    const model = resolveModel({
      provider: 'compatible',
      model: 'fake-1',
      baseUrl: fake.url,
    });
    const deltas: string[] = [];
    const executed: string[] = [];
    const messages: AgentMessage[] = [{ role: 'user', content: 'a.txt を読んで' }];
    const r = await runAgentLoop(messages, {
      model,
      registry: new ToolRegistry(defaultTools()),
      root,
      signal: new AbortController().signal,
      approval: { approve: async () => true },
      hooks: {
        onText: (d) => deltas.push(d),
        onToolResult: (tr) => executed.push(`${tr.name}:${tr.status}`),
      },
    });
    assert.equal(r.outcome, 'complete');
    assert.deepEqual(deltas, ['ファ', 'イルを読みます', 'hello world を確認した']);
    assert.deepEqual(executed, ['read_file:ok']);
    // モデル要求の2往復が実際にサーバへ届いている
    assert.equal(fake.requests.length, 2);
    const firstTools = (fake.requests[0].body['tools'] ?? []) as { function: { name: string } }[];
    assert.ok(firstTools.some((t) => t.function?.name === 'read_file'));
    const secondMessages = (fake.requests[1].body['messages'] ?? []) as { role: string }[];
    assert.ok(secondMessages.some((m) => m.role === 'tool'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    await fake.close();
  }
});

for (const [provider, keyName, baseName] of [
  ['opencode', 'OPENCODE_API_KEY', 'OPENCODE_BASE_URL'],
  ['infron', 'INFRON_API_KEY', 'INFRON_BASE_URL'],
  ['hermes', 'HERMES_API_KEY', 'HERMES_BASE_URL'],
  ['ollama', '', 'OLLAMA_BASE_URL'],
  ['ollama-cloud', 'OLLAMA_API_KEY', 'OLLAMA_CLOUD_BASE_URL'],
]) {
  test(`${provider} reaches its configured OpenAI-compatible endpoint with the exact model/key`, async () => {
    const fake = await startFakeServer();
    try {
      const env = { [baseName]: fake.url, ...(keyName ? { [keyName]: 'test-key' } : {}) };
      const model = resolveModel({ provider, model: 'org/model' }, env);
      const events = [];
      for await (const event of model.stream({ messages: [{ role: 'user', content: 'test' }], tools: [] }, new AbortController().signal)) events.push(event);
      assert.equal(fake.requests.length, 1);
      assert.equal(fake.requests[0].url, '/v1/chat/completions');
      assert.equal(fake.requests[0].body.model, 'org/model');
      assert.equal(fake.requests[0].authorization, keyName ? 'Bearer test-key' : undefined);
      assert.ok(events.some(event => event.type === 'text-delta'));
    } finally { await fake.close(); }
  });
}

test('APIキー未設定は明示エラーとなり、別の接続先へ切り替えない', () => {
  const env: NodeJS.ProcessEnv = {};
  assert.throws(
    () => resolveModel({ provider: 'openai', model: 'gpt-4o' }, env),
    (e: unknown) => e instanceof MissingKeyError && /OPENAI_API_KEY/.test((e as Error).message) && /切り替えない/.test((e as Error).message),
  );
  assert.throws(
    () => resolveModel({ provider: 'anthropic', model: 'claude-x' }, env),
    /ANTHROPIC_API_KEY/,
  );
  // キーがあれば構築できる(通信は発生しない)
  const m = resolveModel({ provider: 'openai', model: 'gpt-4o' }, { OPENAI_API_KEY: 'k' });
  assert.equal(m.id, 'openai/gpt-4o');
});

test('model 参照の解釈と対応プロバイダー', () => {
  assert.deepEqual(parseModelRef('openai/gpt-4o'), { provider: 'openai', model: 'gpt-4o' });
  assert.deepEqual(parseModelRef('openrouter/meta-llama/llama-3'), {
    provider: 'openrouter',
    model: 'meta-llama/llama-3',
  });
  assert.throws(() => parseModelRef('gpt-4o'), /provider/);
  assert.ok(knownProviders().includes('compatible'));
  assert.ok(knownProviders().includes('ollama'));
});

test('compatible に --base-url がない場合は明示エラー', () => {
  assert.throws(() => resolveModel({ provider: 'compatible', model: 'x' }, {}), /--base-url/);
});

test('image input reaches the OpenAI-compatible API as an image, not a text placeholder', async () => {
  const fake = await startFakeServer();
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==';
  try {
    const model = resolveModel({ provider: 'compatible', model: 'vision', baseUrl: fake.url });
    for await (const _event of model.stream({ messages: [{ role: 'user', content: '画像\n説明して', images: [{ mediaType: 'image/png', data }] }], tools: [] }, new AbortController().signal)) { /* consume the stream */ }
    const messages = fake.requests[0].body.messages as { role: string; content: unknown }[];
    assert.deepEqual(messages.find(m => m.role === 'user')?.content, [
      { type: 'text', text: '画像\n説明して' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } },
    ]);
  } finally { await fake.close(); }
});

for (const ext of ['png', 'jpg', 'jpeg']) test(`CLI sends a workspace ${ext} frame as PNG pixels`, async t => {
  const { default: sharp } = await import('sharp');
  const frame = 'frame.' + ext;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-render-loop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = await startFakeServer({ name: 'view_image', arguments: JSON.stringify({ path: frame }) });
  t.after(() => fake.close());
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==';
  const original = ext === 'png' ? Buffer.from(data, 'base64')
    : await sharp({ create: { width: 3, height: 2, channels: 3, background: 'red' } })
      .withMetadata({ orientation: 6 }).jpeg().toBuffer();
  fs.writeFileSync(path.join(root, frame), original);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-render-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ language: { autoInstall: false } }));
  const log = await chat(root, home, 'compatible/vision', fake.url, `3Dゲームの ${frame} を見てカメラ位置を確認して`);
  assert.equal(fake.requests.length, 2, log);
  const specs = fake.requests[0].body.tools as { function: { name: string } }[];
  assert.ok(specs.some(tool => tool.function.name === 'view_image'));
  const wire = fake.requests[1].body.messages as { role: string; content: unknown }[];
  assert.equal(wire.at(-2)?.role, 'tool');
  const content = wire.at(-1)?.content;
  assert.ok(Array.isArray(content));
  assert.equal(content[1].type, 'image_url');
  const url = content[1].image_url.url;
  assert.match(url, /^data:image\/png;base64,/);
  if (ext === 'png') assert.equal(url, 'data:image/png;base64,' + data);
  else {
    const png = sharp(Buffer.from(url.split(',')[1], 'base64'));
    const meta = await png.metadata();
    assert.deepEqual([meta.format, meta.width, meta.height], ['png', 2, 3]);
    assert.deepEqual(await png.raw().toBuffer(), await sharp(original).autoOrient().raw().toBuffer());
  }
  assert.deepEqual(fs.readFileSync(path.join(root, frame)), original);
});

test('CLI finishes the requested file after a text-only engine rejects view_image', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-image-rejection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ language: { autoInstall: false } }));
  const frame = '.modkh/browse/fixture.png';
  fs.mkdirSync(path.dirname(path.join(root, frame)), { recursive: true });
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==';
  fs.writeFileSync(path.join(root, frame), Buffer.from(data, 'base64'));
  const report = `画像は未確認です。保存先は ${frame} です。\n`;
  const fake = await startFakeServer({ name: 'view_image', arguments: JSON.stringify({ path: frame }) }, (body, res) => {
    const messages = body.messages as { role: string; tool_call_id?: string; content: unknown }[];
    if (JSON.stringify(messages).includes(data)) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { type: 'invalid_request_error',
        message: 'this Inkling-2-Mini engine does not read images yet; update Strata or attach the Vision shard' } }));
    } else if (messages.some(m => m.role === 'tool' && m.tool_call_id === 'write-report')) {
      sse(res, [{ delta: { content: '記録しました。' }, finishReason: 'stop' }]);
    } else {
      sse(res, [{ delta: { tool_calls: [{ index: 0, id: 'write-report', type: 'function', function: {
        name: 'create_file', arguments: JSON.stringify({ path: 'report.md', content: report }),
      } }] }, finishReason: 'tool_calls' }]);
    }
  });
  t.after(() => fake.close());
  const log = await chat(root, home, 'compatible/inkling-2-mini-sq-15', fake.url, `${frame} の確認結果を report.md に保存して`);
  assert.equal(fake.requests.length, 4, log);
  assert.match(log, /画像.*未確認/);
  assert.match(log, /記録しました。/);
  for (const request of fake.requests.slice(2)) {
    const messages = request.body.messages as { role: string; tool_call_id?: string; content: string }[];
    const receipts = messages.filter(m => m.role === 'tool' && m.tool_call_id === 'call_1');
    assert.deepEqual(receipts.map(m => JSON.parse(m.content)), [{ status: 'ok', output: frame }]);
    assert.ok(messages.some(m => m.role === 'user' && m.content.includes('not inspected')));
    assert.ok(!JSON.stringify(messages).includes(data));
    const tools = (request.body.tools as { function: { name: string } }[]).map(t => t.function.name);
    assert.ok(tools.includes('create_file'));
    assert.ok(!tools.includes('view_image'));
    assert.match(JSON.stringify(messages), /Do not recapture or reopen a screenshot/);
    const definitions = request.body.tools as { function: { name: string; parameters: { properties: { action?: { enum: string[] } } } } }[];
    const browse = definitions.find(t => t.function.name === 'browse');
    if (browse) {
      assert.ok(browse.function.parameters.properties.action?.enum.includes('snapshot'));
      assert.ok(!browse.function.parameters.properties.action?.enum.includes('screenshot'));
    }
  }
  assert.equal(fs.readFileSync(path.join(root, 'report.md'), 'utf8'), report);
  assert.deepEqual(fs.readFileSync(path.join(root, frame)), Buffer.from(data, 'base64'));
});

for (const stubborn of [false, true])
  test(
    'Inkling repeated Browse CLI rejection over HTTP: ' + (stubborn ? 'interrupt' : 'change approach'),
    async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-stall-'));
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-stall-bin-'));
      const previous = process.env.PATH;
      process.env.PATH = bin + path.delimiter + previous;
      t.after(() => {
        process.env.PATH = previous;
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(bin, { recursive: true, force: true });
      });
      fs.writeFileSync(path.join(root, 'index.html'), '<title>Preview</title>');
      fs.writeFileSync(
        path.join(bin, 'browse'),
        '#!/bin/sh\nif [ "$2" = "--help" ]; then echo "browse execute <code>"; exit 0; fi\necho rejected >> count\necho "browse: --timeoutMs needs a value; see \\`browse execute --help\\`" >&2\nexit 1\n',
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(root, 'preview.test.cjs'),
        "require('node:assert/strict').equal(require('node:fs').readFileSync('index.html','utf8'), '<title>Preview</title>');",
      );
      const invocation = 'browse execute --tab 932786425 --file /tmp/inkabi-test.js --timeoutMs ';
      const commands = [
        "cat > test.js <<'EOF'\nreturn 1;\nEOF\n" + invocation + '60000',
        invocation + '60000',
        'browse execute --help',
        invocation + '90000',
      ];
      const tool = (command: string) => ({ name: 'run_command', arguments: JSON.stringify({ command }) });
      const seen: string[][] = [];
      const states: { callId: string; state: string }[] = [];
      const fake = await startFakeServer(tool(commands[0]), (body, res) => {
        const results = (body.messages as { role: string; tool_call_id: string; content: string }[]).filter(
          (m) => m.role === 'tool',
        );
        seen.push(results.map((m) => m.tool_call_id));
        const n = results.length;
        if (n === 5) return sse(res, [{ delta: { content: 'Finished.' }, finishReason: 'stop' }]);
        const next =
          n < commands.length
            ? tool(commands[n])
            : stubborn || !results.at(-1)!.content.includes('not-executed')
              ? tool(invocation + '90000')
              : tool('node --test preview.test.cjs');
        sse(res, [
          {
            delta: { tool_calls: [{ index: 0, id: 'call_' + (n + 1), type: 'function', function: next }] },
            finishReason: 'tool_calls',
          },
        ]);
      });
      t.after(async () => {
        await fake.close();
      });
      const messages: AgentMessage[] = [{ role: 'user', content: 'Verify the saved preview.' }];
      const result = await runAgentLoop(messages, {
        model: resolveModel({ provider: 'compatible', model: 'inkling', baseUrl: fake.url }),
        root,
        skills: false,
        registry: new ToolRegistry(defaultTools()),
        signal: new AbortController().signal,
        approval: { approve: async () => true },
        toolRecording: {
          session: 'test',
          write(row) {
            states.push(row);
          },
        },
      });
      const attempts = fs.readFileSync(path.join(root, 'count'), 'utf8').trim().split('\n').length;
      assert.equal(attempts, 2, 'actual rejected shell executions');
      assert.equal(result.outcome, stubborn ? 'interrupted' : 'complete');
      for (const ids of seen)
        assert.deepEqual(
          ids,
          ids.map((_, i) => 'call_' + (i + 1)),
        );
      assert.deepEqual(
        states.filter((r) => r.state === 'not-executed').map((r) => r.callId),
        stubborn ? ['call_4', 'call_5'] : ['call_4'],
      );
      const last = messages.flatMap((m) => (m.role === 'tool' ? m.results : [])).at(-1)!;
      assert.equal(last.name, 'run_command');
      if (!stubborn) assert.match(last.output, /\[exit code: 0\]/);
    },
  );

test('only isolated Ollama review requests carry the response schema', async t => {
  const server = await startFakeServer();
  t.after(() => server.close());
  const model = resolveModel({ provider: 'ollama', model: 'fixture', baseUrl: server.url });
  const schema = { type: 'object', properties: { verdict: { type: 'string' } } };
  for (const ollamaResponseSchema of [schema, undefined]) {
    for await (const _ of model.stream({ messages: [{ role: 'user', content: 'task' }], tools: [], ollamaResponseSchema },
      AbortSignal.timeout(5000))) { /* drain */ }
  }
  assert.equal(server.requests[0]?.body.reasoning_effort, 'none');
  assert.deepEqual(server.requests[0]?.body.response_format,
    { type: 'json_schema', json_schema: { name: 'review', schema } });
  assert.equal(server.requests[1]?.body.response_format, undefined);
});
