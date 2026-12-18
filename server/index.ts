import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, realpath, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { agents, canBulkArchive, defaultRepositoryPath, names, type Diff, type Log, type Mcp, type NativeLiveTurn, type NativeReview, type NativeTurn, type Project, type Run, type SessionWorkspace, type State, type TrashItem } from '../src/types.ts';
import { comparisonAgents, type CommandSmokeResult, type Comparison, type ComparisonSmoke } from '../src/types.ts';
import { antigravityModels, blocked, execute, findCli, interpret, invocation, nativeClaudeResume, providerEnv, providerStatus, signedInEnv, type AgentEvent } from './providers.ts';
import { runGemini } from './gemini.ts';
import { readNativeTitles, writeNativeTitle } from './native-titles.ts';
import { loadNativeCatalog, mergeNativeCatalog } from './native-sessions.ts';
import { readNativeConversation } from './native-conversation.ts';
import { claudeOutput, CodexChatInUse, streamCodexTurn, type NativeOutput } from './native-stream.ts';
import { recordedNativeDiff, snapshotNativeWorktree } from './native-diff.ts';
import { completeProjectFolders, defaultPickerDirectory, discoverRepositories, expandHome } from './project-folders.ts';
import { importJiraIssue, jiraIssueLink, JiraIntakeError, listAssignedJiraIssues, listJiraIssues, listJiraCatchUp } from './jira.ts';
import { githubPullRequest, GitHubReviewError, loadGitHubPullStatus, loadGitHubReview, listGitHubCatchUp, loadCatchUpRelations } from './github-review.ts';
import { smokeTest } from './smoke.ts';
import { smokePlan } from './smoke-plan.ts';
import { ApplyRunError, branchCheckouts, reviewRunPatch } from './apply-run.ts';
import { macNotification } from './notifications.ts';
import { chatImageStore, generatedFiles, maxUploadBytes } from './chat-images.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const data = resolve(process.env.VILLAGE_DATA_DIR ?? join(root, '.local'));
const chatRoot = process.env.VILLAGE_DATA_DIR ? join(data, 'chats')
  : join(homedir(), process.platform === 'darwin' ? 'Library/Application Support' : '.local/share', 'Agent Dashboard', 'Chats');
const port = Number(process.env.VILLAGE_PORT ?? 4317);
const dashboardBundle = join(root, 'Agent Dashboard.app');
const chatImages = chatImageStore(join(data, 'images'));
const codeFolder = resolve(expandHome(defaultRepositoryPath));
const workspaceRoot = await realpath(codeFolder).catch(() => codeFolder);
await mkdir(data, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(data, 'village.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mcps (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, url TEXT NOT NULL, tokenEnv TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS comparisons (id TEXT PRIMARY KEY, value TEXT NOT NULL, smoke TEXT);
  CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY, run TEXT REFERENCES runs(id), kind TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS log_run ON logs(run, id);
  CREATE TABLE IF NOT EXISTS native_diffs (
    session TEXT NOT NULL, turn TEXT NOT NULL, at INTEGER NOT NULL, value TEXT NOT NULL,
    files INTEGER NOT NULL DEFAULT 0, reviewed_at INTEGER,
    PRIMARY KEY(session, turn)
  );
  CREATE TABLE IF NOT EXISTS dashboard_trash (
    kind TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(kind, id)
  );
`);
const diffColumns = new Set(db.prepare('PRAGMA table_info(native_diffs)').all().map(column => column.name));
if (!diffColumns.has('reviewed_at')) db.exec('ALTER TABLE native_diffs ADD COLUMN reviewed_at INTEGER');
function diffFileCount(diff: Diff) {
  return diff.status.split('\n').filter(line => line.trim()).length || Number(!!diff.patch.trim());
}
if (!diffColumns.has('files')) {
  db.exec('BEGIN');
  try {
    db.exec('ALTER TABLE native_diffs ADD COLUMN files INTEGER NOT NULL DEFAULT 0');
    const updateFiles = db.prepare('UPDATE native_diffs SET files=? WHERE session=? AND turn=?');
    const previous = db.prepare('SELECT session, turn, value FROM native_diffs').all() as { session: string; turn: string; value: string }[];
    for (const row of previous) updateFiles.run(diffFileCount(JSON.parse(row.value) as Diff), row.session, row.turn);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const nativeReviewFields = 'turn AS id, session AS sessionId, at, files, reviewed_at AS reviewedAt';
const listNativeReviews = () => db.prepare(`SELECT ${nativeReviewFields} FROM native_diffs WHERE files > 0 ORDER BY at DESC`).all() as NativeReview[];

type SavedProject = Omit<Project, 'historyOnly' | 'standalone'>;
const listProjects = () => db.prepare('SELECT * FROM projects ORDER BY name').all() as SavedProject[];
const listMcps = () => db.prepare('SELECT * FROM mcps ORDER BY name').all() as Mcp[];
const listRuns = () => (db.prepare('SELECT value FROM runs').all() as { value: string }[])
  .map(row => JSON.parse(row.value) as Run).sort((a, b) => b.updated - a.updated);
const saveRun = (run: Run) => db.prepare('INSERT INTO runs VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value')
  .run(run.id, JSON.stringify(run));
const listTrash = () => db.prepare('SELECT * FROM dashboard_trash ORDER BY at DESC').all() as TrashItem[];
const isTrashed = (kind: TrashItem['kind'], id: string) => !!db.prepare('SELECT 1 FROM dashboard_trash WHERE kind=? AND id=?').get(kind, id);
const restoreTrash = (kind: TrashItem['kind'], id: string) => db.prepare('DELETE FROM dashboard_trash WHERE kind=? AND id=?').run(kind, id);
const logs = db.prepare('INSERT INTO logs (run, kind, text, at) VALUES (?, ?, ?, ?)');
const subscribers = new Set<ServerResponse>();
let changeTimer: ReturnType<typeof setTimeout> | undefined;
type ActiveTurn = { child?: ChildProcess; interruption: 'stop' | 'redirect' | null; cancel?: (sessionId: string) => void };
const processes = new Map<string, ActiveTurn>();
const preparing = new Set<string>();
const startingProjects = new Map<string, string>();
const checkingComparisons = new Set<string>();
const checkingRuns = new Set<string>();
const applyingRuns = new Set<string>();
const applyingTargets = new Set<string>();
const nativeTurnFolders = new Map<string, string>();
const smokeProcesses = new Set<ChildProcess>();
let shuttingDown = false;
const nativeTurns = new Map<string, NativeTurn>();
const liveTurns = new Map<string, NativeLiveTurn>();
let providers = {} as State['providers'];

function changed() {
  changeTimer ??= setTimeout(() => {
    changeTimer = undefined;
    for (const response of subscribers) {
      if (!response.write('event: update\ndata: {}\n\n')) response.destroy();
    }
  }, 170);
}
function update(run: Run) { run.updated = Date.now(); saveRun(run); changed(); }
function log(run: Run, kind: Log['kind'], text: string) {
  if (!text.trim() && kind !== 'agent') return;
  logs.run(run.id, kind, text.slice(0, 32_000), Date.now());
  changed();
}
function getRun(id: string) {
  const row = db.prepare('SELECT value FROM runs WHERE id=?').get(id) as { value: string } | undefined;
  if (!row) throw new AppError(404, 'Run not found.');
  return JSON.parse(row.value) as Run;
}

function visibleRun(id: string) {
  const run = getRun(id);
  const project = listProjects().find(project => project.id === run.projectId);
  if (isTrashed('chat', id) || (project && isTrashed('project', project.path))) throw new AppError(404, 'Run not found.');
  return run;
}

const notificationsEnabled = () => db.prepare("SELECT value FROM settings WHERE name='notifications'").get()?.value === 1;
function setNotificationsEnabled(enabled: boolean) {
  db.prepare("INSERT INTO settings VALUES ('notifications', ?) ON CONFLICT(name) DO UPDATE SET value=excluded.value").run(Number(enabled));
}

function postNotification(title: string, body: string, query: Record<string, string>) {
  const url = new URL(`http://127.0.0.1:${port}/`);
  url.search = new URLSearchParams(query).toString();
  return macNotification(dashboardBundle, ['post', title, body, url.href]);
}

async function notifyRunOutcome(run: Run) {
  if (!notificationsEnabled() || shuttingDown || run.archivedAt) return;
  const agent = names[run.agent];
  if (run.status === 'waiting') {
    await postNotification(`${agent} needs input`, 'Open the run to respond.', { run: run.id });
  } else if (run.status === 'failed') {
    await postNotification(`${agent} run failed`, 'Open the run to see its activity.', { run: run.id });
  } else if (run.status === 'review' && run.base !== null) {
    const tracked = await git(run.worktree, ['diff', '--quiet', '--no-ext-diff', '--no-textconv', run.base, '--'])
      .then(() => false, error => (error as { code?: number }).code === 1);
    const untracked = !tracked && await git(run.worktree, ['ls-files', '--others', '--exclude-standard', '-z'])
      .then(({ stdout }) => !!stdout, () => false);
    if ((tracked || untracked) && notificationsEnabled() && !shuttingDown) {
      const current = visibleRun(run.id);
      if (current.status === 'review' && !current.archivedAt) {
        await postNotification(`${agent} diff ready for review`, 'Open the run diff in Agent Dashboard.', { run: run.id, view: 'diff' });
      }
    }
  }
}

function getComparison(id: string) {
  const row = db.prepare('SELECT value, smoke FROM comparisons WHERE id=?').get(id) as { value: string; smoke: string | null } | undefined;
  if (!row) throw new AppError(404, 'Comparison not found.');
  const comparison = JSON.parse(row.value) as Comparison;
  const project = listProjects().find(project => project.id === comparison.projectId);
  if (!project || isTrashed('project', project.path) || Object.values(comparison.runs).every(id => isTrashed('chat', id))) {
    throw new AppError(404, 'Comparison not found.');
  }
  return { comparison, smoke: row.smoke ? JSON.parse(row.smoke) as ComparisonSmoke : null };
}
const titleInterval = 2500;
let lastTitleCheck = 0;
let checkingTitles = false;
const renaming = new Set<string>();
function syncNativeTitles(runs: Run[]) {
  if (checkingTitles || Date.now() - lastTitleCheck < titleInterval - 100) return;
  checkingTitles = true;
  lastTitleCheck = Date.now();
  const revisions = new Map(runs.map(run => [run.id, run.nativeTitleRevision]));
  void readNativeTitles(runs).then(names => {
    for (const [id, name] of names) {
      const run = getRun(id);
      if (renaming.has(id) || revisions.get(id) !== run.nativeTitleRevision) continue;
      const title = name.title.trim().replace(/\s+/g, ' ').slice(0, 500);
      if (!title || run.nativeTitleRevision === name.revision) continue;
      run.nativeTitleRevision = name.revision;
      run.title = title;
      run.titleSource = 'native';
      saveRun(run);
      changed();
    }
  }).catch(error => console.error('Unable to read native session titles', error))
    .finally(() => { checkingTitles = false; });
}

const titleTimer = setInterval(() => {
  if (subscribers.size) syncNativeTitles(listRuns());
}, titleInterval);
titleTimer.unref();

let nativeCatalog: Awaited<ReturnType<typeof loadNativeCatalog>> = [];
let catalogCheck: Promise<void> | undefined;
let catalogLoaded = false;
let catalogRevision = 0;
let lastCatalogCheck = 0;
const catalogInterval = 12_000;
function syncNativeCatalog(force = false) {
  if (catalogCheck || (!force && Date.now() - lastCatalogCheck < catalogInterval)) return catalogCheck;
  lastCatalogCheck = Date.now();
  const revision = catalogRevision;
  catalogCheck = loadNativeCatalog(nativeCatalog).then(next => {
    if (revision !== catalogRevision || JSON.stringify(nativeCatalog) === JSON.stringify(next)) return;
    nativeCatalog = next;
    changed();
  }).catch(error => console.error('Unable to read native sessions', error))
    .finally(() => {
      catalogCheck = undefined;
      if (!catalogLoaded) {
        catalogLoaded = true;
        changed();
      }
    });
  return catalogCheck;
}
const catalogTimer = setInterval(() => { if (subscribers.size) void syncNativeCatalog(); }, catalogInterval);
catalogTimer.unref();

function terminate(child: ChildProcess | undefined, signal: NodeJS.Signals) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, signal); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal);
  }
}

