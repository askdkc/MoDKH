import { isDeepStrictEqual } from 'node:util';
import type { Tool, ToolCall, ToolContext, ToolResult } from '../agent/types.ts';
import { ToolError } from '../agent/types.ts';
import { listFilesTool, searchFilesTool, readFileTool } from './files.ts';
import { viewImageTool } from './view-image.ts';
import { createFileTool, editFileTool } from './edit.ts';
import { runCommandTool } from './run.ts';
import { jobTools } from './job-tools.ts';
import { webTools } from './web.ts';
import { browseTools, type BrowseTabs } from './browse.ts';
import { skillTools } from './skills.ts';
import type { JobRegistry } from './jobs.ts';

/**
 * ツール名・引数形状・宣言外の引数を検証する。
 * 各フィールドの値は個々のツールが boundary で検証する。
 */
export class ToolRegistry {
  private tools: Map<string, Tool>;
  private readonly onExecute?: () => void;

  private enforcement?: import('../policy/enforcement.ts').Enforcement;
  private actor?: import('../identity/broker.ts').Principal;
  constructor(tools: Tool[], onExecute?: () => void, enforcement?: import('../policy/enforcement.ts').Enforcement,
    actor = enforcement?.actor) {
    this.enforcement = enforcement;
    this.actor = actor;
    this.onExecute = onExecute;
    this.tools = new Map();
    for (const tool of tools) {
      if (this.tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
      this.tools.set(tool.name, tool);
    }
  }
  specs(): { name: string; description: string; parameters: Record<string, unknown> }[] {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /** Match unresolved effects conservatively. Only trusted tool code defines defaults. */
  sameOperation(a: ToolCall, b: ToolCall, ctx: ToolContext): boolean {
    if (a.name !== b.name) return false;
    const tool = this.tools.get(a.name);
    if (!tool?.operationIdentity) return isDeepStrictEqual(a.args, b.args);
    try {
      return isDeepStrictEqual(tool.operationIdentity(a.args, ctx), tool.operationIdentity(b.args, ctx));
    } catch {
      // Failure to establish a different operation cannot authorize another effect.
      return true;
    }
  }

  /**
   * モデルの要求を1件ずつ検証して実行する。
   * 未知のツール・引数不正は結果として返す(例外を握らず、モデルに観測させる)。
   * signal が abort された以降は新規実行しない(status:'not-executed')。
   */
  async executeOne(
    call: ToolCall,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const base = { callId: call.id, name: call.name };
    if (ctx.signal?.aborted) {
      ctx.executionRecord?.skipped('aborted');
      return { ...base, status: 'not-executed', output: '中断済みのため実行していない' };
    }
    const tool = this.tools.get(call.name);
    if (tool === undefined) {
      ctx.executionRecord?.skipped('preflight_rejected');
      return {
        ...base,
        status: 'error',
        output: `未知のツール名: ${call.name}(登録済み: ${[...this.tools.keys()].join(', ')})`,
      };
    }
    if (call.args === null || typeof call.args !== 'object' || Array.isArray(call.args)) {
      ctx.executionRecord?.skipped('preflight_rejected');
      return { ...base, status: 'error', output: '引数は JSON オブジェクトで渡す' };
    }
    const properties = tool.parameters.properties;
    if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
      const unknown = Object.keys(call.args).filter(key => !Object.prototype.hasOwnProperty.call(properties, key));
      if (unknown.length) {
        ctx.executionRecord?.skipped('preflight_rejected');
        return { ...base, status: 'error', output: `[INVALID_ARGS] 未知の引数: ${unknown.join(', ')}` };
      }
    }
    // Display observers must not affect whether an accepted tool runs.
    try { this.onExecute?.(); } catch { /* advisory only */ }
    try {
      const context = { ...ctx, callId: call.id };
      const output = this.enforcement && this.actor
        ? await this.enforcement.run(this.actor, tool, call, context)
        : await tool.execute(call.args, context);
      const provenance = this.enforcement?.profile && this.actor
        ? { provenance: this.enforcement.provenance(this.actor, call.name, typeof output === 'string' ? output : output.output) }
        : {};
      if (typeof output === 'string') return { ...base, ...provenance, status: 'ok', output };
      if (!output || !['ok', 'error', 'unknown', 'not-executed'].includes(output.status) || typeof output.output !== 'string') throw new Error('Invalid tool outcome');
      return { ...base, ...provenance, status: output.status, output: output.output, ...(output.image && { image: output.image }),
        ...(output.fileDigest && { fileDigest: output.fileDigest }) };
    } catch (e) {
      if (e instanceof ToolError && (e.code === 'NOT_EXECUTED' || e.code === 'DENIED')) {
        ctx.executionRecord?.skipped(e.code === 'DENIED' ? 'approval_denied' : 'preflight_rejected');
        return { ...base, status: e.code === 'DENIED' ? 'error' : 'not-executed', output: `[${e.code}] ${e.message}` };
      }
      if (ctx.signal?.aborted || (e instanceof ToolError && (e.code === 'ABORTED' || e.code === 'RESULT_UNKNOWN'))) {
        return { ...base, status: 'unknown', output: `中断により結果不明: ${(e as Error).message}` };
      }
      if (e instanceof ToolError) return { ...base, status: 'error', output: `[${e.code}] ${e.message}` };
      return { ...base, status: tool.readOnly ? 'error' : 'unknown',
        output: `内部エラー(副作用の有無は未確認): ${e instanceof Error ? e.message : String(e)}` };
    }
  }
}

/** 初版が提供する5区分のツール群(作成/編集は別ツール)。 */
export function defaultTools(tabs?: BrowseTabs): Tool[] {
  return [listFilesTool, searchFilesTool, readFileTool, viewImageTool, createFileTool, editFileTool, runCommandTool, ...browseTools(tabs), ...webTools, ...skillTools];
}

/** The same tools plus background execution, which needs a per-session job registry. */
export function defaultToolsWithJobs(jobs: JobRegistry, tabs?: BrowseTabs): Tool[] {
  return [...defaultTools(tabs), ...jobTools(jobs)];
}
