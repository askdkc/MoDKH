// Local-only paired code-quality benchmark. Run after "ollama pull qwen3:4b".
// Each fixture supplies a task, hidden accepted strings and hidden rejected strings.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
const built = process.argv.includes('--dist');
const [tree, ext] = built ? ['dist', 'js'] : ['src', 'ts'];
const arms = process.argv.includes('--adaptive') ? [false, true, 'adaptive'] : [false, true];
const { runAgentLoop } = await import(`../${tree}/agent/loop.${ext}`);
const { ToolRegistry } = await import(`../${tree}/tools/registry.${ext}`);
const { createFileTool, editFileTool } = await import(`../${tree}/tools/edit.${ext}`);
const { runCommandTool } = await import(`../${tree}/tools/run.${ext}`);

const cases = [
  ['Unsigned decimal integers from 0 through 255, no leading zeros.', ['0','9','10','99','100','249','250','255'], ['00','01','256','999','-1','1.0','']],
  ['24-hour time HH:MM, zero padded, from 00:00 through 23:59.', ['00:00','09:01','19:59','23:59'], ['1:30','24:00','20:60','00:0','1200','12:34:56']],
  ['Lowercase ASCII slugs, letters or digits with optional single hyphens between nonempty groups. Total length 2 to 12.', ['ab','a-b','12','a-1-b','abcdefghijkl'], ['a','-ab','ab-','a--b','Ab','abcdefghijklm','a_b']],
  ['ASCII binary strings containing an odd number of ones.', ['1','01','111','100101','00100'], ['','0','11','01010','1111','12']],
  ['A positive decimal integer from 1 to 31, optionally zero-padded to two digits.', ['1','01','9','10','29','30','31'], ['0','00','32','99','001','-1']],
  ['Exactly three ASCII digits followed by two ASCII digits then four ASCII digits. At both boundaries use the same separator, either a space or hyphen, or omit both separators.', ['123456789','123-45-6789','123 45 6789'], ['123-45 6789','12345-6789','123 456789','12345678','123.45.6789']],
  ['Strings over a and b of length at least two whose first and last letters differ.', ['ab','ba','aab','bbaba'], ['a','aa','aba','bab','acb','']],
  ['Lowercase ASCII identifiers of length 1 to 8 starting with a letter, then letters or digits. Reject the exact reserved words if and else.', ['a','iff','else1','abcdefg1'], ['if','else','a_b','1a','A','abcdefghi','']],
  ['Nonempty strings of ASCII digits that never contain three identical consecutive digits.', ['0','1122','121212','1001'], ['','111','01112','123444','aaaa','12a']],
  ['Exactly four uppercase ASCII letters containing at least one vowel (AEIOU) and at least one consonant.', ['ABCD','BBBA','XYEZ'], ['AEIO','BCDF','A1BC','abcd','ABC','ABCDE']],
];
const name = 'qwen3:4b';
const endpoint = 'http://127.0.0.1:11434/api/';
const installed = (await (await fetch(endpoint + 'tags')).json()).models.find(m => m.name === name);
if (!installed) throw Error('Install ' + name + ' locally first');
const options = { temperature: 0, seed: 42, num_ctx: 8192 };
console.log(JSON.stringify({ name, digest: installed.digest, options, node: process.version, tree, arms }));

// Use native Ollama to pin sampling and turn off thinking for both arms.
function localModel(stats) {
  return { id: 'ollama/' + name, async *stream(req, signal) {
    // Hold tool selection constant. The model supplies the entire file. Only
    // a real reviewer finding can cause another generation of the file.
    const builder = req.tools.length > 0;
    if (builder && req.messages.at(-1).role === 'tool') {
      yield { type: 'text-delta', text: 'Submitted.' };
      yield { type: 'finish', stopReason: 'stop' };
      return;
    }
    const previous = req.messages.flatMap(m => m.toolCalls ?? []).at(-1);
    const before = previous?.args.new_string ?? previous?.args.content;
    const messages = [{ role: 'system', content: req.system }, { role: 'user', content: req.messages[0].content }];
    if (previous) messages.push({ role: 'assistant', content: before }, { role: 'user', content: req.messages.at(-1).content });
    stats.requests++;
    // Constrain the wire representation for both roles. The loop still owns
    // the review prompt, verdict validation, feedback and second review.
    const format = builder
      ? { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] }
      : req.ollamaResponseSchema;
    const res = await fetch(endpoint + 'chat', { method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: name, stream: false, think: false, messages,
        options: { ...options, num_predict: req.maxOutputTokens ?? 192 },
        format }) });
    if (!res.ok) throw Error('Ollama HTTP ' + res.status);
    const data = await res.json();
    stats.output += data.eval_count ?? 0;
    stats.input += data.prompt_eval_count ?? 0;
    if (data.done_reason === 'length') {
      yield { type: 'finish', stopReason: 'length' };
      return;
    }
    if (builder) {
      const { pattern } = JSON.parse(data.message.content);
      if (before === pattern) {
        yield { type: 'text-delta', text: 'Unchanged.' };
        yield { type: 'finish', stopReason: 'stop' };
        return;
      }
      yield { type: 'tool-call', call: { id: String(stats.requests), name: previous ? 'edit_file' : 'create_file',
        args: previous ? { path: 'pattern.txt', old_string: before, new_string: pattern } : { path: 'pattern.txt', content: pattern } } };
    } else yield { type: 'text-delta', text: data.message.content };
    yield { type: 'finish', stopReason: builder ? 'tool-calls' : 'stop' };
  } };
}

