import { createHash } from 'node:crypto';
import { readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { AgenticReplayError, checkPrivatePath, readPrivateFile } from './private.ts';
import { createDeltaSourceBudget, readAgenticReplayBlob } from './blob.ts';

const limit = 64 * 1024 * 1024;
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** Inspect only the requested local trace. No event text, file names or model payloads are returned. */
export async function diagnoseReplay(root: string, id: string, signal: AbortSignal) {
  let events = 0;
  const blobs = new Map<string, number>();
  const result = (status: string) => ({ status, events, blobs: blobs.size });
  if (!/^run_[0-9a-f]{6,32}$/.test(id)) return result('invalid_run_id');
  try {
    const workspace = await realpath(root);
    const parent = join(workspace, '.agenticreplay');
    const runs = join(parent, 'runs');
    await checkPrivatePath(parent, true);
    await checkPrivatePath(runs, true);
    const candidates = (await readdir(runs, { withFileTypes: true })).filter(entry =>
      entry.isDirectory() && (entry.name === id || entry.name.endsWith('-' + id.slice(4))));
    if (candidates.length !== 1) return result('ambiguous_or_missing');
    const dir = join(runs, candidates[0].name);
    await checkPrivatePath(dir, true);
    const manifestFile = join(dir, 'manifest.json');
    let manifest;
    let initial: Buffer | undefined;
    try {
      initial = await readPrivateFile(manifestFile, 65536);
      manifest = JSON.parse(initial.toString('utf8'));
      if (manifest.run_id !== id || await realpath(manifest.cwd) !== workspace) return result('identity_mismatch');
    } catch (error) {
      if (initial || (error as NodeJS.ErrnoException).code !== 'ENOENT') return result('invalid_manifest');
    }
    const names = (await readdir(dir)).filter(name => /^events?(?:\.\d{6})?\.jsonl$/.test(name));
    if (!names.length || names.length > 1000) return result('event_files_unavailable');
    const segments = manifest?.integrity?.segments;
    const hash = createHash('sha256');
    const source = createDeltaSourceBudget();
    let remaining = limit;
    const decoder = new TextDecoder('utf8', { fatal: true });
    for (let i = 0; i < names.length; i++) {
      signal.throwIfAborted();
      const name = i === 0 ? (names.includes('event.jsonl') ? 'event.jsonl' : 'events.jsonl')
        : 'events.' + String(i + 1).padStart(6, '0') + '.jsonl';
      if (!names.includes(name)) return result('segment_gap');
      const data = await readPrivateFile(join(dir, name), remaining);
      remaining -= data.length;
      hash.update(data);
      const first = events;
      for (let pos = 0; pos < data.length;) {
        signal.throwIfAborted();
        const end = data.indexOf(10, pos);
        if (end < 0) return result('torn_tail');
        if (end - pos > 1024 * 1024 || events >= 100000) return result('limit');
        const event = JSON.parse(decoder.decode(data.subarray(pos, end)));
        if (event?.seq !== events) return result('sequence_gap');
        if (typeof event.type !== 'string' || typeof event.actor !== 'string') return result('corrupt');
        const ref = event.payload;
        if (ref && typeof ref === 'object' && '$blob' in ref) {
          if (blobs.has(ref.$blob)) {
            if (blobs.get(ref.$blob) !== ref.bytes) return result('blob_mismatch');
          } else {
            await readAgenticReplayBlob(dir, ref, remaining, source);
            remaining -= ref.bytes;
            blobs.set(ref.$blob, ref.bytes);
          }
        }
        pos = end + 1;
        events++;
      }
      const segment = segments?.[i];
      if (segments && (segment?.name !== name || segment.first_seq !== first || segment.last_seq !== events - 1
        || segment.bytes !== data.length || segment.sha256 !== digest(data))) return result('segment_mismatch');
    }
    if (!initial || !manifest?.ended_at || !manifest.integrity) return result('unfinished');
    if (!initial.equals(await readPrivateFile(manifestFile, 65536))) return result('changed');
    if ((segments?.length ?? 1) !== names.length || manifest.counts?.events !== events
      || hash.digest('hex') !== manifest.integrity.events_sha256) return result('integrity_mismatch');
    return result(manifest.capture?.status === 'complete' ? 'checked' : 'capture_incomplete');
  } catch (error) {
    if (signal.aborted) return result('cancelled');
    return result(error instanceof AgenticReplayError ? error.code : 'corrupt_or_unreadable');
  }
}