function runSmokeCommand(cwd: string, program: string, args: string[]): Promise<CommandSmokeResult> {
  const env = { ...providerEnv };
  for (const { tokenEnv } of listMcps()) if (tokenEnv) delete env[tokenEnv];
  const child = spawn(program, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  smokeProcesses.add(child);
  const started = Date.now();
  const limit = 24_000;
  let output = '';
  let truncated = false;
  let failure = '';
  const collect = (chunk: string) => {
    truncated ||= output.length + chunk.length > limit;
    output = (output + chunk).slice(-limit);
  };
  child.stdout.setEncoding('utf8').on('data', collect);
  child.stderr.setEncoding('utf8').on('data', collect);
  const timeout = setTimeout(() => {
    failure = 'Command timed out after 60 seconds.';
    terminate(child, 'SIGKILL');
    child.stdout.destroy();
    child.stderr.destroy();
  }, 60_000);
  child.on('error', error => { failure = error.message; });
  return new Promise(resolve => child.once('close', (code, signal) => {
    clearTimeout(timeout);
    smokeProcesses.delete(child);
    const passed = !failure && code === 0;
    const detail = failure || (passed ? 'Command completed successfully.' :
      signal ? `Command ended with ${signal}.` : `Command exited with status ${code}.`);
    resolve({ passed, detail, output, truncated, durationMs: Date.now() - started });
  }));
}

for (const run of listRuns()) {
  if (run.status !== 'running') continue;
  run.status = 'stopped';
  log(run, 'system', 'The runner restarted. You can continue this run with a follow-up.');
  update(run);
}

async function refreshProviders() {
  const refreshed = Object.fromEntries(await Promise.all(agents.map(async agent => [agent, await providerStatus(agent)]))) as State['providers'];
  providers = refreshed;
  changed();
  if (refreshed.gemini.backend === 'antigravity') void antigravityModels().then(models => {
    if (providers !== refreshed || !models.length) return;
    refreshed.gemini.models = models;
    changed();
  });
}
await refreshProviders();

function git(path: string, args: string[], maxBuffer = 3_000_000) {
  return execute('git', ['-C', path, ...args], { env: providerEnv, maxBuffer, timeout: 25_000 });
}

async function readSessionWorkspace(cwd: string, expectedWorktree?: string): Promise<SessionWorkspace> {
  try {
    const { stdout: root } = await git(expectedWorktree ?? cwd, ['rev-parse', '--show-toplevel']);
    const worktree = root.slice(0, -1);
    if (expectedWorktree && worktree !== await realpath(expectedWorktree)) return { cwd };
    const branch = await git(worktree, ['symbolic-ref', '--quiet', 'HEAD']).then(
      ({ stdout }) => stdout.trimEnd().replace(/^refs\/heads\//, ''),
      error => { if (error.code === 1) return null; throw error; },
    );
    if (branch !== null) return { cwd, git: { worktree, branch } };
    const { stdout: head } = await git(worktree, ['rev-parse', '--short', 'HEAD']);
    return { cwd, git: { worktree, branch, commit: head.trim() } };
  } catch { return { cwd }; }
}

async function readDiff(run: Run): Promise<Diff> {
  const base = run.base;
  if (base === null) throw new AppError(409, 'This chat has no Git repository.');
  const [summary, tracked, untracked] = await Promise.all([
    git(run.worktree, ['status', '--short']),
    git(run.worktree, ['diff', '--no-ext-diff', '--no-textconv', base, '--']),
    git(run.worktree, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const paths = untracked.stdout.split('\0').filter(Boolean);
  const limit = 450_000;
  let patch = tracked.stdout;
  let truncated = paths.length > 40;
  for (const path of paths.slice(0, 40)) {
    if (patch.length >= limit) { truncated = true; break; }
    try {
      await git(run.worktree, ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--', '/dev/null', path], limit);
    } catch (error) {
      const diffError = error as { code?: string | number; stdout?: string };
      if (diffError.code === 1 || diffError.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        patch += diffError.stdout ?? '';
        truncated ||= diffError.code !== 1;
      } else throw error;
    }
  }
  return { status: summary.stdout, patch: patch.slice(0, limit), truncated: truncated || patch.length > limit };
}

function jiraReferenceHint(prompt: string) {
  const hasJiraLink = /https:\/\/[a-z\d-]+\.atlassian\.net\//i.test(prompt);
  if (!hasJiraLink && !/\b[A-Z][A-Z\d_]+-\d+\b/.test(prompt)) return '';
  return '\n\nFor any Jira ticket referenced in this message, use the configured Jira MCP tools to read the issue. If you cannot access it through Jira MCP, say so.';
}

async function runTurn(run: Run, prompt: string, references: string[] = []) {
  preparing.add(run.id);
  run.status = 'running';
  log(run, 'user', prompt);
  for (const id of references) log(run, 'reference', id);
  update(run);
  try {
    const cli = run.geminiBackend === 'antigravity' ? 'agy' : run.agent;
    const executable = await findCli(cli);
    if (!executable) throw new Error(`Install the ${cli} CLI and make it available on PATH.`);
    const titleHint = !run.titleSource
      ? ' Give this session a concise, descriptive name. Put it on a separate line as SESSION_TITLE: followed by the title, before NEEDS_INPUT if present.'
      : '';
    const attachedRepo = run.chatCwd
      ? '\n\nThe repository attached to this chat is checked out at ' + JSON.stringify(run.worktree) +
        '. Use that directory for repository commands and make repository edits in that worktree.'
      : '';
    const request = prompt + '\n\nIf you cannot continue without me, end your reply with NEEDS_INPUT: followed by the question.' +
      titleHint + attachedRepo + jiraReferenceHint(prompt);
    const referencePaths = await resolveImages(run.agent, references);
    const previousImages = new Set(run.agent === 'codex' ? await generatedFiles(run.sessionId) : []);
    const { args, env } = invocation(run, request, referencePaths);
    const secrets = run.mcps.flatMap(server => {
      const token = server.tokenEnv && env[server.tokenEnv];
      return token ? [token, JSON.stringify(token).slice(1, -1)] : [];
    });
    const redact = (text: string) => secrets.reduce((value, secret) => value.replaceAll(secret, '[redacted]'), text);
    const child = spawn(executable, args, { cwd: run.chatCwd ?? run.worktree, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const active: ActiveTurn = { child, interruption: null };
    processes.set(run.id, active);
    preparing.delete(run.id);
    let attention = false;
    let failed = false;
    let protocolCompleted = false;
    let ending = '';
    let buffer = '';
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(flushTimer);
      flushTimer = undefined;
      if (buffer) log(run, 'agent', redact(buffer));
      buffer = '';
    };
    function receive(event: AgentEvent) {
      if (run.chatCwd && event.sessionId && run.sessionId && event.sessionId !== run.sessionId) {
        failed = true;
        log(run, 'system', 'The agent did not resume the original chat.');
        terminate(child, 'SIGTERM');
        return;
      }
      if (event.sessionId && !run.sessionId) {
        run.sessionId = event.sessionId;
        const latest = getRun(run.id);
        latest.sessionId = event.sessionId;
        update(latest);
      }
      if (event.title) {
        const latest = getRun(run.id);
        const title = redact(event.title).trim().replace(/\s+/g, ' ').slice(0, 100);
        if (title && latest.titleSource !== 'manual' && (latest.title !== title || latest.titleSource !== 'native')) {
          latest.title = title;
          latest.titleSource = 'native';
          saveRun(latest);
          changed();
        }
      }
      attention ||= !!event.attention;
      failed ||= !!event.failed;
      if (!event.kind || event.text === undefined) return;
      if (run.agent === 'gemini' && event.kind === 'agent') {
        buffer += event.text;
        ending = (ending + event.text).slice(-2048);
        if (buffer.length > 4000) flush();
        else flushTimer ??= setTimeout(flush, 240);
      } else {
        flush();
        if (event.kind === 'agent') ending = event.text.slice(-2048);
        log(run, event.kind, redact(event.text));
      }
    }
    if (run.agent === 'gemini') {
      active.cancel = runGemini(child, run, request, env, receive, () => { protocolCompleted = true; });
    } else {
      child.stdin.end();
      const stdout = createInterface({ input: child.stdout });
      stdout.on('line', line => { for (const event of interpret(run.agent, line)) receive(event); });
    }
    const stderr = createInterface({ input: child.stderr });
    stderr.on('line', line => {
      const clean = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
      if (clean.length < 2 || /^(Loaded cached credentials|ExperimentalWarning)/i.test(clean)) return;
      attention ||= blocked(clean);
      log(run, 'system', redact(clean));
    });
    child.on('error', error => { failed = true; log(run, 'system', error.message); });
    child.on('close', async (code, signal) => {
      flush();
      if (run.agent === 'codex' && run.sessionId) await collectCodexImages(run.sessionId, previousImages, id => log(run, 'image', id));
      processes.delete(run.id);
      const latest = getRun(run.id);
      latest.status = active.interruption ? 'stopped' : attention ? 'waiting'
        : failed || (!protocolCompleted && (code !== 0 || signal || run.agent === 'gemini')) ? 'failed'
          : /\bNEEDS_INPUT\s*:/i.test(ending) ? 'waiting' : latest.base === null ? 'reviewed' : 'review';
      const suggested = ending.match(/^SESSION_TITLE:[ \t]*(.+)$/mi)?.[1]?.trim().slice(0, 100);
      if (suggested && !latest.titleSource && latest.status !== 'failed') {
        latest.title = redact(suggested);
        latest.titleSource = 'agent';
      }
      if (latest.status === 'failed') log(latest, 'system', `Agent exited (${signal ?? code ?? 'error'}).`);
      const next = latest.queued;
      const nextImages = latest.queuedImages;
      const nextModel = latest.queuedModel;
      latest.queued = null;
      delete latest.queuedImages;
      delete latest.queuedModel;
      if (next && active.interruption !== 'stop' && latest.sessionId && latest.status !== 'failed') {
        if (nextModel !== undefined) latest.model = nextModel || undefined;
        void runTurn(latest, next, nextImages);
      } else {
        if (next && active.interruption !== 'stop') {
          latest.queued = next;
          latest.queuedModel = nextModel;
          if (nextImages?.length) latest.queuedImages = nextImages;
          log(latest, 'system', 'The follow-up is saved. Send it again once the agent can resume.');
        }
        update(latest);
        void notifyRunOutcome(latest).catch(() => {});
      }
    });
  } catch (error) {
    const latest = getRun(run.id);
    latest.status = 'failed';
    log(latest, 'system', (error as Error).message);
    update(latest);
    void notifyRunOutcome(latest).catch(() => {});
  } finally {
    preparing.delete(run.id);
  }
}

class AppError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const app = Fastify({ logger: false, bodyLimit: 96 * 1024 });
app.addHook('onRequest', async (req, reply) => {
  const { host, origin } = req.headers;
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host ?? '')) return reply.code(403).send({ error: 'Use the local dashboard address.' });
  if (origin && origin !== `http://${host}`) return reply.code(403).send({ error: 'Use the dashboard to make this request.' });
  if (req.headers['sec-fetch-site'] === 'cross-site' && req.url.startsWith('/api/')) {
    return reply.code(403).send({ error: 'Open the dashboard directly.' });
  }
});
app.setErrorHandler((error, _req, reply) => {
  if (error instanceof AppError) return reply.code(error.status).send({ error: error.message });
  if (error instanceof ApplyRunError) return reply.code(409).send({ error: error.message });
  if (error instanceof z.ZodError) return reply.code(400).send({ error: error.issues[0]?.message ?? 'Check the form and try again.' });
  const detail = error as { statusCode?: number; message?: string };
  const status = typeof detail.statusCode === 'number' && detail.statusCode < 500 ? detail.statusCode : 500;
  if (status === 500) console.error(error);
  return reply.code(status).send({ error: status === 500 ? 'The runner could not complete this request.' : detail.message });
});

function dashboardCatalog(runs = listRuns(), trash = listTrash()) {
  const catalog = mergeNativeCatalog(nativeCatalog, listProjects(), runs);
  const trashedProjects = new Set(trash.filter(item => item.kind === 'project').map(item => item.id));
  const trashedChats = new Set(trash.filter(item => item.kind === 'chat').map(item => item.id));
  const projects: Project[] = catalog.projects.filter(project => !trashedProjects.has(project.path))
    .map(project => project.path === chatRoot ? { ...project, historyOnly: true, standalone: true } : project);
  const projectIds = new Set(projects.map(project => project.id));
  const visible = (session: { id: string; projectId: string }) => projectIds.has(session.projectId) && !trashedChats.has(session.id);
  return { projects, runs: runs.filter(visible), nativeSessions: catalog.nativeSessions.filter(visible) };
}

let smokeRunning = false;
app.get('/api/smoke', (_req, reply) => {
  reply.header('Cache-Control', 'no-store');
  return { checkout: root, url: `http://127.0.0.1:${port}/` };
});
app.post('/api/smoke', async (req, reply) => {
  const plan = smokePlan.parse(req.body);
  if (smokeRunning) throw new AppError(409, 'A smoke test is already running.');
  smokeRunning = true;
  reply.header('Cache-Control', 'no-store');
  try { return await smokeTest(plan); }
  finally { smokeRunning = false; }
});

app.get('/api/state', () => {
  const runs = listRuns();
  syncNativeTitles(runs);
  void syncNativeCatalog();
  const trash = listTrash();
  const catalog = dashboardCatalog(runs, trash);
  const visibleIds = new Set(catalog.runs.map(run => run.id));
  const comparisons = (db.prepare('SELECT value FROM comparisons ORDER BY rowid DESC').all() as { value: string }[])
    .map(row => JSON.parse(row.value) as Comparison)
    .filter(comparison => Object.values(comparison.runs).some(id => visibleIds.has(id)))
    .map(comparison => ({ ...comparison, checking: checkingComparisons.has(comparison.id) }));
  return { ...catalog, comparisons, trash, workspaceRoot, mcps: listMcps(), providers,
    nativeSessionsLoading: !catalogLoaded, nativeTurns: Object.fromEntries(nativeTurns), nativeReviews: listNativeReviews() };
});

app.get('/api/notifications', async (_req, reply) => {
  const permission = await macNotification(dashboardBundle, ['status']);
  return reply.header('Cache-Control', 'no-store').send({ enabled: notificationsEnabled(), permission });
});

let changingNotifications = false;
app.put('/api/notifications', async req => {
  const { enabled } = z.strictObject({ enabled: z.boolean() }).parse(req.body);
  if (changingNotifications) throw new AppError(409, 'Finish the current notification permission request first.');
  changingNotifications = true;
  try {
    if (!enabled) setNotificationsEnabled(false);
    const permission = await macNotification(dashboardBundle, [enabled ? 'authorize' : 'status']);
    if (enabled && permission === 'allowed') setNotificationsEnabled(true);
    return { enabled: notificationsEnabled(), permission };
  } finally { changingNotifications = false; }
});

app.post('/api/notifications/test', async () => {
  if (!notificationsEnabled()) throw new AppError(409, 'Turn on notifications before sending a test.');
  const permission = await postNotification('Agent Dashboard notifications', 'Open your notification settings.', { notifications: '1' });
  if (permission !== 'allowed') throw new AppError(409, 'macOS did not accept the notification. Check notification settings and try again.');
  return { ok: true };
});

const trashTarget = z.object({ kind: z.enum(['project', 'chat']), id: z.string().min(1).max(4096) });
app.post('/api/trash', req => {
  const { kind, id } = trashTarget.parse(req.body);
  const { projects, runs, nativeSessions } = dashboardCatalog();
  const chats = [...runs, ...nativeSessions];
  const project = kind === 'project' ? projects.find(project => project.id === id) : undefined;
  const chat = kind === 'chat' ? chats.find(chat => chat.id === id) : undefined;
  if (!project && !chat) throw new AppError(404, kind === 'project' ? 'Project not found.' : 'Chat not found.');
  if (project?.standalone) throw new AppError(409, 'Move individual chats to Trash from this folder.');
  const active = (id: string) => preparing.has(id) || processes.has(id) || checkingRuns.has(id) || applyingRuns.has(id) ||
    renaming.has(id) || nativeTurns.get(id)?.status === 'running';
  if ((project && ([...startingProjects.values()].includes(project.path) ||
      chats.some(chat => chat.projectId === project.id && active(chat.id)))) || (chat && active(chat.id))) {
    throw new AppError(409, 'Wait for the active chat to finish or stop it before moving this to Trash.');
  }
  const title = project?.name ?? chat!.title;
  const detail = project?.path ?? `${names[chat!.agent]} · ${projects.find(project => project.id === chat!.projectId)?.name ?? 'Project'}`;
  db.prepare('INSERT INTO dashboard_trash VALUES (?, ?, ?, ?, ?) ON CONFLICT(kind, id) DO NOTHING')
    .run(kind, project?.path ?? id, title, detail, Date.now());
  changed();
  return { ok: true };
});

app.post('/api/trash/restore', req => {
  const { kind, id } = trashTarget.parse(req.body);
  restoreTrash(kind, id);
  changed();
  return { ok: true };
});
app.post('/api/providers/refresh', async () => { await refreshProviders(); return providers; });
app.get('/api/events', (req, reply) => {
  reply.hijack();
  const response = reply.raw;
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  response.write('event: update\ndata: {}\n\n');
  subscribers.add(response);
  const heartbeat = setInterval(() => {
    if (!response.write(': heartbeat\n\n')) response.destroy();
  }, 20_000);
  response.once('close', () => { clearInterval(heartbeat); subscribers.delete(response); });
});

const idSchema = z.uuid();
const promptSchema = z.string().trim().min(1, 'Write a task or follow-up.').max(16_000);
const referenceSchema = z.array(idSchema).max(4, 'Attach up to four images.').default([]);
async function resolveImages(agent: Run['agent'], ids: string[]) {
  if (ids.length && agent !== 'codex') throw new AppError(400, 'Reference images are available in Codex chats.');
  return Promise.all(ids.map(async id => {
    const image = await chatImages.find(id);
    if (!image) throw new AppError(400, 'A reference image is unavailable. Attach it again.');
    return image.path;
  }));
}
async function collectCodexImages(threadId: string, previous: Set<string>, receive: (id: string) => void) {
  const paths = (await generatedFiles(threadId)).filter(path => !previous.has(path));
  // Emit the images in creation order when multiple generations finish in one turn.
  const files = await Promise.all(paths.map(async path => ({ path, at: (await stat(path).catch(() => undefined))?.mtimeMs ?? 0 })));
  for (const { path } of files.sort((a, b) => a.at - b.at).slice(-16)) {
    const id = await chatImages.generated(threadId, path).catch(() => undefined);
    if (id) receive(id);
  }
}
app.addContentTypeParser(['image/png', 'image/jpeg', 'image/webp'], { parseAs: 'buffer', bodyLimit: maxUploadBytes }, (_req, body, done) => done(null, body));
app.post('/api/images', { bodyLimit: maxUploadBytes }, async (req, reply) => {
  if (!Buffer.isBuffer(req.body) || req.body.length > maxUploadBytes) throw new AppError(400, 'Choose a PNG, JPEG, or WebP up to 10 MB.');
  const id = await chatImages.put(req.body);
  if (!id) throw new AppError(400, 'Choose a valid PNG, JPEG, or WebP reference image.');
  return reply.code(201).send({ id });
});
app.get('/api/images/:id', async (req, reply) => {
  const { id } = z.object({ id: idSchema }).parse(req.params);
  const image = await chatImages.find(id);
  if (!image) throw new AppError(404, 'Image unavailable.');
  const file = await open(image.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  return reply.type('image/' + image.type).header('X-Content-Type-Options', 'nosniff')
    .header('Cache-Control', 'private, max-age=86400').header('Content-Disposition', `inline; filename="codex-image.${image.type}"`)
    .send(file.createReadStream());
});
app.get('/api/project-folders', req => {
  const { path } = z.object({ path: z.string().max(4096) }).parse(req.query);
  return completeProjectFolders(path);
});

app.get('/api/repositories', async () => {
  const repositories = await discoverRepositories();
  const trashed = new Set(listTrash().filter(item => item.kind === 'project').map(item => item.id));
  return repositories.filter(repository => !trashed.has(repository.path));
});

let choosingFolder = false;
app.post('/api/project-folders/choose', async (_req, reply) => {
  const bundle = join(root, 'Agent Dashboard.app');
  const executable = join(bundle, 'Contents', 'MacOS', 'AgentDashboard');
  if (process.platform !== 'darwin' || !existsSync(executable)) {
    throw new AppError(503, 'The Mac folder picker is unavailable. Type a path to use autocomplete.');
  }
  if (choosingFolder) throw new AppError(409, 'The folder picker is already open.');
  choosingFolder = true;
  const controller = new AbortController();
  const closed = () => { if (!reply.raw.writableEnded) controller.abort(); };
  reply.raw.once('close', closed);
  let exchange: string | undefined;
  try {
    const directory = await defaultPickerDirectory();
    exchange = await mkdtemp(join(tmpdir(), 'agent-dashboard-picker-'));
    const responsePath = join(exchange, 'response.json');
    await writeFile(responsePath, '', { mode: 0o600 });
    await execute('/usr/bin/open', ['-n', '-W', '--stdout', responsePath, '-a', bundle, '--args', '--choose-folder', directory, exchange], {
      env: providerEnv, signal: controller.signal, maxBuffer: 16_384,
    });
    const path = z.string().nullable().parse(JSON.parse(await readFile(responsePath, 'utf8')));
    return { path };
  } catch {
    throw new AppError(503, 'The Mac folder picker could not open. Type a path to use autocomplete.');
  } finally {
    if (exchange) await rm(exchange, { recursive: true, force: true });
    choosingFolder = false;
    reply.raw.off('close', closed);
  }
});

async function resolveRepository(input: string) {
  const entered = expandHome(input);
  if (!isAbsolute(entered)) throw new AppError(400, 'Enter an absolute path to a local Git repository.');
  try {
    const { stdout } = await git(await realpath(entered), ['rev-parse', '--show-toplevel']);
    const path = await realpath(stdout.trimEnd());
    const { stdout: head } = await git(path, ['rev-parse', '--verify', 'HEAD']);
    return { path, base: head.trim() };
  } catch { throw new AppError(400, 'Choose a local Git repository with at least one commit.'); }
}

function registerProject(path: string, name?: string) {
  const project = { id: randomUUID(), name: name || basename(path), path };
  db.prepare('INSERT INTO projects (id, path, name) VALUES (?, ?, ?) ON CONFLICT(path) DO NOTHING')
    .run(project.id, project.path, project.name);
  return db.prepare('SELECT * FROM projects WHERE path=?').get(path) as SavedProject;
}

app.post('/api/projects', async (req, reply) => {
  const input = z.object({ path: z.string().trim().min(1).max(4096), name: z.string().trim().max(80).optional() }).parse(req.body);
  const { path } = await resolveRepository(input.path);
  const project = registerProject(path, input.name);
  restoreTrash('project', path);
  changed();
  return reply.code(201).send(project);
});
app.post('/api/mcps', async (req, reply) => {
  const input = z.object({
    name: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, 'Use letters, numbers, hyphens, or underscores for the MCP name.'),
    url: z.url().max(2000),
    tokenEnv: z.string().trim().regex(/^(?:[a-zA-Z_][a-zA-Z0-9_]*)?$/, 'Enter an environment variable name for the token.').default(''),
  }).parse(req.body);
  const url = new URL(input.url);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new AppError(400, 'Use an HTTPS MCP URL or local HTTP endpoint, with credentials in a token environment variable.');
  }
  if (listMcps().some(server => server.name === input.name)) throw new AppError(409, 'That connection name is already in use.');
  const mcp = { id: randomUUID(), ...input };
  db.prepare('INSERT INTO mcps VALUES (?, ?, ?, ?)').run(mcp.id, mcp.name, mcp.url, mcp.tokenEnv);
  changed();
  return reply.code(201).send(mcp);
});
app.delete('/api/mcps/:id', async req => {
  const id = idSchema.parse((req.params as { id: string }).id);
  db.prepare('DELETE FROM mcps WHERE id=?').run(id);
  changed();
  return { ok: true };
});

const modelSchema = z.string().trim().max(256).regex(/^(?:[^\s\p{Cc}-][^\s\p{Cc}]*)?$/u, 'Enter a model ID without spaces.').optional();

const sessionInput = z.object({
  model: modelSchema,
  agent: z.enum(agents), task: promptSchema, mcpIds: z.array(idSchema).max(32).default([]), references: referenceSchema,
});
app.get('/api/catch-up/:source', async (req, reply) => {
  const { source } = z.object({ source: z.enum(['jira', 'github']) }).parse(req.params);
  reply.header('Cache-Control', 'no-store');
  try { return await (source === 'jira' ? listJiraCatchUp(data) : listGitHubCatchUp()); }
  catch (error) {
    if (error instanceof JiraIntakeError) throw new AppError(error.status, error.message);
    if (error instanceof GitHubReviewError) throw new AppError(502, error.message);
    throw error;
  }
});

app.post('/api/catch-up/related', async (req, reply) => {
  const { tickets, pulls, commentLinks } = z.object({
    tickets: z.array(z.string().max(2048).refine(url => !!jiraIssueLink(url))).max(500),
    pulls: z.array(z.string().max(2048).refine(url => !!githubPullRequest(url))).max(500),
    commentLinks: z.array(z.object({ ticket: z.string().max(2048).refine(url => !!jiraIssueLink(url)),
      pull: z.string().max(2048).refine(url => !!githubPullRequest(url)) })).max(500).default([]),
  }).parse(req.body);
  reply.header('Cache-Control', 'no-store');
  const canonicalTickets = [...new Map(tickets.map(url => {
    const ticket = jiraIssueLink(url)!;
    return [ticket.url, ticket] as const;
  })).values()];
  return loadCatchUpRelations(canonicalTickets, pulls, listRuns(), commentLinks.map(link => ({ ticket: jiraIssueLink(link.ticket)!.url, pull: githubPullRequest(link.pull)!.url })));
});

app.get('/api/jira/issues', async (req, reply) => {
  const { scope } = z.object({ scope: z.enum(['assigned', 'recent', 'all-assigned']).default('assigned') }).parse(req.query);
  reply.header('Cache-Control', 'no-store');
  try { return await (scope === 'all-assigned' ? listAssignedJiraIssues(data) : listJiraIssues(data, scope)); }
  catch (error) {
    if (error instanceof JiraIntakeError) throw new AppError(error.status, error.message);
    throw error;
  }
});

app.post('/api/jira/issue', async (req, reply) => {
  const { url } = z.object({ url: z.string().trim().max(2048) }).strict().parse(req.body);
  const ticket = jiraIssueLink(url);
  if (!ticket) throw new AppError(400, 'Enter a Jira Cloud ticket URL.');
  reply.header('Cache-Control', 'no-store');
  try { return await importJiraIssue(data, ticket); }
  catch (error) {
    if (error instanceof JiraIntakeError) throw new AppError(error.status, error.message);
    throw error;
  }
});

const repositoryPathSchema = z.string().trim().min(1).max(4096);
const repositoryInput = sessionInput.extend({
  projectId: idSchema.optional(), repositoryPath: repositoryPathSchema.optional(),
  jiraIssueUrl: z.string().trim().max(2048).refine(url => !!jiraIssueLink(url), 'Enter a Jira Cloud ticket URL.').optional(),
  githubPullRequestUrl: z.string().trim().max(2048).refine(url => !!githubPullRequest(url), 'Enter a GitHub pull request URL.').optional(),
  workspaceMode: z.enum(['local', 'worktree']).default('worktree'),
  allowGitWrites: z.boolean().default(false),
}).refine(value => Boolean(value.projectId) !== Boolean(value.repositoryPath), 'Choose a Git repository for this run.')
  .refine(value => !value.allowGitWrites || (value.workspaceMode === 'local' && value.agent === 'codex'),
    'Git write permission is available for Codex in a local checkout.');

function selectedMcps(ids: string[]) {
  const mcps = listMcps().filter(server => ids.includes(server.id));
  if (mcps.length !== new Set(ids).size) throw new AppError(400, 'An MCP connection was removed. Reselect the connections.');
  return mcps;
}

async function createRunWorktree(repository: { path: string; base: string }, id: string) {
  const directory = join(data, 'runs', id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const worktree = join(directory, 'worktree');
  try { await git(repository.path, ['worktree', 'add', '--detach', worktree, repository.base]); }
  catch (error) {
    await git(repository.path, ['worktree', 'remove', '--force', worktree]).catch(() => {});
    await rmdir(directory).catch(() => {});
    throw error;
  }
  return worktree;
}

function newRun(id: string, project: SavedProject, input: Pick<z.infer<typeof sessionInput>, 'agent' | 'task' | 'model'>,
  mcps: Mcp[], worktree: string, base: string | null): Run {
  const now = Date.now();
  return {
    id, projectId: project.id, agent: input.agent, model: input.model || undefined, title: input.task.split('\n')[0].slice(0, 90), task: input.task,
    status: 'running', updated: now, created: now, worktree, base, sessionId: null, mcps, queued: null,
    geminiBackend: input.agent === 'gemini' ? providers.gemini.backend : undefined,
  };
}

function requireProvider(agent: Run['agent']) {
  if (providers[agent]?.auth === 'sign-in-required') throw new AppError(409, `Sign in to ${names[agent]} with the official CLI, then refresh agent status.`);
  if (!providers[agent]?.installed) throw new AppError(409, `Install the ${names[agent]} CLI, then refresh agent status.`);
}

async function startSession(input: z.infer<typeof sessionInput>, repository?: z.infer<typeof repositoryInput>) {
  if (processes.size + preparing.size >= 3) throw new AppError(409, 'Three runs are already active. Try again when one finishes.');
  const savedProject = repository?.projectId ? listProjects().find(candidate => candidate.id === repository.projectId) : undefined;
  if (repository?.projectId && !savedProject) throw new AppError(404, 'Project not found.');
  const mcps = selectedMcps(input.mcpIds);
  requireProvider(input.agent);
  const id = randomUUID();
  preparing.add(id);
  try {
    await resolveImages(input.agent, input.references);
    let project: SavedProject;
    let worktree: string;
    let base: string | null = null;
    if (repository) {
      const gitRepo = await resolveRepository(savedProject?.path ?? repository.repositoryPath!);
      if (isTrashed('project', gitRepo.path)) throw new AppError(409, 'Restore this project from Trash before starting a run.');
      startingProjects.set(id, gitRepo.path);
      base = gitRepo.base;
      if (repository.workspaceMode === 'local') {
        worktree = gitRepo.path;
        if (applyingTargets.has(worktree)) throw new AppError(409, 'Wait for the comparison patch to finish applying to this checkout.');
        if (repository.allowGitWrites) {
          const metadata = await stat(join(worktree, '.git')).catch(() => undefined);
          if (!metadata?.isDirectory() || await realpath(join(worktree, '.git')) !== join(worktree, '.git')) {
            throw new AppError(400, 'For Git write access, select the original repository checkout with its own .git directory.');
          }
        }
      } else {
        worktree = await createRunWorktree(gitRepo, id);
      }
      project = savedProject ?? registerProject(gitRepo.path);
    } else {
      worktree = join(chatRoot, id);
      await mkdir(worktree, { recursive: true, mode: 0o700 });
      project = registerProject(chatRoot, 'Standalone chats');
    }
    const run: Run = {
      ...newRun(id, project, input, mcps, worktree, base),
      githubPullRequest: repository?.githubPullRequestUrl ? githubPullRequest(repository.githubPullRequestUrl)?.url : undefined,
      jiraIssue: repository?.jiraIssueUrl ? jiraIssueLink(repository.jiraIssueUrl) ?? undefined : undefined,
      workspaceMode: repository?.workspaceMode, allowGitWrites: repository?.allowGitWrites || undefined,
    };
    saveRun(run);
    void runTurn(run, input.task, input.references);
    return run;
  } catch (error) {
    preparing.delete(id);
    throw error;
  } finally {
    startingProjects.delete(id);
  }
}

app.post('/api/runs', async (req, reply) => {
  const input = repositoryInput.parse(req.body);
  return reply.code(201).send(await startSession(input, input));
});

app.post('/api/chats', async (req, reply) => reply.code(201).send(await startSession(sessionInput.strict().parse(req.body))));

const comparisonInput = sessionInput.pick({ task: true, mcpIds: true }).extend({
  repositoryPath: repositoryPathSchema, claudeModel: modelSchema, codexModel: modelSchema,
}).strict();

app.post('/api/comparisons', async (req, reply) => {
  const input = comparisonInput.parse(req.body);
  if (processes.size + preparing.size > 1) throw new AppError(409, 'A comparison needs two available run slots. Try again when another run finishes.');
  const mcps = selectedMcps(input.mcpIds);
  for (const agent of comparisonAgents) requireProvider(agent);
  const id = randomUUID();
  const ids = { claude: randomUUID(), codex: randomUUID() };
  preparing.add(ids.claude);
  preparing.add(ids.codex);
  try {
    const repository = await resolveRepository(input.repositoryPath);
    if (isTrashed('project', repository.path)) throw new AppError(409, 'Restore this project from Trash before starting a comparison.');
    startingProjects.set(id, repository.path);
    const worktrees: string[] = [];
    let runs: Run[];
    let comparison: Comparison;
    try {
      for (const agent of comparisonAgents) worktrees.push(await createRunWorktree(repository, ids[agent]));
      db.exec('BEGIN');
      try {
        const project = registerProject(repository.path);
        runs = comparisonAgents.map((agent, index) => ({
          ...newRun(ids[agent], project, { agent, task: input.task, model: input[`${agent}Model`] }, mcps, worktrees[index], repository.base),
          workspaceMode: 'worktree',
        }));
        comparison = { id, projectId: project.id, task: input.task, base: repository.base, created: Date.now(), runs: ids };
        for (const run of runs) saveRun(run);
        db.prepare('INSERT INTO comparisons (id, value) VALUES (?, ?)').run(comparison.id, JSON.stringify(comparison));
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } catch (error) {
      for (const worktree of worktrees) {
        try {
          await git(repository.path, ['worktree', 'remove', '--force', worktree]);
          await rmdir(dirname(worktree));
        } catch (cleanupError) { console.error(cleanupError); }
      }
      console.error(error);
      throw new AppError(409, 'Could not prepare both comparison worktrees. Check the repository and try again.');
    }
    for (const run of runs) void runTurn(run, input.task);
    return reply.code(201).send(comparison);
  } catch (error) {
    preparing.delete(ids.claude);
    preparing.delete(ids.codex);
    throw error;
  } finally {
    startingProjects.delete(id);
  }
});

const comparisonIdParams = z.object({ id: idSchema });
const branchApplyInput = z.object({ agent: z.enum(comparisonAgents), path: z.string().min(1).max(4096) });
const branchApplyConfirm = branchApplyInput.extend({ token: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

function withinCheckout(path: string, checkout: string) {
  const child = relative(checkout, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith('../');
}

async function comparisonTargets(id: string) {
  const { comparison } = getComparison(id);
  const project = listProjects().find(project => project.id === comparison.projectId)!;
  try { return { comparison, targets: await branchCheckouts(project.path), preferredPath: project.path }; }
  catch { throw new AppError(409, 'Git could not read the project’s branch checkouts. Check that the repository is available.'); }
}

app.get('/api/comparisons/:id/apply-targets', async (req, reply) => {
  const { targets, preferredPath } = await comparisonTargets(comparisonIdParams.parse(req.params).id);
  return reply.header('Cache-Control', 'no-store').send({ targets, preferredPath });
});

async function comparisonApplication(id: string, input: z.infer<typeof branchApplyInput>, token?: string) {
  const { comparison, targets } = await comparisonTargets(id);
  const target = targets.find(target => target.path === input.path);
  if (!target) throw new AppError(409, 'Choose an available checkout with a branch from this repository.');
  const run = visibleRun(comparison.runs[input.agent]);
  if (run.status === 'running' || preparing.has(run.id) || processes.has(run.id) || checkingRuns.has(run.id) || applyingRuns.has(run.id)) {
    throw new AppError(409, 'Wait for the source run and its smoke tests to finish.');
  }
  if (run.worktree === target.path) throw new AppError(409, 'Choose a branch checkout other than the source worktree.');
  const targetActive = [...startingProjects.values()].includes(target.path) ||
    listRuns().some(run => run.worktree === target.path && run.status === 'running') ||
    [...nativeTurnFolders.values()].some(path => withinCheckout(path, target.path));
  if (applyingTargets.has(target.path) || targetActive) {
    throw new AppError(409, 'Wait for active work in the target checkout to finish.');
  }
  if (!token) return reviewRunPatch(run, target);
  applyingTargets.add(target.path);
  applyingRuns.add(run.id);
  try {
    const { files } = await reviewRunPatch(run, target, token);
    changed();
    return { target, files };
  } finally {
    applyingTargets.delete(target.path);
    applyingRuns.delete(run.id);
  }
}

app.post('/api/comparisons/:id/apply-preview', async (req, reply) => {
  const input = branchApplyInput.strict().parse(req.body);
  const preview = await comparisonApplication(comparisonIdParams.parse(req.params).id, input);
  return reply.header('Cache-Control', 'no-store').send(preview);
});

app.post('/api/comparisons/:id/apply', async req => {
  const input = branchApplyConfirm.parse(req.body);
  return comparisonApplication(comparisonIdParams.parse(req.params).id, input, input.token);
});

const commandInput = z.object({
  program: z.string().trim().min(1, 'Enter a smoke test program.').max(4096)
    .refine(value => !/[\p{Cc}]/u.test(value) && (isAbsolute(value) || !/\s/u.test(value)),
      'Enter one executable. Put arguments in the arguments field.'),
  args: z.array(z.string().max(4000).refine(arg => !arg.includes('\0'))).max(32),
}).strict();

app.get('/api/comparisons/:id/smoke', (req, reply) => {
  const { smoke } = getComparison(idSchema.parse((req.params as { id: string }).id));
  return reply.header('Cache-Control', 'no-store').send({ smoke });
});

app.post('/api/comparisons/:id/smoke', async req => {
  const { comparison } = getComparison(idSchema.parse((req.params as { id: string }).id));
  const { program, args } = commandInput.parse(req.body);
  if (checkingComparisons.has(comparison.id)) throw new AppError(409, 'Smoke tests are already running for this comparison.');
  const claude = visibleRun(comparison.runs.claude);
  const codex = visibleRun(comparison.runs.codex);
  const runs = [claude, codex];
  if (runs.some(run => run.status === 'running' || preparing.has(run.id) || processes.has(run.id) || applyingRuns.has(run.id))) {
    throw new AppError(409, 'Wait for both agents to finish before running smoke tests.');
  }
  checkingComparisons.add(comparison.id);
  for (const run of runs) checkingRuns.add(run.id);
  changed();
  try {
    const claudeResult = await runSmokeCommand(claude.worktree, program, args);
    if (shuttingDown) throw new AppError(503, 'The runner stopped before the comparison smoke tests finished.');
    const codexResult = await runSmokeCommand(codex.worktree, program, args);
    if (shuttingDown) throw new AppError(503, 'The runner stopped before the comparison smoke tests finished.');
    const smoke: ComparisonSmoke = { program, args, at: Date.now(), results: { claude: claudeResult, codex: codexResult } };
    db.prepare('UPDATE comparisons SET smoke=? WHERE id=?').run(JSON.stringify(smoke), comparison.id);
    return { smoke };
  } finally {
    checkingComparisons.delete(comparison.id);
    for (const run of runs) checkingRuns.delete(run.id);
    changed();
  }
});

app.post('/api/runs/:id/repository', async req => {
  const id = idSchema.parse((req.params as { id: string }).id);
  const { repositoryPath } = z.object({ repositoryPath: z.string().trim().min(1).max(4096) }).parse(req.body);
  const run = visibleRun(id);
  if (run.base !== null) throw new AppError(409, 'This chat already has a repository.');
  if (run.archivedAt) throw new AppError(409, 'Restore this chat before attaching a repository.');
  if (run.status === 'running' || preparing.has(id)) throw new AppError(409, 'Wait for the current reply to finish before attaching a repository.');

  preparing.add(id);
  let worktree: string | undefined;
  let path: string | undefined;
  try {
    const repository = await resolveRepository(repositoryPath);
    path = repository.path;
    if (isTrashed('project', path)) throw new AppError(409, 'Restore this project from Trash before attaching it.');
    startingProjects.set(id, path);
    worktree = await mkdtemp(join(run.worktree, 'repo-'));
    await git(path, ['worktree', 'add', '--detach', worktree, repository.base]);
    const project = registerProject(path);
    const next = { ...getRun(id), projectId: project.id, chatCwd: run.worktree, worktree, base: repository.base };
    update(next);
    return next;
  } catch (error) {
    if (worktree && path) {
      await git(path, ['worktree', 'remove', worktree]).catch(() => {});
      await rmdir(worktree).catch(() => {});
    }
    if (error instanceof AppError) throw error;
    throw new AppError(409, 'Could not create a worktree for this chat. Check that both folders are available.');
  } finally {
    preparing.delete(id);
    startingProjects.delete(id);
  }
});
app.get('/api/runs/:id/logs', req => {
  const run = visibleRun(idSchema.parse((req.params as { id: string }).id));
  const after = z.coerce.number().int().min(0).default(0).parse((req.query as { after?: string }).after);
  return db.prepare('SELECT id, kind, text, at FROM logs WHERE run=? AND id>? ORDER BY id LIMIT 250').all(run.id, after);
});
app.get('/api/runs/:id/workspace', async (req, reply) => {
  const run = visibleRun(idSchema.parse((req.params as { id: string }).id));
  reply.header('Cache-Control', 'no-store');
  return run.base === null ? { cwd: run.worktree } : readSessionWorkspace(run.chatCwd ?? run.worktree, run.worktree);
});
app.patch('/api/runs/:id/github-review', req => {
  const run = visibleRun(idSchema.parse((req.params as { id: string }).id));
  if (run.base === null) throw new AppError(409, 'Attach a repository before linking a pull request.');
  const { url } = z.object({ url: z.string().trim().max(512).nullable() }).strict().parse(req.body);
  const pull = url === null ? null : githubPullRequest(url);
  if (url !== null && !pull) throw new AppError(400, 'Enter a GitHub pull request URL.');
  if (pull) run.githubPullRequest = pull.url;
  else delete run.githubPullRequest;
  saveRun(run);
  changed();
  return { url: pull?.url ?? null };
});

app.get('/api/runs/:id/github-review', async (req, reply) => {
  const run = visibleRun(idSchema.parse((req.params as { id: string }).id));
  const pull = run.githubPullRequest && githubPullRequest(run.githubPullRequest);
  if (!pull || run.base === null) throw new AppError(404, 'Link a GitHub pull request to this run first.');
  reply.header('Cache-Control', 'no-store');
  try { return await loadGitHubReview(pull); }
  catch (error) {
    if (error instanceof GitHubReviewError) throw new AppError(502, error.message);
    throw error;
  }
});

app.get('/api/runs/:id/github-status', async (req, reply) => {
  const run = visibleRun(idSchema.parse((req.params as { id: string }).id));
  const pull = run.githubPullRequest && githubPullRequest(run.githubPullRequest);
  if (!pull || run.base === null) throw new AppError(404, 'Link a GitHub pull request to this run first.');
  reply.header('Cache-Control', 'no-store');
  try { return { ...await loadGitHubPullStatus(pull), url: pull.url }; }
  catch (error) {
    if (error instanceof GitHubReviewError) throw new AppError(502, error.message);
    throw error;
  }
});

app.get('/api/runs/:id/diff', async req => {
  const run = visibleRun(idSchema.parse((req.params as { id: string }).id));
  if (run.base === null) throw new AppError(409, 'This chat has no Git repository.');
  try { return await readDiff(run); }
  catch (error) {
    if ((error as { code?: string }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new AppError(413, 'This diff is too large for the browser. Review it in the run workspace.');
    }
    throw new AppError(409, 'Git could not read this workspace. Check that its worktree still exists.');
  }
});
function getNativeSession(id: string) {
  const { nativeSessions } = dashboardCatalog();
  const session = nativeSessions.find(candidate => candidate.id === id);
  if (!session) throw new AppError(404, 'Native session not found.');
  return session;
}

const nativeId = z.object({ id: z.string().min(1).max(200) });
app.get('/api/native-sessions/:id/workspace', async (req, reply) => {
  const { id } = nativeId.parse(req.params);
  const session = getNativeSession(id);
  reply.header('Cache-Control', 'no-store');
  return readSessionWorkspace(session.cwd);
});
app.get('/api/native-sessions/:id/diff', async (req, reply) => {
  const { id } = nativeId.parse(req.params);
  const { turn } = z.object({ turn: z.union([z.uuid(), z.literal('recorded')]).optional() }).parse(req.query);
  const session = getNativeSession(id);
  const turns = db.prepare(`SELECT ${nativeReviewFields} FROM native_diffs WHERE session=? ORDER BY at DESC`).all(id) as NativeReview[];
  const selected = turn ?? turns.find(candidate => candidate.files > 0)?.id ?? turns[0]?.id ?? 'recorded';
  reply.header('Cache-Control', 'no-store');
  if (selected === 'recorded') {
    try { return { turns, selected, diff: await recordedNativeDiff(session) }; }
    catch { throw new AppError(502, 'The original agent could not load its recorded edits.'); }
  }
  const row = db.prepare('SELECT value FROM native_diffs WHERE session=? AND turn=?').get(id, selected) as { value: string } | undefined;
  if (!row) throw new AppError(404, 'This follow-up has no saved diff.');
  return { turns, selected, diff: JSON.parse(row.value) as Diff };
});

app.post('/api/native-sessions/:id/diffs/:turn/review', req => {
  const { id, turn } = nativeId.extend({ turn: z.uuid() }).parse(req.params);
  const result = db.prepare('UPDATE native_diffs SET reviewed_at=COALESCE(reviewed_at, ?) WHERE session=? AND turn=? AND files>0')
    .run(Date.now(), id, turn);
  if (!result.changes) throw new AppError(404, 'This follow-up has no diff to review.');
  changed();
  return { ok: true };
});

app.get('/api/native-sessions/:id/live', async (req, reply) => {
  const { id } = nativeId.parse(req.params);
  const turn = nativeTurns.get(id);
  if (!turn) getNativeSession(id);
  reply.header('Cache-Control', 'no-store');
  return { turn, live: liveTurns.get(id) };
});

app.post('/api/native-sessions/:id/follow-up', async (req, reply) => {
  const { id } = nativeId.parse(req.params);
  const { prompt, references, model } = z.object({ prompt: promptSchema, references: referenceSchema, model: modelSchema }).parse(req.body);
  const request = prompt + jiraReferenceHint(prompt);
  const session = getNativeSession(id);
  if (session.archivedAt) throw new AppError(409, 'Restore this chat in its original agent before continuing.');
  if ([...applyingTargets].some(path => withinCheckout(session.cwd, path))) {
    throw new AppError(409, 'Wait for the comparison patch to finish applying to this checkout.');
  }
  if (!idSchema.safeParse(session.sessionId).success) throw new AppError(409, 'This chat has no supported native session ID.');
  if (processes.has(id) || preparing.has(id)) throw new AppError(409, 'Wait for the current reply before sending another follow-up.');
  if (processes.size + preparing.size >= 3) throw new AppError(409, 'Three runs are already active. Try again when one finishes.');
  preparing.add(id);
  nativeTurnFolders.set(id, session.cwd);
  try {
    const referencePaths = await resolveImages(session.agent, references);
    if (!(await stat(session.cwd).catch(() => undefined))?.isDirectory()) {
      throw new AppError(409, 'The original working folder is unavailable.');
    }
    const executable = await findCli(session.geminiBackend === 'antigravity' ? 'agy' : session.agent);
    if (!executable) throw new AppError(503, 'Install the original agent’s CLI before continuing this chat.');
    const snapshot = await snapshotNativeWorktree(session.cwd).catch(() => undefined);
    const turn: NativeTurn = { id: randomUUID(), status: 'running' };
    const live: NativeLiveTurn = { id: turn.id, prompt, activity: 'Resuming conversation…', replies: [],
      ...(references.length ? { references } : {}) };
    liveTurns.set(id, live);
    nativeTurns.set(id, turn);
    changed();

    const output: NativeOutput = {
      text(key, text, replace) {
        const entry = live.replies.find(item => item.id === key);
        if (entry) entry.text = (replace ? text : entry.text + text).slice(0, 64_000);
        else {
          live.replies.push({ id: key, text: text.slice(0, 64_000) });
          if (live.replies.length > 24) live.replies.shift();
        }
      },
      activity(text) { live.activity = text; },
      async image(path, result) {
        const image = await chatImages.generated(session.sessionId, path, result);
        if (image && !live.images?.includes(image)) (live.images ??= []).push(image);
      },
    };

    let active: ActiveTurn | undefined;
    let permissionDenied = false;
    let signInRequired = false;
    let modelError: string | undefined;
    function attach(child?: ChildProcess, cancel?: () => void) {
      active = { child, interruption: null, cancel };
      processes.set(id, active);
    }
    function inspect(text: string | undefined) {
      permissionDenied ||= blocked(text);
      signInRequired ||= /not logged in|not authenticated|please (?:log|sign) in|invalid api key|authentication required/i.test(text ?? '');
    }
    async function finish(failed: boolean, conflict?: CodexChatInUse) {
      preparing.add(id);
      processes.delete(id);
      let files = 0;
      if (snapshot) {
        try {
          if (!conflict) {
            live.activity = 'Capturing worktree changes…';
            const diff = await snapshot.finish();
            files = diffFileCount(diff);
            db.prepare('INSERT INTO native_diffs (session, turn, at, value, files) VALUES (?, ?, ?, ?, ?)')
              .run(id, turn.id, Date.now(), JSON.stringify(diff), files);
            db.prepare(`DELETE FROM native_diffs WHERE session=? AND (files=0 OR reviewed_at IS NOT NULL)
              AND turn NOT IN (SELECT turn FROM native_diffs WHERE session=? ORDER BY at DESC LIMIT 20)`).run(id, id);
          }
        } catch { /* Native recorded edits can still be reviewed where available. */ }
        finally { await snapshot.discard().catch(() => {}); }
      }
      preparing.delete(id);
      nativeTurnFolders.delete(id);
      turn.status = active?.interruption ? 'stopped' : failed || permissionDenied ? 'failed' : 'completed';
      if (turn.status === 'failed') {
        if (conflict || modelError) turn.notStarted = true;
        turn.error = conflict?.message ?? modelError ?? (signInRequired ? 'Sign in to the original agent and try again.'
          : permissionDenied ? 'The agent needs a tool permission. Open the chat in its original agent to continue.'
            : 'The agent could not finish this follow-up. Check the saved chat before retrying.');
      }
      setTimeout(() => { if (liveTurns.get(id) === live) liveTurns.delete(id); }, 60_000).unref();
      changed();
      if (notificationsEnabled() && !shuttingDown) {
        if (turn.status === 'failed' && !turn.notStarted) {
          void postNotification(`${names[session.agent]} reply failed`, 'Open the session to see its activity.', { session: id }).catch(() => {});
        } else if (turn.status === 'completed' && files > 0) {
          void postNotification(`${names[session.agent]} diff ready for review`, 'Open the follow-up diff in Agent Dashboard.', { review: turn.id }).catch(() => {});
        }
      }
      void syncNativeCatalog(true);
    }
    if (session.agent === 'codex') {
      const cancel = new AbortController();
      attach(undefined, () => cancel.abort());
      void streamCodexTurn(session, executable, request, output, cancel.signal,
        child => { if (active) active.child = child; }, referencePaths, model)
        .then(() => finish(false), error => {
          inspect(error instanceof Error ? error.message : undefined);
          return finish(true, error instanceof CodexChatInUse ? error : undefined);
        });
    } else if (session.agent === 'gemini') {
      const env = signedInEnv();
      const args = session.geminiBackend === 'antigravity' ? ['acp']
        : ['--acp', '--approval-mode', 'auto_edit', '--allowed-mcp-server-names', 'agent-village-no-servers'];
      const child = spawn(executable, args, { cwd: session.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      let completed = false;
      let failed = false;
      const cancel = runGemini(child, { sessionId: session.sessionId, worktree: session.cwd, geminiBackend: session.geminiBackend, mcps: [], model },
        request, env, event => {
          failed ||= !!event.failed;
          if (event.modelSelectionFailed) modelError = event.text;
          permissionDenied ||= !!event.attention;
          if (event.sessionId) output.activity('Working…');
          if (event.kind === 'agent' && event.text) output.text('reply', event.text);
          if (event.kind === 'tool') output.activity('Using a tool…');
          if (event.kind === 'system') inspect(event.text);
        }, () => { completed = true; });
      attach(child, () => cancel(session.sessionId));
      createInterface({ input: child.stderr }).on('line', inspect);
      child.on('error', () => { failed = true; });
      child.once('close', () => void finish(failed || !completed));
    } else {
      const { args, env } = nativeClaudeResume(session.sessionId, model);
      const child = spawn(executable, args, { cwd: session.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      attach(child);
      let resumed = false;
      let failed = false;
      const readOutput = claudeOutput(output);
      createInterface({ input: child.stdout }).on('line', line => {
        for (const event of interpret('claude', line)) {
          if (event.sessionId && event.sessionId !== session.sessionId) {
            failed = true;
            resumed = false;
            terminate(child, 'SIGTERM');
          }
          if (event.sessionId === session.sessionId) {
            resumed = true;
            output.activity('Working…');
          }
          failed ||= !!event.failed;
          permissionDenied ||= !!event.attention;
          if (event.kind === 'system') inspect(event.text);
        }
        if (resumed) readOutput(line);
      });
      createInterface({ input: child.stderr }).on('line', inspect);
      child.on('error', () => { failed = true; });
      child.stdin.on('error', () => { failed = true; });
      child.once('close', (code, signal) => void finish(failed || code !== 0 || !!signal || !resumed));
      child.stdin.end(request);
    }
    return reply.code(202).send(turn);
  } finally {
    preparing.delete(id);
    if (nativeTurns.get(id)?.status !== 'running') nativeTurnFolders.delete(id);
  }
});

app.post('/api/native-sessions/:id/stop', async req => {
  const { id } = nativeId.parse(req.params);
  const active = nativeTurns.get(id)?.status === 'running' && processes.get(id);
  if (!active) throw new AppError(409, 'This follow-up is no longer active.');
  active.interruption = 'stop';
  if (active.cancel) active.cancel(id);
  else terminate(active.child, 'SIGTERM');
  setTimeout(() => {
    if (processes.get(id) === active) terminate(active.child, 'SIGKILL');
  }, 5000).unref();
  return { ok: true };
});

app.get('/api/native-sessions/:id/messages', async (req, reply) => {
  const { id } = nativeId.parse(req.params);
  const { before } = z.object({ before: z.string().min(1).max(4096).optional() }).parse(req.query);
  if (!catalogLoaded) await syncNativeCatalog();
  const session = getNativeSession(id);
  const offset = session.agent !== 'codex' ? before : before?.startsWith('legacy:') ? before.slice(7) : undefined;
  if (offset !== undefined && !/^[1-9]\d{0,8}$/.test(offset)) {
    throw new AppError(400, 'Invalid message page.');
  }
  reply.header('Cache-Control', 'no-store');
  try {
    return await readNativeConversation(session, before, chatImages);
  } catch {
    throw new AppError(502, 'Could not read this conversation from the local agent.');
  }
});

app.patch('/api/native-sessions/:id', async req => {
  const { id } = nativeId.parse(req.params);
  const { title: name } = z.object({ title: z.string().trim().min(1).max(100) }).parse(req.body);
  const title = name.replace(/\s+/g, ' ');
  const session = getNativeSession(id);
  if (session.agent === 'gemini') throw new AppError(409, 'Rename this chat in its original CLI.');
  if (renaming.has(id)) throw new AppError(409, 'A rename is already in progress for this session.');
  renaming.add(id);
  try {
    await writeNativeTitle(session, title);
    catalogRevision++;
    nativeCatalog = nativeCatalog.map(entry => entry.session.agent === session.agent && entry.session.sessionId === session.sessionId
      ? { ...entry, session: { ...entry.session, title } } : entry);
    changed();
    return { ...session, title };
  } catch (error) {
    console.error('Unable to rename native session', error);
    throw new AppError(502, 'The agent could not save the name. Check that the native session still exists and try again.');
  } finally { renaming.delete(id); }
});

app.patch('/api/runs/:id', async req => {
  let run = visibleRun(idSchema.parse((req.params as { id: string }).id));
  const input = z.union([
    z.strictObject({ title: z.string().trim().min(1).max(100) }),
    z.strictObject({ archived: z.boolean() }),
  ]).parse(req.body);
  if ('title' in input) {
    if (renaming.has(run.id)) throw new AppError(409, 'A rename is already in progress for this session.');
    const title = input.title.replace(/\s+/g, ' ');
    const linked = run.sessionId && (run.agent === 'claude' || run.agent === 'codex');
    let revision: string | undefined;
    if (linked) {
      renaming.add(run.id);
      try {
        revision = await writeNativeTitle(run, title);
      } catch (error) {
        console.error('Unable to rename native session', error);
        const agent = run.agent === 'claude' ? 'Claude Code' : 'Codex';
        throw new AppError(502, `${agent} could not save the name. Check that the linked session still exists and try again.`);
      } finally { renaming.delete(run.id); }
      run = getRun(run.id);
    }
    run.title = title;
    run.titleSource = linked ? 'native' : 'manual';
    if (revision !== undefined) run.nativeTitleRevision = revision;
  } else {
    if (input.archived && (run.status === 'running' || preparing.has(run.id))) {
      throw new AppError(409, 'Wait until the session is idle before archiving it.');
    }
    if (input.archived && !run.archivedAt) run.archivedAt = Date.now();
    if (!input.archived) delete run.archivedAt;
  }
  saveRun(run);
  changed();
  return run;
});

app.post('/api/projects/:id/archive-finished', async req => {
  const projectId = idSchema.parse((req.params as { id: string }).id);
  const { projects, runs } = dashboardCatalog();
  if (!projects.some(project => project.id === projectId)) throw new AppError(404, 'Project not found.');
  const finished = runs.filter(run => run.projectId === projectId && canBulkArchive(run) && !preparing.has(run.id));
  const archivedAt = Date.now();
  db.exec('BEGIN');
  try {
    for (const run of finished) saveRun({ ...run, archivedAt });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  changed();
  return { archived: finished.length };
});

app.post('/api/runs/:id/follow-up', async req => {
  const id = idSchema.parse((req.params as { id: string }).id);
  const { prompt, references, model } = z.object({ prompt: promptSchema, references: referenceSchema, model: modelSchema }).parse(req.body);
  const initial = visibleRun(id);
  if (references.length) await resolveImages(initial.agent, references);
  const run = visibleRun(id);
  if (run.archivedAt) throw new AppError(409, 'Restore this session before continuing it.');
  if (checkingRuns.has(id)) throw new AppError(409, 'Wait for comparison smoke tests to finish before continuing this run.');
  if (applyingRuns.has(id) || applyingTargets.has(run.worktree)) {
    throw new AppError(409, 'Wait for the comparison patch to finish applying.');
  }
  if (preparing.has(run.id) && run.status !== 'running') throw new AppError(409, 'Wait for the repository attachment to finish.');
  if (run.status === 'running') {
    run.queued = prompt;
    run.queuedImages = references;
    run.queuedModel = model;
    update(run);
  } else {
    if (processes.size + preparing.size >= 3) throw new AppError(409, 'Three runs are already active. Try again when one finishes.');
    
    run.queued = null;
    delete run.queuedImages;
    delete run.queuedModel;
    if (model !== undefined) run.model = model || undefined;
    void runTurn(run, prompt, references);
  }
  return { ok: true };
});
app.post('/api/runs/:id/stop', async req => {
  const run = visibleRun(idSchema.parse((req.params as { id: string }).id));
  const active = processes.get(run.id);
  if (!active) throw new AppError(409, 'This run is no longer active.');
  active.interruption = 'stop';
  run.queued = null;
  delete run.queuedModel;
  delete run.queuedImages;
  update(run);
  if (active.cancel && run.sessionId) active.cancel(run.sessionId);
  else terminate(active.child, 'SIGTERM');
  setTimeout(() => {
    if (processes.get(run.id) === active) terminate(active.child, 'SIGKILL');
  }, 3000).unref();
  return { ok: true };
});
app.post('/api/runs/:id/redirect', async req => {
  const run = visibleRun(idSchema.parse((req.params as { id: string }).id));
  const { prompt, model } = z.object({ prompt: promptSchema, model: modelSchema }).parse(req.body);
  const active = processes.get(run.id);
  if (!active || !run.sessionId || active.interruption) throw new AppError(409, 'Wait until the agent opens a session before interrupting.');
  active.interruption = 'redirect';
  run.queued = prompt;
  run.queuedModel = model;
  delete run.queuedImages;
  update(run);
  if (active.cancel) active.cancel(run.sessionId);
  else terminate(active.child, 'SIGINT');
  setTimeout(() => {
    if (processes.get(run.id) === active) terminate(active.child, 'SIGKILL');
  }, 5000).unref();
  return { ok: true };
});
app.post('/api/runs/:id/review', async req => {
  const run = visibleRun(idSchema.parse((req.params as { id: string }).id));
  if (run.status === 'running') throw new AppError(409, 'Wait for the run to finish before marking it reviewed.');
  run.status = 'reviewed';
  update(run);
  return { ok: true };
});

if (existsSync(join(root, 'dist', 'index.html'))) await app.register(fastifyStatic, { root: join(root, 'dist') });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    shuttingDown = true;
    clearInterval(titleTimer);
    clearInterval(catalogTimer);
    for (const [id, active] of processes) {
      active.interruption = 'stop';
      if (!active.child) active.cancel?.(id);
      terminate(active.child, 'SIGTERM');
    }
    for (const subscriber of subscribers) subscriber.end();
    for (const child of smokeProcesses) {
      terminate(child, 'SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
    void app.close();
  });
}

await app.listen({ host: '127.0.0.1', port });
console.log(`Agent Village: http://127.0.0.1:${port}`);
