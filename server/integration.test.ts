import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { Agent, Diff, FolderSuggestion, Log, Run, State } from '../src/types.ts';
import { execute } from './providers.ts';
import { discoverRepositories } from './project-folders.ts';

const fixture = `#!/usr/bin/env node
const fs = require('node:fs');
const name = require('node:path').basename(process.argv[1]);
const args = process.argv.slice(2);
const print = value => console.log(JSON.stringify(value));
if (args[0] === 'auth' || args[0] === 'login') {
  console.log(name === 'claude' ? JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) : 'Logged in using ChatGPT');
  process.exit();
}
const sid = '6f302892-8cbe-4c7a-9d26-ae26a2984cf7';
if (name === 'codex' && args[0] === 'app-server') {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line);
    if (request.method === 'initialize') return print({ id: request.id, result: {} });
    if (request.method === 'initialized') return;
    const external = 'dd0c4b80-9768-4339-b810-533c58d3ce0a';
    if (request.method === 'thread/list') {
      const params = request.params;
      const entries = params.archived ? [] : params.cursor
        ? [{ id: sid, cwd: process.env.VILLAGE_NATIVE_CHECKOUT, preview: 'A session tracked by the dashboard' }]
        : [{ id: external, cwd: process.env.VILLAGE_NATIVE_CHECKOUT, name: 'Outside Codex' }];
      return print({ id: request.id, result: {
        data: entries.map(entry => ({ ...entry, updatedAt: 1767225600 })),
        nextCursor: !params.archived && !params.cursor ? 'next-page' : null,
      } });
    }
    if (request.method !== 'thread/name/set' || ![sid, external].includes(request.params.threadId)) {
      return print({ id: request.id, error: { message: 'Unexpected rename request' } });
    }
    fs.appendFileSync(require('node:path').join(process.env.CODEX_HOME, 'session_index.jsonl'), JSON.stringify({
      id: request.params.threadId, thread_name: request.params.name, updated_at: new Date().toISOString(),
    }) + '\\n');
    print({ id: request.id, result: {} });
  });
} else if (name === 'gemini') {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    const respond = result => print({ jsonrpc: '2.0', id: message.id, result });
    if (message.method === 'initialize') return respond({ protocolVersion: 1 });
    if (message.method === 'session/new' || message.method === 'session/load') {
      if (message.params.mcpServers[0]?.url !== 'https://example.com/mcp') throw new Error('Gemini did not receive the MCP');
      if (message.method === 'session/load' && message.params.sessionId !== sid) throw new Error('Gemini did not resume');
      print({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'session_info_update', title: 'Gemini native title' } } });
      return respond({ sessionId: sid });
    }
    if (message.method !== 'session/prompt') return;
    const prompt = message.params.prompt[0].text.split('\\n\\nIf you')[0];
    const text = prompt.includes('question') ? 'NEEDS_INPUT: Pick an option.' : 'Finished gemini';
    fs.writeFileSync('gemini.txt', text + '\\n');
    print({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    respond({ stopReason: 'end_turn' });
  });
} else {
const prompt = args.at(-1).split('\\n\\nIf you')[0];
const config = args.join(' ');
if (!config.includes('https://example.com/mcp')) throw new Error('MCP config was not passed');
if ((prompt.includes('follow-up') || prompt.includes('redirected')) && !args.includes(sid)) throw new Error('Provider session was not resumed');
if (name === 'claude') print({ type: 'system', subtype: 'init', session_id: sid });
if (name === 'codex') print({ type: 'thread.started', thread_id: sid });
const send = () => {
  if (prompt.includes('long turn')) return;
  const text = prompt.includes('question') ? 'NEEDS_INPUT: Pick an option.' : 'Finished ' + name;
  fs.writeFileSync(name + '.txt', text + '\\n');
  const response = text + '\\nSESSION_TITLE: Fixture ' + name;
  if (name === 'claude') print({ type: 'assistant', message: { content: [{ type: 'text', text: response }] } });
  if (name === 'codex') print({ type: 'item.completed', item: { type: 'agent_message', text: response } });
};
if (prompt.includes('long turn')) setInterval(send, 1000);
else setTimeout(send, 220);
}
`;

