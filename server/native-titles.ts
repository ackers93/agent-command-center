import { getSessionInfo, renameSession } from '@anthropic-ai/claude-agent-sdk';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Run } from '../src/types.ts';
import { withCodexServer } from './codex-rpc.ts';

type NativeName = { title: string; revision: string };
type SessionTarget = Pick<Run, 'id' | 'agent' | 'sessionId'>;

const codexIndex = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'session_index.jsonl');
let codexCache: { key: string; names: Map<string, NativeName> } | undefined;

export async function codexNames(ids: string[]) {
  if (!ids.length) return new Map<string, NativeName>();
  const file = await stat(codexIndex).catch(() => undefined);
  if (!file?.isFile()) return new Map<string, NativeName>();
  const key = `${file.ino}:${file.size}:${file.mtimeMs}:${ids.sort().join(',')}`;
  if (codexCache?.key === key) return codexCache.names;

  const wanted = new Set(ids);
  const names = new Map<string, NativeName>();
  const input = createReadStream(codexIndex);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      try {
        const entry = JSON.parse(line) as { id?: string; thread_name?: string; updated_at?: string } | null;
        if (!entry?.id || !wanted.has(entry.id) || typeof entry.thread_name !== 'string' || !entry.thread_name.trim()) continue;
        names.set(entry.id, { title: entry.thread_name, revision: JSON.stringify([entry.updated_at, entry.thread_name]) });
      } catch { /* Ignore a partial or invalid record. */ }
    }
  } finally {
    lines.close();
    input.destroy();
  }
  codexCache = { key, names };
  return names;
}

export async function readNativeTitles(runs: SessionTarget[]) {
  const targets = runs.filter((run): run is SessionTarget & { sessionId: string } =>
    !!run.sessionId && (run.agent === 'claude' || run.agent === 'codex'));
  const found = new Map<string, NativeName>();
  const codex = targets.filter(run => run.agent === 'codex');
  const claude = targets.filter(run => run.agent === 'claude');
  await Promise.all([
    codexNames(codex.map(run => run.sessionId)).then(names => {
      for (const run of codex) {
        const name = names.get(run.sessionId);
        if (name) found.set(run.id, name);
      }
    }).catch(() => {}),
    (async () => {
      for (let offset = 0; offset < claude.length; offset += 8) {
        await Promise.all(claude.slice(offset, offset + 8).map(async run => {
          // Searching by UUID also covers a session whose directory changed.
          const info = await getSessionInfo(run.sessionId).catch(() => undefined);
          const title = info?.customTitle;
          if (title?.trim()) found.set(run.id, { title, revision: title });
        }));
      }
    })(),
  ]);
  return found;
}

export async function writeNativeTitle(run: SessionTarget, title: string): Promise<string | undefined> {
  if (!run.sessionId) return;
  if (run.agent === 'claude') {
    await renameSession(run.sessionId, title);
    return title;
  }
  if (run.agent !== 'codex') return;
  const threadId = run.sessionId;
  await withCodexServer(request => request('thread/name/set', { threadId, name: title }));
  const stored = (await codexNames([run.sessionId]).catch(() => undefined))?.get(run.sessionId);
  return stored?.title === title ? stored.revision : undefined;
}

