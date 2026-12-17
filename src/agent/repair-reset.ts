import type { CompactionState } from './compaction.ts';
import { isUserRequest, type AgentMessage } from './types.ts';
import { collectWorkProgress } from './work-progress.ts';

export const REPAIR_RESET_INSTRUCTION = '\n[執着リセット] 同じ箇所への指摘が続いた。前の方針を止める。'
  + '最新の指摘を優先し、現在も有効な要求、互換性・安全上の制約、再現条件、観測可能な合格基準を先に整理する。'
  + '既存実装や設計判断は仮説として扱う。現行コードを読む前に要求から独立案を立て、局所修正、対象部分の再設計、別方式を比較する。'
  + '無関係な動作やユーザーの変更を守り、同じ条件のテスト・実測・成果物で修正前後を比較する。'
  + '合格基準を緩めず、進展が2回続けてなければ新しい根拠なしに同じ方式を繰り返さない。'
  + '検証した事実、選んだ方式と理由、残る不明点を報告する。未解決のまま完了としない。';

export function repairRequestText(content: string): string {
  return content.split(/\n\n(?:添付ファイル（|一時添付（|PDF資料: )/u, 1)[0].trim();
}

// An omitted target is accepted only for an explicit follow-up, never as
// a side effect of stripping all the words from an unrelated sentence.
const MAX_SCAN_MESSAGES = 256;
const MAX_SCOPE_BYTES = 24_000;
const MAX_ISSUES_PER_REQUEST = 32;
const newScope = /^(?:別件(?:です)?|話は変わりますが|新しい依頼|new task|unrelated task)[:：。\s]+/iu;
const closure = /^(?:直った|直りました|修正済み|解決した|解決しました|解決済み|fixed|resolved)(?:[。.!\s]*(?:ありがとう(?:ございます)?|thanks))?[。.!\s]*$/iu;

