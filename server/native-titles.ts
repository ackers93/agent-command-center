import { getSessionInfo, renameSession } from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Run } from '../src/types.ts';
import { findCli, providerEnv } from './providers.ts';

type NativeName = { title: string; revision: string };
type SessionTarget = Pick<Run, 'id' | 'agent' | 'sessionId'>;

const codexIndex = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'session_index.jsonl');
let codexCache: { key: string; names: Map<string, NativeName> } | undefined;

async function codexNames(ids: string[]) {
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
  await renameCodexThread(run.sessionId, title);
  const stored = (await codexNames([run.sessionId]).catch(() => undefined))?.get(run.sessionId);
  return stored?.title === title ? stored.revision : undefined;
}

async function renameCodexThread(threadId: string, name: string) {
  const executable = await findCli('codex');
  if (!executable) throw new Error('Codex CLI unavailable.');
  const child = spawn(executable, ['app-server', '--listen', 'stdio://'], { env: providerEnv, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  await new Promise<void>((resolve, reject) => {
    let finished = false;
    const timeout = setTimeout(() => finish(new Error('Codex session rename timed out.')), 8000);
    function finish(error?: Error) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      lines.close();
      child.stdin.end();
      if (error) {
        child.kill();
        reject(error);
      } else {
        const cleanup = setTimeout(() => child.kill(), 750);
        cleanup.unref();
        child.once('close', () => clearTimeout(cleanup));
        resolve();
      }
    }
    function send(message: object) {
      child.stdin.write(JSON.stringify(message) + '\n');
    }
    child.on('error', finish);
    child.stdin.on('error', finish);
    child.stdout.on('error', finish);
    child.once('close', () => finish(new Error('Codex exited before confirming the rename.')));
    lines.on('line', line => {
      if (finished) return;
      let message: { id?: number; error?: { message?: string } };
      try { message = JSON.parse(line); } catch { return; }
      if (message?.id !== 1 && message?.id !== 2) return;
      if (message.error) { finish(new Error(message.error.message || 'Codex rejected the session rename.')); return; }
      if (message.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'thread/name/set', params: { threadId, name } });
      } else finish();
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-village', version: '0.1.0' } } });
  });
}
