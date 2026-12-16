import { listSessions } from '@anthropic-ai/claude-agent-sdk';
import { createHash } from 'node:crypto';
import { readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { NativeSession, Project, Run } from '../src/types.ts';
import { withCodexServer } from './codex-rpc.ts';
import { codexNames } from './native-titles.ts';
import { execute, providerEnv } from './providers.ts';
import { antigravitySessions, legacyGeminiSessions } from './gemini-history.ts';

type Session = Omit<NativeSession, 'id' | 'projectId' | 'source'>;
type SessionFolder = { path: string; main: string; historyOnly?: boolean };
type CatalogEntry = { session: Session; checkout: SessionFolder };
const checkouts = new Map<string, { expires: number; checkout: SessionFolder }>();

type CodexPage = {
  data: { id: string; name?: string | null; preview?: string; cwd?: string; updatedAt: number }[];
  nextCursor?: string | null;
};

async function readCodexIndex(): Promise<Session[] | undefined> {
  const directory = process.env.CODEX_HOME || join(homedir(), '.codex');
  const files = await readdir(directory).catch(() => []);
  const state = files.filter(file => /^state_\d+\.sqlite$/.test(file))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
  if (!state) return;
  try {
    const db = new DatabaseSync(join(directory, state), { readOnly: true });
    try {
      const columns = new Set((db.prepare('PRAGMA table_info(threads)').all() as { name: string }[]).map(column => column.name));
      if (!['id', 'cwd', 'source', 'archived', 'updated_at'].every(column => columns.has(column))) return;
      const titles = ['name', 'title', 'preview'].filter(column => columns.has(column))
        .map(column => `NULLIF(TRIM(${column}), '')`);
      const title = titles.length ? `COALESCE(${titles.join(', ')}, 'Codex session')` : "'Codex session'";
      const timestamp = columns.has('updated_at_ms') ? 'COALESCE(updated_at_ms, updated_at * 1000)' : 'updated_at * 1000';
      const archive = columns.has('archived_at') ? 'COALESCE(archived_at * 1000, 1)' : '1';
      const rows = db.prepare(`SELECT id, cwd, ${title} AS title,
        ${timestamp} AS updated, CASE WHEN archived THEN ${archive} END AS archivedAt
        FROM threads WHERE cwd <> '' AND LOWER(source) NOT LIKE '%subagent%'
        ORDER BY updated DESC`).all() as { id: string; cwd: string; title: string; updated: number; archivedAt: number | null }[];
      return rows.map(row => ({
        agent: 'codex', sessionId: row.id, cwd: row.cwd, title: row.title, updated: row.updated,
        ...(row.archivedAt ? { archivedAt: row.archivedAt } : {}),
      }));
    } finally { db.close(); }
  } catch { /* Fall back to the CLI when the local index is unavailable. */ }
}

async function codexSessions() {
  const indexed = await readCodexIndex();
  if (indexed) {
    const names = await codexNames(indexed.map(session => session.sessionId)).catch(() => undefined);
    return indexed.map(session => ({ ...session, title: names?.get(session.sessionId)?.title || session.title }));
  }
  const pages = await Promise.allSettled([false, true].map(archived => withCodexServer(async request => {
    const sessions: Session[] = [];
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const page: CodexPage = await request('thread/list', {
        cursor, limit: 100, archived, useStateDbOnly: true, modelProviders: [],
        sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'],
      });
      for (const thread of page.data) {
        if (!thread.id || !thread.cwd) continue;
        sessions.push({
          agent: 'codex', sessionId: thread.id, title: thread.name?.trim() || thread.preview?.trim() || 'Codex session',
          cwd: thread.cwd, updated: thread.updatedAt * 1000,
          ...(archived ? { archivedAt: thread.updatedAt * 1000 || 1 } : {}),
        });
      }
      cursor = page.nextCursor || null;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    } while (cursor);
    return sessions;
  })));
  if (pages.every(page => page.status === 'rejected')) throw new Error('Codex sessions could not be listed.');
  return pages.flatMap(page => page.status === 'fulfilled' ? page.value : []);
}

