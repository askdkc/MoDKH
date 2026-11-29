import type { Model, ModelEvent, ModelRequest } from '../agent/types.ts';

// At least eight exact repetitions across a whole window. Count UTF-16 code units,
// independent of the provider's tokenizer and SSE chunk boundaries.
const shortWindow = 1024;
const longWindow = 4096;

function isPeriodic(window: string, minPeriod: number): boolean {
  for (let period = minPeriod; period <= window.length / 8; period++) {
    if (window[0] === window[period] && window.startsWith(window.slice(period))) return true;
  }
  return false;
}

class RepeatedReasoning {
  private pending = '';
  private long = '';

  push(delta: string): boolean {
    for (let offset = 0; offset < delta.length;) {
      const take = Math.min(shortWindow - this.pending.length, delta.length - offset);
      this.pending += delta.slice(offset, offset + take);
      offset += take;
      if (this.pending.length < shortWindow) continue;
      if (isPeriodic(this.pending, 1)) return true;
      this.long += this.pending;
      this.pending = '';
      if (this.long.length === longWindow) {
        if (isPeriodic(this.long, shortWindow / 8 + 1)) return true;
        this.long = '';
      }
    }
    return false;
  }
}

/** Cancel this provider request before returning a terminal event to the caller. */
export async function* streamWithReasoningGuard(model: Model, request: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelEvent> {
  const controller = new AbortController();
  let detector: RepeatedReasoning | undefined;
  let outputStarted = false;
  for await (const event of model.stream(request, AbortSignal.any([signal, controller.signal]))) {
    if (event.type === 'reasoning-delta' && !signal.aborted) {
      detector ??= new RepeatedReasoning();
      if (detector.push(event.text)) {
        controller.abort();
        yield { type: 'finish', stopReason: 'error', reasoningLoop: outputStarted ? 'after-output' : 'before-output',
          errorMessage: '推論が同じ文字列を反復したため、モデル応答を中断しました。' };
        return;
      }
    } else if (event.type === 'tool-call' || event.type === 'continuation' || (event.type === 'text-delta' && event.text.length)
      || (event.type === 'activity' && event.stage === 'tool-input')) {
      outputStarted = true;
      detector = undefined;
    }
    yield event;
  }
}
