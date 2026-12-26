import fs from 'node:fs';
import path from 'node:path';
import { runAgentLoop, type AgentLoopOptions, type TurnResult } from '../agent/loop.ts';
import { ToolError, type AgentMessage, type Tool, type ToolContext } from '../agent/types.ts';
import { safeSnapshot } from '../subagents/verification.ts';
import { sha256 } from '../lisp/runtime.ts';
import { createFileTool, replaceFileContents } from '../tools/edit.ts';
import { ToolRegistry } from '../tools/registry.ts';
import { snapshot } from '../tools/formal-input.ts';
import type { headCheckCompletion, pstackFormalChecks } from './head-checks.ts';

export const ennoUsage = '使い方: /enno-oduno <実装したい機能の説明>';
export const ennoInputs = { model: 'Model.json', lean: 'Proof.lean' } as const;
export const isEnnoCommand = (input: string): boolean => /^\/enno-oduno(?:\s|$)/.test(input.trimStart());
const paths: readonly string[] = Object.values(ennoInputs);
const maxBytes = 256 * 1024;

const stringField = { type: 'string' };
const stateList = { type: 'array', items: stringField };
const modelFields = {
  states: stateList, initial: stateList,
  transitions: { type: 'array', items: { type: 'object', properties: { from: stringField, to: stringField, action: stringField }, required: ['from', 'to', 'action'] } },
  invariants: { type: 'array', items: { type: 'object', properties: { name: stringField, allowedStates: stateList }, required: ['name', 'allowedStates'] } },
  checkDeadlocks: { type: 'boolean' },
};

function preparationPrompt(root: string, contract?: string, theorem?: string, contractDigest?: string): string {
  let target = '';
  if (contract && theorem) {
    target = `定理名は ${JSON.stringify(theorem)}。期待命題は ${JSON.stringify(contract)} の modkhExpected。Proof.lean にはこの定数の宣言や参照を含めず、定理の型に命題そのものを書く。Lean の警告もエラーとして扱われる。`;
    if (contractDigest) {
      const file = snapshot(root, contract, '.lean');
      if (file.digest !== contractDigest) throw new Error('開始後に期待命題が変更されました。');
      const source = file.bytes.toString('utf8').trim();
      const proposition = /^def\s+modkhExpected\s*:\s*Prop\s*:=\s*([^\r\n]+)$/u.exec(source)?.[1];
      if (proposition && file.bytes.length <= 8192) target += ` 証明する宣言: theorem ${theorem} : ${proposition} := by …`;
      else target += file.bytes.length <= 8192 ? ' 期待命題ファイルの内容: ' + JSON.stringify(source) : ' read_file で期待命題を確認する。';
    }
  }
  return [
    '役小角の準備段階です。実装は検証に合格した後に行います。いま行う作業は機能要件を表す Model.json と Proof.lean の作成です。',
    'write_stateright_model に状態、初期状態、遷移、不変条件をツール引数として渡すと Model.json が保存されます。initial は状態が1つでも配列です。',
    'Proof.lean は仕様上の性質を表す Lean 4 の定理と証明です。sorry を使わず証明を閉じてください。', target,
    'write_lean_proof に証明の全文を渡してください。両方が保存されるとホストが前鬼と後鬼を呼びます。',
  ].join('\n');
}

type PreparationOptions = Pick<AgentLoopOptions, 'model' | 'root' | 'approval' | 'signal' | 'hooks' | 'checkpoint'
  | 'taskStart' | 'maxTurns' | 'reasoning' | 'toolRecording' | 'promptCacheKey' | 'compaction' | 'takeFollowups'>;
interface VerificationOptions {
  contract?: string;
  theorem?: string;
  enforcement?: import('../policy/enforcement.ts').Enforcement;
  countTool(): void;
  withParentPermissions(tools: Tool[]): Tool[];
  formalPlan: ReturnType<typeof pstackFormalChecks>;
  headChecks: NonNullable<ReturnType<typeof headCheckCompletion>>;
}