test('launches all agents with a selected MCP, resumes turns, and reviews isolated changes', { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-village-test-'));
  let server: ChildProcess | undefined;
  try {
    const bin = join(directory, 'bin');
    const project = join(directory, 'Workspace', 'repo');
    const nativeCheckout = join(directory, '.external-worktree');
    const claudeHome = join(directory, 'claude');
    const claudeSessions = join(claudeHome, 'projects', '-fixture');
    const codexHome = join(directory, 'codex');
    await Promise.all([
      mkdir(bin), mkdir(project, { recursive: true }), mkdir(join(directory, '.gemini')),
      mkdir(claudeSessions, { recursive: true }), mkdir(codexHome),
    ]);
    const transcript = join(claudeSessions, '6f302892-8cbe-4c7a-9d26-ae26a2984cf7.jsonl');
    await writeFile(transcript, JSON.stringify({
      type: 'user', uuid: 'a94f7f16-cc91-4692-a651-13abec6611e1', sessionId: '6f302892-8cbe-4c7a-9d26-ae26a2984cf7',
      timestamp: '2026-01-01T00:00:00.000Z', cwd: project, message: { role: 'user', content: 'Native title test' },
    }) + '\n');
    await writeFile(join(directory, '.gemini', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }));
    for (const name of ['claude', 'codex', 'gemini']) await writeFile(join(bin, name), fixture, { mode: 0o700 });
    await execute('git', ['init', project]);
    await writeFile(join(project, 'README.md'), 'original\n');
    await execute('git', ['-C', project, 'add', 'README.md']);
    await execute('git', ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Initial']);
    await execute('git', ['-C', project, 'worktree', 'add', '--detach', nativeCheckout, 'HEAD']);
    const externalClaude = '25bd7b05-e7b3-4799-bfbe-ea6cb551ca55';
    await writeFile(join(claudeSessions, externalClaude + '.jsonl'), [
      { type: 'user', uuid: 'a94f7f16-cc91-4692-a651-13abec6611e2', sessionId: externalClaude,
        timestamp: '2026-01-01T00:00:00.000Z', cwd: nativeCheckout, message: { role: 'user', content: 'Native Claude session' } },
      { type: 'custom-title', sessionId: externalClaude, customTitle: 'Outside Claude' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const address = probe.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    probe.close();
    await once(probe, 'close');

    server = spawn(process.execPath, ['server/index.ts'], {
      env: { ...process.env, PATH: bin + ':' + process.env.PATH, GEMINI_CLI_HOME: directory, CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome, VILLAGE_NATIVE_CHECKOUT: nativeCheckout, VILLAGE_DATA_DIR: join(directory, 'data'), VILLAGE_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let errors = '';
    server.stderr?.on('data', chunk => { errors += chunk; });
    const origin = `http://127.0.0.1:${port}`;
    async function request<T>(path: string, body?: unknown, method = 'POST'): Promise<T> {
      const response = await fetch(origin + '/api' + path, body !== undefined ? {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      } : undefined);
      const data = await response.json();
      assert.ok(response.ok, JSON.stringify(data));
      return data as T;
    }
    async function eventually<T>(probe: () => Promise<T | undefined>) {
      for (let i = 0; i < 150; i++) {
        if (server?.exitCode !== null) throw new Error(errors || 'Server exited.');
        const result = await probe();
        if (result !== undefined) return result;
        await setTimeout(35);
      }
      throw new Error('Timed out waiting for the runner. ' + errors);
    }
    const state = () => request<State>('/state');
    await eventually(() => state().catch(() => undefined));
    const rejected = await fetch(origin + '/api/state', { headers: { Origin: 'https://example.com' } });
    assert.equal(rejected.status, 403);
    await Promise.all([
      mkdir(join(directory, 'Project Alpha')),
      mkdir(join(directory, 'Project Beta')),
      writeFile(join(directory, 'Project Notes'), 'not a folder'),
    ]);
    const suggestions = await request<FolderSuggestion[]>('/project-folders?path=' + encodeURIComponent(join(directory, 'pro')));
    assert.deepEqual(suggestions, [
      { name: 'Project Alpha', path: join(directory, 'Project Alpha') + '/' },
      { name: 'Project Beta', path: join(directory, 'Project Beta') + '/' },
    ]);
    assert.deepEqual(await discoverRepositories(directory), [{ path: project, label: 'Workspace/repo' }]);
    const listing = await eventually(async () => {
      const value = await state();
      return value.nativeSessions.some(session => session.title === 'Outside Claude')
        && value.nativeSessions.some(session => session.title === 'Outside Codex') ? value : undefined;
    });
    const externalProject = listing.projects.find(project => project.id.startsWith('native-'));
    assert.equal(externalProject?.path, await realpath(project));
    assert.ok(listing.nativeSessions.every(session => session.projectId === externalProject?.id));
    assert.ok(listing.nativeSessions.some(session => session.title === 'A session tracked by the dashboard'));
    const outsideCodex = listing.nativeSessions.find(session => session.title === 'Outside Codex')!;
    const renamed = await request<{ title: string }>('/native-sessions/' + encodeURIComponent(outsideCodex.id), { title: 'Renamed external session' }, 'PATCH');
    assert.equal(renamed.title, 'Renamed external session');
    assert.match(await readFile(join(codexHome, 'session_index.jsonl'), 'utf8'), /"thread_name":"Renamed external session"/);
    const mcp = await request<{ id: string }>('/mcps', { name: 'docs', url: 'https://example.com/mcp' });
    const start = (agent: Agent, task: string, projectId?: string) => request<Run>('/runs', {
      agent, ...(projectId ? { projectId } : { repositoryPath: project }), task, mcpIds: [mcp.id],
    });
    const find = async (id: string) => (await state()).runs.find(run => run.id === id);
    const waitStatus = (id: string, status: Run['status']) => eventually(async () => {
      const found = await find(id);
      return found?.status === status ? found : undefined;
    });

    for (const agent of ['claude', 'codex', 'gemini'] as const) {
      const run = await start(agent, agent === 'gemini' ? 'ask a question' : 'first task');
      if (agent === 'gemini') await waitStatus(run.id, 'waiting');
      if (agent === 'claude') {
        await eventually(async () => (await find(run.id))?.sessionId || undefined);
        await request('/runs/' + run.id, { title: 'Pinned Claude title' }, 'PATCH');
        assert.match(await readFile(transcript, 'utf8'), /"customTitle":"Pinned Claude title"/);
      }
      await request('/runs/' + run.id + '/follow-up', { prompt: 'follow-up' });
      const done = await waitStatus(run.id, 'review');
      assert.ok(done.sessionId);
      assert.equal(done.title, { claude: 'Pinned Claude title', codex: 'Fixture codex', gemini: 'Gemini native title' }[agent]);
      const events = await request<Log[]>('/runs/' + run.id + '/logs');
      assert.ok(events.some(entry => entry.kind === 'user' && entry.text === 'follow-up'));
      const diff = await request<Diff>('/runs/' + run.id + '/diff');
      assert.match(diff.patch, new RegExp('\\+Finished ' + agent));
      await request('/runs/' + run.id + '/review', {});
      assert.equal((await find(run.id))?.status, 'reviewed');
    }

    const listingAfterRuns = await state();
    const saved = listingAfterRuns.projects;
    assert.equal(saved.length, 1);
    assert.equal(listingAfterRuns.nativeSessions.length, 2);
    assert.ok(listingAfterRuns.nativeSessions.every(session => session.projectId === saved[0].id));
    assert.ok(listingAfterRuns.nativeSessions.every(session => session.sessionId !== '6f302892-8cbe-4c7a-9d26-ae26a2984cf7'));
    const registered = await request<{ id: string }>('/projects', { path: project });
    assert.equal(registered.id, saved[0].id);
    const long = await start('codex', 'long turn', registered.id);
    await eventually(async () => (await find(long.id))?.sessionId || undefined);
    const cannotArchive = await fetch(origin + '/api/runs/' + long.id, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived: true }),
    });
    assert.equal(cannotArchive.status, 409);
    await request('/runs/' + long.id + '/redirect', { prompt: 'redirected' });
    await waitStatus(long.id, 'review');
    const waiting = await start('gemini', 'ask a question');
    await waitStatus(waiting.id, 'waiting');
    const bulk = await request<{ archived: number }>('/projects/' + registered.id + '/archive-finished', {});
    assert.equal(bulk.archived, 4);
    assert.equal((await find(waiting.id))?.archivedAt, undefined);
    assert.ok((await find(long.id))?.archivedAt);
    const restored = await request<Run>('/runs/' + long.id, { archived: false }, 'PATCH');
    assert.equal(restored.archivedAt, undefined);
    assert.equal(restored.status, 'review');
    assert.ok((await request<Log[]>('/runs/' + long.id + '/logs')).length);
    const result = await execute('git', ['-C', project, 'status', '--porcelain']);
    assert.equal(result.stdout, '');

    const beforeNames = await state();
    const claudeRun = beforeNames.runs.find(run => run.agent === 'claude')!;
    const codexRun = beforeNames.runs.find(run => run.id === long.id)!;
    async function renameClaude(title: string) {
      await execute(process.execPath, ['--input-type=module', '-e',
        'import { renameSession } from "@anthropic-ai/claude-agent-sdk"; await renameSession(process.argv[1], process.argv[2]);',
        claudeRun.sessionId!, title], { env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome } });
    }
    const codexIndex = join(codexHome, 'session_index.jsonl');
    async function renameCodex(title: string, updatedAt: string) {
      await appendFile(codexIndex, JSON.stringify({ id: codexRun.sessionId, thread_name: title, updated_at: updatedAt }) + '\n');
    }
    await Promise.all([renameClaude('Native Claude name'), renameCodex('Native Codex name', '2026-01-01T01:00:00Z')]);
    const waitTitle = (run: Run, title: string) => eventually(async () => {
      const session = await find(run.id);
      return session?.title === title ? session : undefined;
    });
    await Promise.all([waitTitle(claudeRun, 'Native Claude name'), waitTitle(codexRun, 'Native Codex name')]);
    await request('/runs/' + codexRun.id, { title: 'Edited in dashboard' }, 'PATCH');
    assert.equal((await find(codexRun.id))?.title, 'Edited in dashboard');
    assert.match(await readFile(codexIndex, 'utf8'), /"thread_name":"Edited in dashboard"/);
    const live = await fetch(origin + '/api/events', { signal: AbortSignal.timeout(8000) });
    assert.ok(live.body);
    const reader = live.body.getReader();
    try {
      await reader.read();
      await Promise.all([renameClaude('Claude renamed again'), renameCodex('Codex renamed again', '2026-01-01T02:00:00Z')]);
      for (;;) {
        const event = await reader.read();
        assert.equal(event.done, false);
        const { runs } = await state();
        if (runs.find(run => run.id === claudeRun.id)?.title === 'Claude renamed again'
          && runs.find(run => run.id === codexRun.id)?.title === 'Codex renamed again') break;
      }
    } finally { await reader.cancel().catch(() => {}); }
  } finally {
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      await once(server, 'exit');
    }
    await rm(directory, { recursive: true, force: true });
  }
});
