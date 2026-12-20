import { utf8Prefix } from '../model/context.ts';
import type { MemoryObservation } from '../session/store.ts';

const MAX_BYTES = 64 * 1024;

/** Never cut a structured item or lose a contradiction behind lower-priority edges. */
export function projectRecall(raw: string): { text?: string; omitted?: string; partial?: boolean } {
  if (!raw.trim()) return { omitted: 'empty' };
  let data;
  try { data = JSON.parse(raw); } catch { /* legacy text */ }
  if (data?.memoryPolicy?.contextWithheld === true) return { omitted: 'withheld' };
  if (!Array.isArray(data?.items)) {
    const quoted = JSON.stringify(raw);
    if (Buffer.byteLength(quoted) <= MAX_BYTES) return { text: quoted };
    return { text: JSON.stringify(utf8Prefix(raw, 10000) + '… [partial]'), partial: true };
  }
  if (!data.items.length) return { omitted: 'empty' };
  const delivery = data.relationDelivery;
  const edges: unknown[] = Array.isArray(delivery?.edges) ? delivery.edges : [];
  const ordered = [...edges.filter(edge => isContradiction(edge)), ...edges.filter(edge => !isContradiction(edge))];
  const relations: unknown[] = [];
  const items: unknown[] = [];
  let partial = Boolean(data.truncated || delivery?.status !== 'complete' || delivery?.selectionOmissions?.length);
  let remaining = MAX_BYTES - 256;
  function include(list: unknown[], value: unknown, budget: number) {
    const size = Buffer.byteLength(JSON.stringify(value)) + 1;
    if (size > budget) { partial = true; return; }
    remaining -= size;
    list.push(value);
  }
  for (const edge of ordered) include(relations, edge, remaining - 48 * 1024);
  for (const item of data.items) include(items, item, remaining);
  if (!items.length) return { omitted: 'budget' };
  return { text: JSON.stringify({ items, relations, partial,
    ...(partial && { warning: 'Items or links, including contradictions, may be missing.' }) }), partial };
}

function isContradiction(edge: unknown): boolean {
  return !!edge && typeof edge === 'object' && 'type' in edge && edge.type === 'contradicts';
}

export function memoryStatus(observation?: MemoryObservation): string {
  if (!observation) return 'このセッションではまだ検索していません';
  switch (observation.stage) {
    case 'retrieved': return '検索済み。モデル入力への反映は未確認です';
    case 'unavailable': return '検索できませんでした。接続と読み取り権限を確認してください';
    case 'supplied': return (observation.outcome === 'partial' ? '一部を' : '') + 'モデル入力に含めました。回答への反映は未確認です';
    case 'omitted': return 'モデル入力から省略しました（' + ({
      empty: '該当なし', budget: '容量超過', withheld: '提供元の制限', reset: '文脈リセット',
      direct: '直接委譲', projection: '送信対象に含まれない履歴',
    } as Record<string, string>)[observation.outcome ?? 'projection'] + '）';
    case 'capture': return '保存処理の結果は ' + observation.outcome + ' です';
  }
}