/** The parent authors the two inputs with its existing file permissions. Verifiers see only saved versions. */
export async function prepareEnnoInputs(messages: AgentMessage[], tools: Tool[], opts: PreparationOptions,
  { contract, theorem, countTool, enforcement, withParentPermissions, formalPlan, headChecks }: VerificationOptions): Promise<TurnResult> {
  const root = fs.realpathSync(opts.root);
  if (contract) {
    const expected = path.resolve(root, contract);
    if (paths.some(file => path.join(root, file) === expected ||
      (fs.existsSync(expected) && fs.existsSync(path.join(root, file)) && fs.realpathSync(expected) === fs.realpathSync(path.join(root, file))))) {
      return { outcome: 'error', errorMessage: '期待命題には生成先と別のファイルを指定してください。' };
    }
  }
  let system: string;
  try { system = preparationPrompt(root, contract, theorem, formalPlan.contractDigest); }
  catch (error) { return { outcome: 'error', errorMessage: '形式検証は未検証です。' + (error as Error).message }; }
  const written = new Map<string, string>();
  let refusal: string | undefined;
  const reads = tools.filter(t => ['read_file', 'list_files', 'search_files'].includes(t.name));
  async function save(file: string, content: string, ctx: ToolContext) {
    if (Buffer.byteLength(content) > maxBytes) throw new ToolError('TOO_LARGE', '形式検証入力は256 KiBまでです。');
    const existing = () => fs.lstatSync(path.join(root, file), { throwIfNoEntry: false }) ? safeSnapshot(root, file, maxBytes).bytes : undefined;
    const prior = existing();
    if (prior?.equals(Buffer.from(content))) {
      written.set(file, sha256(prior));
      return file + ' は今回の生成内容と一致します。';
    }
    const targetContext: ToolContext = { ...ctx, root, approval: { approve: async request => {
      if (!await ctx.approval.approve(request)) {
        refusal = file + ' の書き込みは承認されませんでした。';
        return false;
      }
      existing(); // Check link identity again before the approved write.
      return true;
    } } };
    const result = prior === undefined
      ? await createFileTool.execute({ path: file, content }, targetContext)
      : await replaceFileContents(file, prior.toString('utf8'), content, targetContext);
    if (typeof result !== 'string' && result.status === 'ok' && result.fileDigest) written.set(file, result.fileDigest);
    return result;
  }
  const writers: Tool[] = [
    { name: 'write_stateright_model', description: '機能要件を表す有限状態モデルを Model.json に保存する。各フィールドを構造化した引数で指定する。',
      parameters: { type: 'object', properties: modelFields, required: Object.keys(modelFields), additionalProperties: false },
      async execute(args, ctx) {
        if (!Array.isArray(args.initial)) throw new ToolError('INVALID_ARGS', 'initial には初期状態を配列で指定してください。');
        return save(ennoInputs.model, JSON.stringify({ schemaVersion: 1, ...args }, null, 2) + '\n', ctx);
      } },
    { name: 'write_lean_proof', description: '機能要件を表す定理とその証明を Proof.lean に保存する。',
      parameters: { type: 'object', properties: { source: stringField }, required: ['source'], additionalProperties: false },
      async execute(args, ctx) {
        if (typeof args.source !== 'string' || !args.source.trim()) throw new ToolError('INVALID_ARGS', 'source に Lean の証明元を指定してください。');
        return save(ennoInputs.lean, args.source, ctx);
      } },
  ];
  const registry = new ToolRegistry([...reads, ...withParentPermissions(writers)], countTool, enforcement);
  let prompted = false;
  const generation = await runAgentLoop(messages, { ...opts, system, registry, skills: false, holdAnswerUntilComplete: true,
    taskContext: 'まず上記の要件を形式化してください。write_stateright_model と write_lean_proof で入力を保存すると、検証後に実装段階へ進みます。',
    terminalToolBlock: () => refusal,
    beforeComplete: async () => {
      const missing = paths.filter(file => !written.has(file)).join('、');
      const message = '形式検証の準備が未完了です。今回の要件に合わせて ' + missing + ' を保存してください。';
      if (prompted || refusal) return { errorMessage: refusal ?? message };
      prompted = true;
      return { continueWith: message };
    },
    afterToolBatch: async () => {
      if (refusal) return { outcome: 'error', errorMessage: refusal };
      if (written.size === paths.length) return { outcome: 'complete' };
    },
  });
  if (generation.outcome !== 'complete') return generation;
  const checkFiles = () => {
    for (const file of paths) {
      if (sha256(safeSnapshot(root, file, maxBytes).bytes) !== written.get(file)) throw new Error(file + ' が今回の生成内容と一致しません。');
    }
  };
  try {
    checkFiles();
    await formalPlan.tool.execute(ennoInputs, opts);
    const decision = await headChecks.hooks.beforeComplete();
    if (opts.signal.aborted) return { outcome: 'interrupted' };
    checkFiles();
    const formal = headChecks.formalVerdict();
    if (formal?.status === 'passed') return { outcome: 'complete' };
    return { outcome: 'error', errorMessage: formal?.message ?? (decision && 'errorMessage' in decision
      ? decision.errorMessage : '形式検証は未検証です。' + headChecks.formalDiagnostics()) };
  } catch (error) {
    return { outcome: 'error', errorMessage: '形式検証は未検証です。' + (error as Error).message };
  }
}
