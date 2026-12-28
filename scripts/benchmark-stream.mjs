// Run via benchmark-stream.py. Only the terminal implementation varies.
import { PerformanceObserver, performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { TerminalUI } from '../src/cli/terminal.ts';

assert(process.stdin.isTTY && process.stdout.isTTY);
const now = () => Number(process.hrtime.bigint()) / 1e6;
const ui = new TerminalUI('/workspace');
ui.write('▶ You: stream\n', 'user');
ui.beginFollowups(() => null);
const gc = [], renders = [], arrivals = [];
const observer = new PerformanceObserver(list => {
  for (const entry of list.getEntries()) gc.push([entry.startTime, entry.duration]);
});
observer.observe({entryTypes: ['gc']});
const render = ui.render;
ui.render = () => {
  const start = now();
  render();
  renders.push(now() - start);
};
const stop = () => { ui.flushAnswer?.(); ui.write('\nSTOP\n'); };
process.once('SIGINT', stop);
const mode = process.argv[2];
if (mode !== 'stream') {
  ui.write('head', 'answer');
  ui.write('途中', 'answer');
  ui.write('tail', 'answer');
  if (mode === 'cancel') {
    await new Promise(resolve => process.once('SIGINT', resolve));
    await sleep(70);
  }
  if (mode === 'finish') { ui.flushAnswer?.(); ui.write('\nDONE\n'); }
  ui.close();
} else {
  for (let i=0; i<160; i++) ui.write('予熱\n', 'answer');
  ui.write('READY\n');
  await sleep(60);
  renders.length = 0;
  const cpu = process.cpuUsage(), from = performance.now(), start = now();
  for (let burst=0; burst<512; burst++) {
    const due = start + burst*8;
    while (now() < due) await sleep(Math.max(1, due-now()));
    if (burst%16 === 0) {
      ui.flushAnswer?.();
      ui.setActivity('モデル応答を待機中');
    }
    for (let j=0; j<8; j++) {
      const i = burst*8+j;
      const body = ['日本語', ' **bold** ', ' `code` ', '文字'][burst%4];
      const text = 'd'+String(i).padStart(4,'0')+body+(j%4===3 ? '\n' : '');
      arrivals.push(now());
      ui.setReasoning(null);
      ui.setActivity('モデル応答を受信中… Ctrl+Cで中止');
      ui.write(text, 'answer');
    }
    if (burst%16 === 15) {
      ui.flushAnswer?.();
      ui.write('完了\n');
    }
  }
  await sleep(25);
  const usage = process.cpuUsage(cpu), to = performance.now();
  ui.close();
  await sleep(20);
  observer.disconnect();
  writeFileSync(process.argv[3], JSON.stringify({
    arrivals, renders, cpu:(usage.user+usage.system)/1000, elapsed:to-from,
    gc:gc.filter(([at]) => at>=from && at<to).map(([,ms])=>ms)
  }));
}
