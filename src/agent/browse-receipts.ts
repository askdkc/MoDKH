import type { ToolCall, ToolResult } from './types.ts';
import { refusedLocalNavigation, rejectedBrowseTarget, staleBrowseRef } from '../tools/browse.ts';

export function unresolvedNotice(id: string): string {
  return `前回要求(${id})が結果不明で、同一操作または別操作と確認できない。新しいIDでも再送せず状態を確認する`;
}

// Older journals recorded pre-dispatch rejections as unknown. Normalize the in-memory
// result for review and replay, keeping the original journal on disk.
export function restoreBrowseReceipt(call: ToolCall | undefined, result: ToolResult, rejected: Set<string>): ToolResult {
  if (call?.name !== 'browse' || result.name !== 'browse' || result.status !== 'unknown') return result;
  // At the legacy output limit the rest of the diagnostic may have been truncated.
  if (result.output.length >= 4096) return result;
  const reason = result.output.trim();
  if (refusedLocalNavigation(call.args, reason)) {
    rejected.add(call.id);
    return { ...result, status: 'error' };
  }
  const target = rejectedBrowseTarget(call.args, reason);
  if (target) {
    rejected.add(call.id);
    const hint = target === 'ref' ? '\nRequest a fresh snapshot before selecting a target.' : '';
    return { ...result, status: 'not-executed', output: `${staleBrowseRef} ${reason}${hint}` };
  }
  const source = /^前回要求\(([^)]+)\)/.exec(reason)?.[1];
  if (source && rejected.has(source) && reason === unresolvedNotice(source)) {
    rejected.add(call.id);
    return { ...result, status: 'not-executed' };
  }
  return result;
}