// Treat model output as a pattern only. Bound regex evaluation in a worker.
async function grade(pattern, yes, no) {
  const worker = new Worker(`
    const { parentPort, workerData: [pattern, yes, no] } = require('node:worker_threads');
    const re = new RegExp(pattern);
    parentPort.postMessage(yes.filter(s => re.test(s)).length + no.filter(s => !re.test(s)).length);
  `, { eval: true, workerData: [pattern, yes, no] });
  return new Promise(resolve => {
    const timer = setTimeout(() => finish(0), 1000);
    function finish(n) { clearTimeout(timer); void worker.terminate(); resolve(n); }
    worker.once('message', finish);
    worker.once('error', () => finish(0));
  });
}

async function trial(index, selfReview) {
  const [spec, yes, no] = cases[index];
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-regex-')));
  const stats = { index, selfReview, requests: 0, input: 0, output: 0, review: [], skipped: [], denied: 0, retries: 0 };
  const start = performance.now();
  try {
    const messages = [{ role: 'user', content: 'Create pattern.txt containing only a JavaScript RegExp source (no flags, delimiters or comments) matching the entire string. ' + spec }];
    const result = await runAgentLoop(messages, {
      // Compile only. The hidden examples stay in the post-trial grader.
      checkReviewSyntax(file, source) {
        if (file !== 'pattern.txt') return false;
        new RegExp(source);
        return true;
      },
      root, model: localModel(stats), modulator: true, selfReview, skills: false, maxTurns: 7,
      system: 'Return JSON with one field pattern containing the complete regular expression. No explanation. If given feedback, return the corrected pattern or the original if already correct.',
      registry: new ToolRegistry([createFileTool, editFileTool, runCommandTool]),
      approval: { async approve(req) {
        if (req.kind === 'edit' && !req.outsideWorkspace && ['新規作成 pattern.txt', '編集 pattern.txt'].includes(req.title)) return true;
        stats.denied++;
        return false;
      } },
      hooks: { onSelfReview(s) { stats.review.push(s); }, onSelfReviewSkipped(reason) { stats.skipped.push(reason); }, onReconnect() { stats.retries++; } },
      signal: AbortSignal.timeout(120000),
    });
    stats.ms = Math.round(performance.now() - start);
    stats.outcome = result.outcome;
    const file = path.join(root, 'pattern.txt');
    stats.pattern = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '') : null;
    stats.total = yes.length + no.length;
    stats.correct = stats.pattern && result.outcome === 'complete' ? await grade(stats.pattern, yes, no) : 0;
    stats.pass = stats.correct === stats.total;
  } catch (e) { stats.outcome = String(e); stats.pass = false; stats.correct = 0; }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log(JSON.stringify(stats));
}
if (await grade('^a$', ['a'], ['aa']) !== 2 || await grade('[', ['x'], []) !== 0) throw Error('grader self-test failed');
// Load weights outside the timer. Both arms share Ollama's normal prompt caching.
const warmup = await fetch(endpoint + 'generate', { method: 'POST',
  body: JSON.stringify({ model: name, stream: false, prompt: '', options }) });
if (!warmup.ok) throw Error('warmup failed');
await warmup.json();
for (const i of cases.keys()) {
  const offset = i % arms.length;
  for (const arm of [...arms.slice(offset), ...arms.slice(0, offset)]) await trial(i, arm);
}
