import { BUILTIN_DETECTORS } from '@pathguided/modulator/detectors';
import type { ToolCall, ToolResult } from './types.ts';

type Observation = {
  type: 'tool_result';
  tool: 'edit' | 'write' | 'bash';
  path?: string;
  command?: string;
};

const unchecked = BUILTIN_DETECTORS.find(d => d.name === 'edits_unchecked')!;
const rewrite = BUILTIN_DETECTORS.find(d => d.name === 'shell_rewrote_source')!;

// Only fresh native dispatches enter this per-request history. No extra workspace
// reads, project-supplied packs, or changes to tool arguments and receipts.
export class Modulator {
  private history: Observation[] = [];
  private files = new Set<string>();
  private prompted = false;
  private reminded = false;
  private pendingReminder = false;

  observe(call: ToolCall, result: ToolResult) {
    if (result.status !== 'ok') return;
    const { path, command } = call.args;
    if (call.name === 'run_command' && typeof command === 'string') {
      const event: Observation = { type: 'tool_result', tool: 'bash', command };
      if (!this.reminded && result.output.startsWith('[exit code: 0]') && rewrite.run(event).matched) {
        this.pendingReminder = true;
      }
      // A launched job is an attempt too. This detector never certifies success.
      if (this.files.size) this.history.push(event);
    } else if ((call.name === 'edit_file' || call.name === 'create_file') && typeof path === 'string') {
      this.files.add(path);
      this.history.push({ type: 'tool_result', tool: call.name === 'edit_file' ? 'edit' : 'write', path });
    }
  }

  takeReminder() {
    if (!this.pendingReminder) return;
    this.pendingReminder = false;
    this.reminded = true;
    return 'Prefer edit_file or create_file for further source changes so the user can review the diff before approval.';
  }

  needsCheck() {
    if (this.prompted || !this.files.size) return false;
    // Use the successful write set in place of Git status, including outside Git.
    return unchecked.run({
      type: 'finish', finish_status: 'attempt',
      observations: { git: { dirty: true, changed_files: [...this.files] } },
    }, { history: this.history }).matched;
  }

  requestCheck() {
    this.prompted = true;
    return 'Source changed after the last apparent check. Run a relevant check if permitted, or explain why verification is unavailable. Respect user constraints and never retry denied commands. Report failures and distinguish pending jobs from passed checks.';
  }
}
