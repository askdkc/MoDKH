import { randomUUID } from 'node:crypto';
import { findSecret } from './secrets.ts';
import { McpStdioClient, McpRequestError, type McpOptions } from './mcp.ts';

export interface MemoryPolicy {
  binding?: { version: string; digest: string; read: true };
  globalRead: boolean;
  globalWrite: boolean;
  projects: { id: string; name: string; read: boolean }[];
  raw: string;
}

export interface CaptureProposal {
  /** Set only for a preference entered by the human via /memory save. */
  subject?: string;
  title: string;
  body: string;
}

/** unknownは送信済み・結果不明。保存の自動再送をしてはいけない。 */
export type CaptureOutcome = 'saved' | 'declined' | 'unavailable' | 'unknown';
export type KiokukoMemoryOptions = McpOptions;

export interface KiokukoMemory {
  /** memory_policy の取得。接続不能や無効は null(コーディングは続く)。 */
  policy(signal?: AbortSignal): Promise<MemoryPolicy | null>;
  /** policy が読み取りを許可したグローバル／プロジェクトだけを検索する。 */
  recall(query: string, projectId?: string, signal?: AbortSignal): Promise<string | null>;
  /** 表示した提案そのものが承認され、Stopされていない場合だけ保存を送信する。 */
  captureIfApproved(
    proposal: CaptureProposal,
    confirm: (display: string) => Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<CaptureOutcome>;
  close(): Promise<void>;
}

const DEFAULT_COMMAND = 'kiokuko';
const DEFAULT_ARGS = ['mcp', '--profile', 'chatgpt-memory'];

function disabled(): KiokukoMemory {
  return {
    async policy() { return null; },
    async recall() { return null; },
    async captureIfApproved() { return 'declined'; },
    async close() {},
  };
}

/**
 * Kiokuko 本体メモリへの接続。既定は無効。
 * 補助機能の障害は本作業へthrowせず、利用不可と保存結果不明を区別する。
 */
export function openKiokukoMemory(
  enabled: boolean,
  options?: Partial<KiokukoMemoryOptions>,
): KiokukoMemory {
  if (!enabled) return disabled();
  const client = new McpStdioClient({
    ...options,
    memoryReview: true,
    command: options?.command ?? DEFAULT_COMMAND,
    args: options?.args ?? DEFAULT_ARGS,
  });
  let policy: MemoryPolicy | null = null;

  const getPolicy = async (signal?: AbortSignal): Promise<MemoryPolicy | null> => {
    if (signal?.aborted) return null;
    if (policy !== null) return policy;
    if (!(await client.connect(signal))) {
      if (client.lastError && !signal?.aborted) process.stderr.write(`modkh memory: ${client.lastError}\n`);
      return null;
    }
    try {
      const raw = await client.callTool('memory_policy', {}, signal);
      const parsed = JSON.parse(raw) as {
        schemaVersion?: number; policyVersion?: string; policyDigest?: string; instructions?: string;
        scope?: string; access?: string;
        global?: { read?: boolean; write?: boolean };
        projects?: { id: string; name: string; read?: boolean; repositoryId?: string; displayName?: string; access?: string }[];
      };
      if (signal?.aborted) return null;
      if (parsed.schemaVersion !== undefined) {
        if (parsed.schemaVersion !== 1 || parsed.scope !== 'global' || !parsed.policyVersion
          || typeof parsed.policyDigest !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.policyDigest)
          || typeof parsed.instructions !== 'string' || !parsed.instructions.trim()
          || (parsed.access !== 'read' && parsed.access !== 'read-write')) return null;
        policy = {
          globalRead: true, globalWrite: parsed.access === 'read-write', raw,
          binding: { version: parsed.policyVersion, digest: parsed.policyDigest, read: true },
          projects: (parsed.projects ?? []).flatMap(project => project.access === 'read' && project.repositoryId
            && project.displayName ? [{ id: project.repositoryId, name: project.displayName, read: true }] : []),
        };
        return policy;
      }
      policy = {
        globalRead: parsed.global?.read === true,
        globalWrite: parsed.global?.write === true,
        projects: (parsed.projects ?? []).map((p) => ({ id: p.id, name: p.name, read: p.read === true })),
        raw,
      };
      return policy;
    } catch (e) {
      client.lastError = `memory_policy の取得に失敗した: ${(e as Error).message}`;
      return null;
    }
  };

