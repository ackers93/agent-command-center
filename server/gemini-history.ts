import { spawn } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type { NativeConversation, NativeSession } from '../src/types.ts';
import { geminiInitialize } from './gemini.ts';
import { findCli, signedInEnv } from './providers.ts';

type Session = Omit<NativeSession, 'id' | 'projectId' | 'source'>;
type Message = NativeConversation['messages'][number];
type Replay = { sessionId?: string; update?: { sessionUpdate?: string; content?: { type?: string; text?: string } } };

async function antigravityRequest<T>(executable: string, method: string, params: object, cwd?: string,
  onReplay?: (replay: Replay) => void): Promise<T> {
  const child = spawn(executable, ['acp'], { cwd, env: signedInEnv(), stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    return await new Promise<T>((resolve, reject) => {
      const lines = createInterface({ input: child.stdout });
      const timeout = setTimeout(() => reject(new Error('Antigravity did not load the session history.')), 12_000);
      child.once('close', () => {
        clearTimeout(timeout);
        reject(new Error('Antigravity closed before returning session history.'));
      });
      child.once('error', reject);
      child.stdin.on('error', reject);
      function send(id: number, method: string, params: object) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      }
      lines.on('line', line => {
        try {
          const message = JSON.parse(line);
          if (message.method === 'session/update') onReplay?.(message.params);
          if (message.id !== 1 && message.id !== 2) return;
          if (message.error) return reject(new Error('Antigravity could not load its session history.'));
          if (message.id === 1) send(2, method, params);
          else resolve(message.result as T);
        } catch (error) { reject(error); }
      });
      send(1, 'initialize', geminiInitialize);
    });
  } finally {
    child.stdin.end();
    child.kill();
  }
}

const antigravityPage = z.object({
  sessions: z.array(z.object({ sessionId: z.uuid(), cwd: z.string(), title: z.string().nullish(), updatedAt: z.string().nullish() })),
  nextCursor: z.string().nullish(),
});

async function existingFolder(cwd: string) {
  return isAbsolute(cwd) && (await stat(cwd).catch(() => undefined))?.isDirectory();
}

export async function antigravitySessions(): Promise<Session[]> {
  const executable = await findCli('agy');
  if (!executable) return [];
  const sessions: Session[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = antigravityPage.parse(await antigravityRequest(executable, 'session/list', cursor ? { cursor } : {}));
    for (const entry of result.sessions) {
      if (!await existingFolder(entry.cwd)) continue;
      sessions.push({ agent: 'gemini', geminiBackend: 'antigravity', resumeExecutable: executable, sessionId: entry.sessionId, cwd: entry.cwd,
        title: entry.title?.trim() || 'Antigravity chat', updated: Date.parse(entry.updatedAt ?? '') || 0 });
    }
    cursor = result.nextCursor || undefined;
    if (!cursor || cursors.has(cursor)) break;
    cursors.add(cursor);
  } while (cursor);
  return sessions;
}

const recording = z.object({
  sessionId: z.uuid(), lastUpdated: z.string().optional(), startTime: z.string().optional(), summary: z.string().optional(),
  messages: z.array(z.unknown()).default([]),
});

function decodeRecording(raw: string, journal: boolean) {
  if (!journal) return recording.parse(JSON.parse(raw));
  const [header, ...lines] = raw.trimEnd().split('\n');
  const record = recording.parse(JSON.parse(header));
  const messages = new Map<string, { id: string; type: string; content?: unknown }>();
  for (const line of lines) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.$set) {
      if (typeof entry.$set.summary === 'string') record.summary = entry.$set.summary;
      if (typeof entry.$set.lastUpdated === 'string') record.lastUpdated = entry.$set.lastUpdated;
    } else if (typeof entry?.$rewindTo === 'string') {
      const ids = [...messages.keys()];
      const offset = ids.indexOf(entry.$rewindTo);
      for (const id of ids.slice(Math.max(0, offset))) messages.delete(id);
    } else if (entry?.$patch) {
      const patch = entry.$patch;
      const updates = Array.isArray(patch.updates) ? [patch, ...patch.updates] : [patch];
      for (const update of updates) {
        const existing = messages.get(update?.id);
        if (existing && update.content !== undefined) existing.content = update.content;
      }
      if (Array.isArray(patch.removeIds)) for (const id of patch.removeIds) messages.delete(id);
      if (Array.isArray(patch.orderIds)) {
        for (const id of patch.orderIds) {
          const existing = messages.get(id);
          if (!existing) continue;
          messages.delete(id);
          messages.set(id, existing);
        }
      }
    } else if (typeof entry?.id === 'string' && typeof entry.type === 'string') {
      messages.set(entry.id, { id: entry.id, type: entry.type, content: entry.content });
    }
  }
  record.messages.push(...messages.values());
  return record;
}