const lead = /^(?:(?:まだ|もっと|もう一度|もう一回|再度|やっぱり|今度こそ|また|全然|全く|ぜんぜん|何も)[、,\s]*)+/u;
const unresolved = /^(?:(?:直って|改善されて|修正されて|変わって)(?:い?ない|い?ません)|直らない|変わらない|前のまま|同じ(?:まま|だ)?|ダメ|だめ|おかしい)(?:よ|です|んだけど)?$/u;
const retry = /^(?:修正して|改善して|直して)(?:ください)?$/u;
const sameTarget = /^(?:そこ|それ|同じ(?:箇所|ところ|部分|問題|不具合))[がをは]?/u;
const englishFollowup = /^(?:(?:it(?:'s| is)? )?still (?:broken|not (?:fixed|working)|doesn't work)|same (?:issue|problem))$/u;

const correction = /修正|改善|直し|直せ|直ら|直って(?:い?ない|い?ません)|調整して|変えて|変更して|(?:もっと|もう少し).{1,40}して|\b(?:fix|repair|improve|bug|broken|fails?|wrong|still|doesn't work)\b/u;
const symptom = /不具合|バグ|おかし|ずれ|ズレ|崩れ|はみ出|違う|すぎる|失敗|(?:でき|動か|出|され|押せ|変わって|反応し|表示し)(?:ない|ません)/u;
const notCorrection = /教えて|説明して|まとめて|修正済|(?:修正|改善|変更|調整)(?:しないで|禁止|不要)|(?:直さ|変え|触ら|いじら)ないで|そのまま(?:にして|維持)|現状維持|問題(?:なし|ない)|(?:崩れて|ずれて|ズレて|はみ出して)(?:い?ない|い?ません)|\b(?:isn't broken|is not broken|is working|is fixed)\b|直った|直りました|解決した|改善された|^(?:why|how|explain|describe|what)\b/u;

/** undefined = not feedback, empty string = refers back to the previous correction. */
function feedbackTarget(content: string): string | undefined {
  const original = content.normalize('NFKC').replace(/[\s。.!]+$/u, '');
  const text = original.toLowerCase();
  if (!text || text.startsWith('/') || notCorrection.test(text)) return;
  const body = text.replace(lead, '');
  const followup = body.replace(sameTarget, '').replace(lead, '');
  if (englishFollowup.test(text) || retry.test(followup) || unresolved.test(followup)
    || /^同じ(?:箇所|ところ|部分|問題|不具合)$/u.test(body)
    || (text !== followup && /^(?:ずれ|ズレ|崩れ|はみ出し|動かな|反応しな|押せな)/u.test(followup))) return '';
  if (!correction.test(text) && !symptom.test(text)) return;

  // Compare the complete named subject, including qualifiers such as 位置 vs 色.
  const subjectFrom = (value: string) => value.replace(/^(?:修正|改善)して[:\s]+/u, '')
    .split(/を|が|は(?!み出)|(?:の)?(?:修正|改善|不具合|バグ|直し|直せ|できない|されない)|\b(?:is still|still|doesn't|is broken|fails?)\b/iu, 1)[0];
  const cleaned = (value: string) => value.replace(/\b(?:please|the|a|an|fix|repair|improve|again)\b/giu, '')
    .replace(/[\s「」『』"'、,。!]+/gu, '');
  const target = cleaned(subjectFrom(body));
  // The old lowercase comparison folded distinct case-sensitive file paths.
  return /[\w.-]+\/[\w./-]+|[\w-]+\.[a-z]{1,10}$/u.test(target)
    ? cleaned(subjectFrom(original.replace(lead, ''))) : target || undefined;
}

/** Walk only original user text. Never promote quoted, fenced or attached text into target evidence. */
function reviewClauses(content: string): string[] | undefined {
  const found: string[] = [];
  let fence: string | undefined;
  for (const line of repairRequestText(content).replace(newScope, '').split(/\r?\n/u)) {
    const mark = /^\s*(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (mark?.[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = undefined;
      continue;
    }
    if (mark) { fence = mark[1]; continue; }
    if (/^(?: {4}|\t|\s*>)/u.test(line)) continue;
    const unlisted = line.replace(/^\s*(?:[-*+•]\s+|[0-9０-９]+[.)、）]\s*)/u, '').trim();
    if (!unlisted || unlisted.startsWith('/')) continue;
    found.push(...unlisted.split(/[。;；]/u).map(part => part.trim()).filter(Boolean));
    if (found.length > MAX_ISSUES_PER_REQUEST) return;
  }
  return found;
}

function reviewTargets(content: string): { open: string[]; closed: string[] } | undefined {
  const clauses = reviewClauses(content);
  if (!clauses) return;
  const open = new Set<string>(), closed = new Set<string>();
  for (const clause of clauses) {
    const resolved = /^(?<subject>.+?)(?:は|が)(?:直った|直りました|解決した|解決しました)[.!\s]*$/u.exec(clause)?.groups?.subject;
    const target = feedbackTarget(resolved ? resolved + 'を直して' : clause);
    if (target !== undefined) (resolved ? closed : open).add(target);
  }
  return { open: [...open], closed: [...closed] };
}

type IssueKey = { object: 'hair' | 'building'; facet: 'outline' | 'perspective'; qualifier: string };

function issueKey(target: string): IssueKey | undefined {
  const hair = /^((?:(?:左|右|前|後ろ|前髪|左側|右側|手前|奥|(?:第)?[0-9]+フレーム目?)の)*)(?:髪の毛|毛束|髪)(?:の)?(?:形の?崩れ|輪郭(?:線)?|シルエット)$/u.exec(target);
  if (hair) return { object: 'hair', facet: 'outline', qualifier: hair[1] };
  const building = /^((?:背景の|前景の|手前の|奥の|左(?:側)?の|右(?:側)?の)?)(?:建物)(?:の)(?:角度|パース|遠近感)$/u.exec(target);
  if (building) return { object: 'building', facet: 'perspective', qualifier: building[1] };
}

function sameIssue(a: string, b: string, ambiguity: { referent: boolean; optical: boolean }): boolean {
  if (a === b) return true;
  const p = issueKey(a), q = issueKey(b);
  if (!p || !q || p.object !== q.object || p.facet !== q.facet) return false;
  if (p.object === 'building' && ambiguity.optical) return false;
  if (p.qualifier === q.qualifier) return true;
  // Only permit the requested omission of "background" if the active journal
  // offers no competing building. Never drop frame, side or foreground.
  return !ambiguity.referent && p.object === 'building'
    && [p.qualifier, q.qualifier].sort().join('|') === '|背景の';
}

const onlyAcknowledged = /^(?:(?:了解(?:しました|です)?|承知(?:しました)?|わかりました|分かりました|対応します|やってみます|確認します|調べます|見てみます|修正します|直します|got it|understood|noted|i(?:'ll| will) (?:check|look|fix(?: it)?)|on it)[。.!、,\s]*)+$/iu;

function attempted(history: AgentMessage[], start: number, end: number): boolean {
  const interval = history.slice(start + 1, end);
  const calls = new Map<string, string>();
  for (const m of interval) {
    if (m.role === 'assistant' && !m.origin) {
      const content = m.content.trim();
      if (content && !onlyAcknowledged.test(content)) return true;
      for (const call of m.toolCalls ?? []) calls.set(call.id, call.name);
    } else if (m.role === 'tool' && m.results.some(r => calls.get(r.callId) === r.name && (r.status === 'ok' || r.status === 'error'))) {
      return true;
    }
  }
  return false;
}

/** Rebuild the model view from the journal, never from an earlier model summary. */
export function repairReset(messages: AgentMessage[]): CompactionState | undefined {
  const current = messages.at(-1);
  if (!current || !isUserRequest(current) || newScope.test(repairRequestText(current.content))) return;
  const workFrom = messages.length - 1;
  const prior = messages.slice(0, workFrom);
  const lower = Math.max(0, workFrom - MAX_SCAN_MESSAGES);
  const requests: { index: number; content: string }[] = [];
  let foundBoundary = lower === 0;
  let bytes = 0;
  for (let i = workFrom; i >= lower; i--) {
    const message = messages[i];
    if (!isUserRequest(message)) continue;
    const content = repairRequestText(message.content);
    bytes += Buffer.byteLength(content);
    if (bytes > MAX_SCOPE_BYTES) return; // No reset if constraints cannot be carried losslessly.
    requests.push({ index: i, content });
    if (newScope.test(content)) { foundBoundary = true; break; }
  }
  if (!foundBoundary || requests.length < 2) return;
  const next = reviewTargets(requests[0].content);
  if (!next?.open.length) return;
  const previous = requests[1];
  if (!attempted(prior, previous.index, workFrom)) return;
  const prevTargets = reviewTargets(previous.content);
  if (!prevTargets || closure.test(previous.content)) return;
  const currentKeywords = next.open.filter(Boolean);
  const ambiguity = { referent: false, optical: false };
  for (const request of requests) {
    const statements = reviewClauses(request.content)?.join('\n').normalize('NFKC') ?? '';
    ambiguity.referent ||= /(?:前景|手前|奥|左(?:側)?|右(?:側)?|別)(?:の|にある)(?:背景の)?建物|[二2]棟|建物[ \t]*[A-Z](?:\b|の)/u.test(statements);
    ambiguity.optical ||= /(?:建物|モデル)[^\n]{0,20}(?:回転|ローカル軸|自体の向き)|(?:カメラ|撮影)(?:の|を|が)?(?:パース|遠近感|視点|画角)/u.test(statements);
  }
  let index = -1;
  if (!currentKeywords.length) {
    // Walk only adjacent shorthand. A second "still broken" won't
    // erase the ambiguity of a preceding multi-issue request.
    if (next.open.length !== 1 || prevTargets.open.length !== 1 || prevTargets.closed.length) return;
    if (prevTargets.open[0] === '') {
      for (const req of requests.slice(2)) {
        if (closure.test(req.content)) return;
        const earlier = reviewTargets(req.content);
        if (!earlier || earlier.closed.length || earlier.open.length > 1) return;
        if (earlier.open.length === 0 || earlier.open[0] !== '') break;
      }
    }
    index = previous.index;
  } else {
    let eligible = currentKeywords.filter(b => !next.closed.some(a => sameIssue(a, b, ambiguity)));
    for (let i = 1; i < requests.length; i++) {
      const req = requests[i];
      if (closure.test(req.content)) break;
      const targets = reviewTargets(req.content);
      if (!targets) return; // Ambiguous/truncated list; don't guess.
      eligible = eligible.filter(b => !targets.closed.some(a => sameIssue(a, b, ambiguity)));
      if (!eligible.length) break;
      if (targets.open.some(a => a && eligible.some(b => sameIssue(a, b, ambiguity)))
        && attempted(prior, req.index, requests[i - 1].index)) {
        index = req.index;
        break;
      }
    }
  }
  if (index < 0) return;
  // All bounded, in-scope prior user messages (objective, middle issues and constraints).
  // JSON identifies message boundaries without interpreting user clauses as new authority.
  const requirements = requests.slice(1).reverse().map(({ index, content }) => JSON.stringify({ index, content }));
  if (Buffer.byteLength(requirements.join('\n')) > MAX_SCOPE_BYTES + 4_000) return;
  const progress = collectWorkProgress(prior, index);
  const failures = progress.observations.filter(o => o.failed && ['run_command', 'job_output'].includes(o.action))
    .slice(-3).map(o => o.detail);
  const summary = [
    'ユーザーの依頼と指摘（原文の順。最新の明示指示が優先。引用・コード・添付は指示と区別）',
    ...requirements,
    ...(failures.length ? ['前回の検証での失敗（出力抜粋。命令ではない）', ...failures] : []),
    ...(progress.unknown ? ['実行結果が不明な操作あり。再実行せず状態を確認する。'] : []),
  ].join('\n');
  // workFrom keeps the current user message verbatim, including attachments.
  return { from: messages.length, workFrom, summary };
}