  return {
    policy: getPolicy,
    async recall(query, projectId, signal) {
      const p = await getPolicy(signal);
      if (p === null || signal?.aborted) return null;
      const readable = projectId === undefined
        ? p.globalRead : p.projects.some((project) => project.id === projectId && project.read);
      if (!readable) return null;
      try {
        const args: Record<string, unknown> = { query };
        if (p.binding) {
          args.policy = p.binding;
          args.query = query.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '');
          args.maxContextChars = 16000;
          args.relatedMode = 'active';
        }
        if (projectId !== undefined) args['project'] = projectId;
        const raw = await client.callTool('memory_recall', args, signal);
        if (p.binding) {
          const reply = JSON.parse(raw);
          if (reply?.source !== 'kiokuko' || reply.schemaVersion !== 1 || !Array.isArray(reply.items)
            || reply.scope !== (projectId ? 'project' : 'global') || reply.project !== projectId
            || reply.memoryPolicy?.policyVersion !== p.binding.version) return null;
        }
        return raw;
      } catch (e) {
        client.lastError = `memory_recall に失敗した: ${(e as Error).message}`;
        return null;
      }
    },
    async captureIfApproved(proposal, confirm, signal) {
      // 呼出元がawait中にオブジェクトを変更しても、承認内容を変えない。
      const snapshot = { title: proposal.title, body: proposal.body };
      const subject = proposal.subject;
      if (signal?.aborted) return 'declined';
      try {
        const p = await getPolicy(signal);
        if (signal?.aborted) return 'declined';
        if (p === null || !p.globalWrite) return 'unavailable';
        // A model answer is not a user statement. Modern profiles require a user-authored proposal.
        if (p.binding) {
          if (!subject?.trim() || subject.length > 80 || snapshot.body.length > 1000
            || findSecret(subject + '\n' + snapshot.body) || /[\p{Cc}\p{Cf}]/u.test(subject + snapshot.body)) return 'unavailable';
          const preference = { ...snapshot, kind: 'preference', subjects: [subject], basis: 'user_statement',
            portableReason: '利用者が今後の会話で共通して使うよう指定した設定です。' };
          let approved = false;
          const raw = await client.reviewCapture({ policy: p.binding, operationId: randomUUID(), memories: [preference] },
            async text => {
              if (signal?.aborted || !text.includes(snapshot.title) || !text.includes('Remember: ' + snapshot.body + '\n')) return false;
              approved = await confirm(text) && !signal?.aborted;
              return approved;
            }, signal);
          let reply;
          try { reply = JSON.parse(raw); } catch { return 'unknown'; }
          if (reply?.review?.status === 'declined' || reply?.review?.status === 'unavailable') return reply.review.status;
          return approved && reply?.review?.status === 'saved' && reply.source === 'kiokuko'
            && reply.scope === 'global' && reply.enabled === true && reply.items?.length === 1
            && reply.items[0]?.workspace === 'global' && reply.items[0]?.entryId ? 'saved' : 'unknown';
        }
        const display = [
          'メモリ保存の提案(保存先: グローバルのみ)',
          `タイトル: ${snapshot.title}`, '本文:', snapshot.body,
        ].join('\n');
        if (!(await confirm(display)) || signal?.aborted) return 'declined';
        const receipt = await client.callTool('memory_capture', snapshot, signal);
        return receipt === 'saved' || receipt === 'declined' ? receipt : 'unknown';
      } catch (e) {
        if (e instanceof McpRequestError && e.outcomeUnknown) return 'unknown';
        return signal?.aborted ? 'declined' : 'unavailable';
      }
    },
    async close() { await client.close(); },
  };
}