function textMessages(items: unknown[]): Message[] {
  return items.flatMap(item => {
    const entry = item as { type?: string; content?: unknown } | null;
    if (entry?.type !== 'user' && entry?.type !== 'gemini') return [];
    const { content } = entry;
    const text = typeof content === 'string' ? content : Array.isArray(content)
      ? content.flatMap(part => typeof part?.text === 'string' ? [part.text] : []).join('\n') : '';
    return text.trim() ? [{ role: entry.type === 'user' ? 'user' : 'assistant', text: text.trim() }] : [];
  });
}

const legacyFiles = new Map<string, string>();
let legacyCatalog = new Map<string, { modified: number; session?: Session }>();
export async function legacyGeminiSessions(): Promise<Session[]> {
  const directory = join(signedInEnv().GEMINI_CLI_HOME || homedir(), '.gemini', 'tmp');
  const folders = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const sessions = new Map<string, Session>();
  const files = new Map<string, string>();
  const cache = new Map<string, { modified: number; session?: Session }>();
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const path = join(directory, folder.name);
    const cwd = (await readFile(join(path, '.project_root'), 'utf8').catch(() => '')).trim();
    if (!await existingFolder(cwd)) continue;
    const chats = join(path, 'chats');
    for (const entry of await readdir(chats, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || !/^session-.*\.jsonl?$/.test(entry.name)) continue;
      const file = join(chats, entry.name);
      try {
        const modified = (await stat(file)).mtimeMs;
        const cached = legacyCatalog.get(file);
        let session = cached?.session;
        if (cached?.modified !== modified) {
          const catalog = decodeRecording(await readFile(file, 'utf8'), file.endsWith('.jsonl'));
          const first = textMessages(catalog.messages).find(message => message.role === 'user');
          session = first ? { agent: 'gemini', sessionId: catalog.sessionId, cwd,
            updated: Date.parse(catalog.lastUpdated ?? catalog.startTime ?? '') || modified,
            title: catalog.summary?.trim() || first.text.split('\n')[0] || 'Gemini chat' } : undefined;
        }
        cache.set(file, { modified, session });
        if (!session) continue;
        const previous = sessions.get(session.sessionId);
        if (previous && previous.updated >= session.updated) continue;
        sessions.set(session.sessionId, session);
        files.set(session.sessionId, file);
      } catch { /* Other chats remain available if a recording is missing or incomplete. */ }
    }
  }
  legacyFiles.clear();
  for (const [id, file] of files) legacyFiles.set(id, file);
  legacyCatalog = cache;
  const resumeExecutable = sessions.size ? await findCli('gemini') : undefined;
  return [...sessions.values()].map(session => ({ ...session, resumeExecutable }));
}

export async function geminiMessages(session: NativeSession): Promise<Message[]> {
  if (session.geminiBackend !== 'antigravity') {
    const path = legacyFiles.get(session.sessionId);
    if (!path) throw new Error('Gemini recording is unavailable.');
    return textMessages(decodeRecording(await readFile(path, 'utf8'), path.endsWith('.jsonl')).messages);
  }
  const executable = await findCli('agy');
  if (!executable) throw new Error('Antigravity CLI is unavailable.');
  const messages: Message[] = [];
  await antigravityRequest(executable, 'session/load', { sessionId: session.sessionId, cwd: session.cwd, mcpServers: [] },
    session.cwd, replay => {
      const update = replay?.update;
      if (replay?.sessionId !== session.sessionId || update?.content?.type !== 'text' || typeof update.content.text !== 'string') return;
      const role = update.sessionUpdate === 'user_message_chunk' ? 'user'
        : update.sessionUpdate === 'agent_message_chunk' ? 'assistant' : undefined;
      if (!role) return;
      const last = messages.at(-1);
      if (last?.role === role) last.text += update.content.text;
      else messages.push({ role, text: update.content.text });
    });
  return messages.filter(message => message.text.trim());
}