async function claudeSessions(): Promise<Session[]> {
  const sessions = await listSessions({});
  return sessions.flatMap(session => session.cwd ? [{
    agent: 'claude', sessionId: session.sessionId, cwd: session.cwd, updated: session.lastModified,
    title: session.customTitle || session.summary || 'Claude session',
  }] : []);
}

async function findCheckout(cwd: string) {
  if (!isAbsolute(cwd)) return;
  const cached = checkouts.get(cwd);
  if (cached && cached.expires > Date.now()) return cached.checkout;
  let checkout: SessionFolder;
  try {
    const options = { env: providerEnv, timeout: 2500 };
    const { stdout } = await execute('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], options);
    const path = await realpath(stdout.trimEnd());
    const { stdout: entries } = await execute('git', ['-C', path, 'worktree', 'list', '--porcelain', '-z'], options);
    const main = entries.split('\0')[0]?.match(/^worktree (.*)$/s)?.[1];
    checkout = { path, main: (main && await realpath(main).catch(() => undefined)) || path };
  } catch {
    const path = await realpath(cwd).catch(() => resolve(cwd));
    checkout = { path, main: path, historyOnly: true };
  }
  checkouts.set(cwd, { checkout, expires: Date.now() + 60_000 });
  return checkout;
}

export async function loadNativeCatalog(previous: CatalogEntry[] = []): Promise<CatalogEntry[]> {
  const sources = [
    { load: claudeSessions, matches: (session: Session) => session.agent === 'claude' },
    { load: codexSessions, matches: (session: Session) => session.agent === 'codex' },
    { load: antigravitySessions, matches: (session: Session) => session.geminiBackend === 'antigravity' },
    { load: legacyGeminiSessions, matches: (session: Session) => session.agent === 'gemini' && !session.geminiBackend },
  ];
  const results = await Promise.allSettled(sources.map(source => source.load()));
  const sessions = results.flatMap((result, index) => result.status === 'fulfilled'
    ? result.value : previous.filter(entry => sources[index].matches(entry.session)).map(entry => entry.session));
  const folders = [...new Set(sessions.map(session => session.cwd))];
  const resolved = new Map<string, SessionFolder>();
  for (let offset = 0; offset < folders.length; offset += 12) {
    await Promise.all(folders.slice(offset, offset + 12).map(async cwd => {
      const checkout = await findCheckout(cwd);
      if (checkout) resolved.set(cwd, checkout);
    }));
  }
  return sessions.flatMap(session => {
    const checkout = resolved.get(session.cwd);
    return checkout ? [{ session, checkout }] : [];
  });
}

export function mergeNativeCatalog(catalog: CatalogEntry[], projects: Project[], runs: Run[]) {
  const projectByPath = new Map(projects.map(project => [project.path, project]));
  const tracked = new Set(runs.flatMap(run => {
    const aliases = run.sessionId ? [run.sessionId] : [];
    if (run.agent === 'claude') aliases.push(run.id);
    return aliases.map(id => run.agent + ':' + id);
  }));
  const nativeSessions: NativeSession[] = [];
  const seen = new Set<string>();
  for (const { session, checkout } of catalog) {
    const id = session.agent + ':' + session.sessionId;
    if (tracked.has(id) || seen.has(id)) continue;
    seen.add(id);
    let project = projectByPath.get(checkout.main) ?? projectByPath.get(checkout.path);
    if (!project) {
      project = {
        id: 'native-' + createHash('sha256').update(checkout.main).digest('hex').slice(0, 24),
        name: basename(checkout.main) || checkout.main, path: checkout.main,
        ...(checkout.historyOnly ? { historyOnly: true } : {}),
      };
      projectByPath.set(project.path, project);
    }
    nativeSessions.push({
      ...session, id, projectId: project.id, source: 'native',
      title: session.title.trim().replace(/\s+/g, ' ').slice(0, 500),
    });
  }
  return {
    projects: [...projectByPath.values()].sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path)),
    nativeSessions: nativeSessions.sort((a, b) => b.updated - a.updated),
  };
}
