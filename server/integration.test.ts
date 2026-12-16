import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { Agent, BranchApplyPreview, BranchCheckout, Comparison, ComparisonSmoke, Diff, FolderSuggestion, Log, NativeConversation, NativeDiff, NativeLiveTurn, NativeTurn, Run, State } from '../src/types.ts';
import { parsePatch } from '../src/diff.ts';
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
const samplePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const editedPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC', 'base64');
const externalClaudeId = '25bd7b05-e7b3-4799-bfbe-ea6cb551ca55';
const externalCodexId = 'dd0c4b80-9768-4339-b810-533c58d3ce0a';
const joinPath = require('node:path').join;
const attachedRepo = request => {
  const value = request.split('The repository attached to this chat is checked out at ')[1]?.split('. Use that directory')[0];
  if (!value) return process.cwd();
  const path = JSON.parse(value);
  if (require('node:path').dirname(fs.realpathSync(path)) !== process.cwd()) throw new Error('Original chat working directory changed');
  if (!fs.existsSync(joinPath(path, '.git'))) throw new Error('No attached Git worktree');
  return path;
};
const codexFollowup = process.env.CODEX_HOME && joinPath(process.env.CODEX_HOME, 'fixture-followup.json');
const releasePath = agent => joinPath(process.env.CODEX_HOME, agent + '-release');
const whenReleased = (agent, finish) => {
  const timer = setInterval(() => {
    if (!fs.existsSync(releasePath(agent))) return;
    clearInterval(timer);
    finish();
  }, 35);
  return timer;
};
if (name === 'codex' && args[0] === 'app-server') {
  let turnCounter = 0;
  let release;
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line);
    if (request.method === 'initialize') return print({ id: request.id, result: {} });
    if (request.method === 'initialized') return;
    const external = externalCodexId;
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
    if (request.method === 'thread/turns/list' && request.params.threadId === external) {
      const older = request.params.cursor === 'older-turns';
      const newItems = !older && fs.existsSync(codexFollowup) ? JSON.parse(fs.readFileSync(codexFollowup, 'utf8')) : [];
      return print({ id: request.id, result: {
        data: [{ items: [
          { type: 'userMessage', content: [{ type: 'text', text: older ? 'Older question' : 'Native Codex question' }] },
          { type: 'commandExecution', command: 'private command metadata' },
          { type: 'fileChange', status: 'completed', changes: [
            { path: 'history.txt', diff: '@@ -1,2 +1,2 @@\\n context\\n--- removed source text\\n+++ added source text' },
            { path: 'created.txt', kind: { type: 'add' }, diff: 'recorded edit\\nsecond line\\n' },
            { path: 'removed.txt', kind: { type: 'delete' }, diff: 'deleted content\\n' },
          ] },
          { type: 'agentMessage', text: older ? 'Older answer' : 'Native Codex answer' },
          ...newItems,
        ] }],
        nextCursor: older ? null : 'older-turns',
      } });
    }
    if (request.method === 'thread/resume' && request.params.threadId === external) {
      if (request.params.cwd !== process.env.VILLAGE_NATIVE_CHECKOUT ||
          process.cwd() !== fs.realpathSync(process.env.VILLAGE_NATIVE_CHECKOUT)) throw new Error('Wrong native workspace');
      if (fs.existsSync(joinPath(process.env.CODEX_HOME, 'native-writer-lock'))) return print({
        id: request.id, error: { code: -32603, message: 'thread ' + external + ' already has an active writer' },
      });
      return print({ id: request.id, result: { thread: { id: external } } });
    }
    if (request.method === 'turn/start' && request.params.threadId === external) {
      const turnId = 'turn-' + ++turnCounter;
      const notify = (method, params) => print({ method, params: { threadId: external, turnId, ...params } });
      const prompt = request.params.input[0].text;
      print({ id: request.id, result: { turn: { id: turnId, status: 'inProgress' } } });
      notify('turn/started', { turn: { id: turnId, status: 'inProgress' } });
      if (prompt === 'wait for stop') return;
      if (prompt.startsWith('Native image edit')) {
        const reference = request.params.input.find(item => item.type === 'localImage');
        if (!reference || !fs.existsSync(reference.path)) throw new Error('Native image reference was not passed');
        const image = { type: 'imageGeneration', id: 'native-generated', status: 'completed', result: samplePng.toString('base64') };
        fs.writeFileSync(codexFollowup, JSON.stringify([
          { type: 'userMessage', content: request.params.input }, image, { type: 'agentMessage', text: 'Edited the native image' },
        ]));
        notify('item/completed', { item: image });
        notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
        return;
      }
      notify('item/started', { item: { type: 'commandExecution', id: 'tool-id', command: 'private command metadata' } });
      setTimeout(() => {
        notify('item/agentMessage/delta', { itemId: 'reply-id', delta: 'Reply in' });
        notify('item/agentMessage/delta', { itemId: 'reply-id', delta: ' the original' });
        release = whenReleased('codex', () => {
          const text = 'Reply in the original codex chat';
          fs.appendFileSync('README.md', 'Codex changed this tracked file\\n');
          fs.writeFileSync('added-by-codex.txt', 'new file\\n');
          fs.writeFileSync(codexFollowup, JSON.stringify([
            { type: 'userMessage', content: [{ type: 'text', text: prompt }] }, { type: 'agentMessage', text },
          ]));
          notify('item/agentMessage/delta', { itemId: 'reply-id', delta: ' codex chat' });
          notify('item/completed', { item: { type: 'agentMessage', id: 'reply-id', text } });
          notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
        });
      }, 200);
      return;
    }
    if (request.method === 'turn/interrupt') {
      clearInterval(release);
      print({ id: request.id, result: {} });
      print({ method: 'turn/completed', params: { threadId: external, turn: { id: request.params.turnId, status: 'interrupted' } } });
      return;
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
  let model;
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
    if (message.method === 'session/set_model') {
      if (message.params.sessionId !== sid) throw new Error('Gemini model set on the wrong session');
      model = message.params.modelId;
      return respond({});
    }
    if (message.method !== 'session/prompt') return;
    const request = message.params.prompt[0].text;
    if (request.includes('PROJ-123') && !request.includes('use the configured Jira MCP tools')) throw new Error('Missing Jira MCP instructions');
    const prompt = request.split('\\n\\nIf you')[0];
    if ((prompt === 'ask a model question' && model !== 'gemini-2.5-flash') ||
        (prompt === 'follow-up' && model !== 'gemini-2.5-pro')) throw new Error('Gemini did not use the selected model');
    const text = prompt.includes('question') ? 'NEEDS_INPUT: Pick an option.' : 'Finished gemini';
    fs.writeFileSync(joinPath(attachedRepo(request), 'gemini.txt'), text + '\\n');
    print({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    respond({ stopReason: 'end_turn' });
  });
} else if (name === 'claude' && args.includes(externalClaudeId)) {
  const sessionId = externalClaudeId;
  if (args[args.indexOf('--resume') + 1] !== sessionId || !args.includes('--include-partial-messages')) throw new Error('Incorrect native resume args');
  if (process.cwd() !== fs.realpathSync(process.env.VILLAGE_NATIVE_CHECKOUT)) throw new Error('Wrong native workspace');
  print({ type: 'system', subtype: 'init', session_id: sessionId });
  let prompt = '';
  process.stdin.setEncoding('utf8').on('data', chunk => { prompt += chunk; });
  process.stdin.on('end', () => {
    if (prompt === 'wait for stop') return void setInterval(() => {}, 500);
    const stream = event => print({ type: 'stream_event', event });
    const delta = text => stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
    stream({ type: 'message_start' });
    stream({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'Read' } });
    setTimeout(() => {
      delta('Reply in');
      delta(' the original');
      whenReleased('claude', () => {
    const text = 'Reply in the original claude chat';
    fs.appendFileSync('README.md', 'Claude changed this tracked file\\n');
    const transcript = joinPath(process.env.CLAUDE_CONFIG_DIR, 'projects', '-fixture', sessionId + '.jsonl');
    const userId = require('node:crypto').randomUUID();
    function entry(type, uuid, parentUuid, content) {
      return { type, uuid, parentUuid, sessionId, cwd: process.cwd(), timestamp: new Date().toISOString(),
        message: { role: type, content } };
    }
    fs.appendFileSync(transcript, [
      entry('user', userId, 'a94f7f16-cc91-4692-a651-13abec6611e3', prompt),
      entry('assistant', require('node:crypto').randomUUID(), userId, [{ type: 'text', text }]),
    ].map(row => JSON.stringify(row)).join('\\n') + '\\n');
    delta(' claude chat');
    print({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    print({ type: 'result', subtype: 'success', is_error: false });
      });
    }, 200);
  });
} else {
const prompt = args.at(-1).split('\\n\\nIf you')[0];
const config = args.join(' ');
if (!config.includes('https://example.com/mcp')) throw new Error('MCP config was not passed');
if (prompt.includes('PROJ-123') && !args.at(-1).includes('use the configured Jira MCP tools')) throw new Error('Missing Jira MCP instructions');
if (prompt.startsWith('Local Git ')) {
  if (!fs.statSync('.git').isDirectory() || !fs.existsSync('local-only.txt')) throw new Error('Wrong local checkout');
  if (!args.includes('default_permissions="dashboard-local-git"') ||
      !args.includes('permissions.dashboard-local-git.filesystem={":workspace_roots"={".git"="write"}}')) {
    throw new Error('Expected the repository Git write permission');
  }
}
if (name === 'codex' && require('node:path').basename(require('node:path').dirname(process.cwd())) === 'chats' && !args.includes('--skip-git-repo-check')) {
  throw new Error('Standalone Codex chat was not allowed to run outside Git');
}
if ((prompt.includes('follow-up') || prompt.includes('redirected')) && !args.includes(sid)) throw new Error('Provider session was not resumed');
if (name === 'claude') print({ type: 'system', subtype: 'init', session_id: sid });
if (name === 'codex') print({ type: 'thread.started', thread_id: sid });
const send = () => {
  if (prompt.includes('long turn')) return;
  const text = prompt.includes('question') ? 'NEEDS_INPUT: Pick an option.' : 'Finished ' + name;
  fs.writeFileSync(joinPath(attachedRepo(args.at(-1)), name + '.txt'), text + '\\n');
  const response = text + '\\nSESSION_TITLE: Fixture ' + name;
  if (name === 'claude') print({ type: 'assistant', message: { content: [{ type: 'text', text: response }] } });
  if (name === 'codex') print({ type: 'item.completed', item: { type: 'agent_message', text: response } });
  if (name === 'codex' && prompt.startsWith('Generate image fixture')) {
    const path = args[args.indexOf('--image') + 1];
    if (!args.includes('--image') || !fs.readFileSync(path).subarray(0, 8).equals(samplePng.subarray(0, 8))) {
      throw new Error('Codex did not receive the local image');
    }
    const directory = joinPath(process.env.CODEX_HOME, 'generated_images', sid);
    fs.mkdirSync(directory, { recursive: true });
    const editing = prompt.includes('edit');
    fs.writeFileSync(joinPath(directory, editing ? 'edit.png' : 'first.png'), editing ? editedPng : samplePng);
  }
};
if (prompt.includes('long turn')) setInterval(send, 1000);
else setTimeout(send, 220);
}
`;

test('reviews and resumes native chats and manages isolated runs for all agents', { timeout: 25_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-village-test-'));
  let server: ChildProcess | undefined;
  try {
    const bin = join(directory, 'bin');
    const project = join(directory, 'Workspace', 'repo');
    const nativeCheckout = join(directory, '.external-worktree');
    const claudeHome = join(directory, 'claude');
    const claudeSessions = join(claudeHome, 'projects', '-fixture');
    const codexHome = join(directory, 'codex');
    const dataDirectory = join(directory, 'data');
    await Promise.all([
      mkdir(bin), mkdir(project, { recursive: true }), mkdir(join(directory, '.gemini')),
      mkdir(claudeSessions, { recursive: true }), mkdir(codexHome), mkdir(dataDirectory),
    ]);
    const transcript = join(claudeSessions, '6f302892-8cbe-4c7a-9d26-ae26a2984cf7.jsonl');
    await writeFile(transcript, JSON.stringify({
      type: 'user', uuid: 'a94f7f16-cc91-4692-a651-13abec6611e1', sessionId: '6f302892-8cbe-4c7a-9d26-ae26a2984cf7',
      timestamp: '2026-01-01T00:00:00.000Z', cwd: project, message: { role: 'user', content: 'Native title test' },
    }) + '\n');
    await writeFile(join(directory, '.gemini', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }));
    for (const name of ['claude', 'codex', 'gemini']) await writeFile(join(bin, name), fixture, { mode: 0o700 });
    const agyId = '4d9bda46-59f1-45a2-91a3-5a72852e6ffe';
    const legacyGeminiId = '383d47f1-f72e-41dd-b31b-578422d913a4';
    await writeFile(join(bin, 'agy'), `#!/usr/bin/env node
if (process.argv[2] !== 'acp') process.exit(1);
const fs = require('node:fs');
const cwd = process.env.VILLAGE_NATIVE_CHECKOUT;
const sessionId = '${agyId}';
const file = require('node:path').join(process.env.CODEX_HOME, 'agy-followup');
let model;
const write = data => console.log(JSON.stringify({ jsonrpc: '2.0', ...data }));
const replay = (sessionUpdate, text) => write({ method: 'session/update', params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } } });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const respond = result => write({ id, result });
  if (method === 'initialize') return respond({ protocolVersion: 1 });
  if (method === 'session/list') return respond(params.cursor
    ? { sessions: [{ sessionId, cwd, title: 'Outside Antigravity', updatedAt: '2026-01-02T00:00:00Z' }] }
    : { sessions: [], nextCursor: 'second' });
  if (params.sessionId !== sessionId) throw Error('Must resume the external Antigravity session');
  if (method === 'session/load') {
    if (params.cwd !== cwd) throw Error('Must resume in the original workspace');
    replay('user_message_chunk', 'An earlier question');
    replay('agent_message_chunk', 'An earlier reply');
    if (fs.existsSync(file)) {
      replay('user_message_chunk', fs.readFileSync(file, 'utf8'));
      replay('agent_message_chunk', 'Resumed Antigravity reply');
    }
    return respond({
      modes: { availableModes: [{ id: 'accept-edits' }] },
      configOptions: [{ id: 'model', category: 'model', currentValue: 'default', options: [{ value: 'gemini-4-hydrogen' }] }],
    });
  }
  if (method === 'session/set_config_option' && params.configId === 'model' && params.value === 'gemini-4-hydrogen') {
    model = params.value;
    return respond({});
  }
  if (method === 'session/set_mode') return respond({});
  if (method === 'session/prompt') {
    if (model !== 'gemini-4-hydrogen') throw Error('Antigravity did not select the model before prompting');
    fs.writeFileSync(file, params.prompt[0].text);
    replay('agent_message_chunk', 'Resumed Antigravity reply');
    return respond({ stopReason: 'end_turn' });
  }
  throw Error('Unexpected Antigravity method');
});
`, { mode: 0o700 });
    await execute('git', ['init', project]);
    await writeFile(join(project, 'README.md'), 'original\n');
    await execute('git', ['-C', project, 'add', 'README.md']);
    await execute('git', ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Initial']);
    await execute('git', ['-C', project, 'worktree', 'add', '--detach', nativeCheckout, 'HEAD']);
    const geminiWorkspace = join(directory, '.gemini', 'tmp', 'fixture');
    await mkdir(join(geminiWorkspace, 'chats'), { recursive: true });
    await writeFile(join(geminiWorkspace, '.project_root'), nativeCheckout);
    await writeFile(join(geminiWorkspace, 'chats', 'session-fixture.jsonl'), [
      { sessionId: legacyGeminiId, startTime: '2026-01-01T00:00:00Z' },
      { id: 'prompt', type: 'user', content: [{ text: 'Outside Gemini CLI' }] },
      { id: 'reply', type: 'gemini', content: [] },
      { $patch: { id: 'reply', content: [{ text: 'An earlier Gemini CLI reply' }] } },
    ].map(entry => JSON.stringify(entry)).join('\n'));
    await writeFile(join(nativeCheckout, 'README.md'), 'original\nPre-existing edit\n');
    await writeFile(join(nativeCheckout, 'already-staged.txt'), 'already staged\n');
    await execute('git', ['-C', nativeCheckout, 'add', 'already-staged.txt']);
    const externalClaude = '25bd7b05-e7b3-4799-bfbe-ea6cb551ca55';
    const questionId = 'a94f7f16-cc91-4692-a651-13abec6611e2';
    await writeFile(join(claudeSessions, externalClaude + '.jsonl'), [
      { type: 'user', uuid: questionId, sessionId: externalClaude,
        timestamp: '2026-01-01T00:00:00.000Z', cwd: nativeCheckout, message: { role: 'user', content: 'Native Claude session' } },
      { type: 'assistant', uuid: 'a94f7f16-cc91-4692-a651-13abec6611e3', sessionId: externalClaude, parentUuid: questionId,
        timestamp: '2026-01-01T00:00:01.000Z', cwd: nativeCheckout, message: { role: 'assistant', content: [
          { type: 'tool_use', id: 'test', name: 'local tool' }, { type: 'text', text: 'Native Claude answer' },
          { type: 'tool_use', id: 'edit-test', name: 'Edit', input: {
            file_path: join(nativeCheckout, 'history.txt'), old_string: 'old Claude', new_string: 'recorded Claude edit',
          } },
        ] } },
      { type: 'user', uuid: 'a94f7f16-cc91-4692-a651-13abec6611e4', sessionId: externalClaude,
        parentUuid: 'a94f7f16-cc91-4692-a651-13abec6611e3', timestamp: '2026-01-01T00:00:02.000Z', cwd: nativeCheckout,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'edit-test', content: 'Success' }] } },
      { type: 'custom-title', sessionId: externalClaude, customTitle: 'Outside Claude' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const folderChat = 'fc9b5938-1152-44d8-8a55-1163c6d30b67';
    await writeFile(join(claudeSessions, folderChat + '.jsonl'), JSON.stringify({
      type: 'user', uuid: folderChat, sessionId: folderChat, cwd: directory,
      timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'Chat in a folder without Git' },
    }) + '\n');
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const address = probe.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    probe.close();
    await once(probe, 'close');

    const previousTurn = 'ca8adcab-4926-441e-ade9-895cc6f46b10';
    const existing = new DatabaseSync(join(dataDirectory, 'village.sqlite'));
    existing.exec('CREATE TABLE native_diffs (session TEXT NOT NULL, turn TEXT NOT NULL, at INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(session, turn))');
    existing.prepare('INSERT INTO native_diffs VALUES (?, ?, ?, ?)').run('codex:dd0c4b80-9768-4339-b810-533c58d3ce0a',
      previousTurn, 1767225600000, JSON.stringify({ status: 'M\trecorded.txt\n', patch: '+previous', truncated: false }));
    existing.close();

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
    const externalProject = listing.projects.find(project => project.id.startsWith('native-') && !project.historyOnly);
    assert.equal(externalProject?.path, await realpath(project));
    const folder = listing.projects.find(project => project.historyOnly);
    assert.equal(folder?.path, await realpath(directory));
    assert.equal(listing.nativeSessions.find(session => session.sessionId === folderChat)?.projectId, folder?.id);
    assert.ok(listing.nativeSessions.filter(session => session.sessionId !== folderChat).every(session => session.projectId === externalProject?.id));
    assert.ok(listing.nativeSessions.some(session => session.title === 'A session tracked by the dashboard'));
    const outsideCodex = listing.nativeSessions.find(session => session.title === 'Outside Codex')!;
    const conversation = (id: string, before?: string) =>
      request<NativeConversation>('/native-sessions/' + encodeURIComponent(id) + '/messages' + (before ? '?before=' + before : ''));
    assert.deepEqual(await conversation('claude:' + externalClaude), { messages: [
      { role: 'user', text: 'Native Claude session' }, { role: 'assistant', text: 'Native Claude answer' },
    ] });
    const codexPage = await conversation(outsideCodex.id);
    assert.deepEqual(codexPage, { older: 'older-turns', messages: [
      { role: 'user', text: 'Native Codex question' }, { role: 'assistant', text: 'Native Codex answer' },
    ] });
    assert.deepEqual((await conversation(outsideCodex.id, codexPage.older)).messages.map(message => message.text), ['Older question', 'Older answer']);
    const nativePath = (id: string) => '/native-sessions/' + encodeURIComponent(id);
    const agy = listing.nativeSessions.find(session => session.sessionId === agyId);
    const legacyGemini = listing.nativeSessions.find(session => session.sessionId === legacyGeminiId);
    assert.equal(agy?.title, 'Outside Antigravity');
    assert.equal(legacyGemini?.title, 'Outside Gemini CLI');
    assert.deepEqual((await conversation(legacyGemini!.id)).messages.map(message => message.text),
      ['Outside Gemini CLI', 'An earlier Gemini CLI reply']);
    assert.deepEqual((await conversation(agy!.id)).messages.map(message => message.text), ['An earlier question', 'An earlier reply']);
    const agyTurn = await request<NativeTurn>(nativePath(agy!.id) + '/follow-up', {
      prompt: 'Continue the existing chat', model: 'gemini-4-hydrogen',
    });
    await eventually(async () => {
      const turn = (await state()).nativeTurns?.[agy!.id];
      return turn?.id === agyTurn.id && turn.status !== 'running' ? turn : undefined;
    }).then(turn => assert.equal(turn.status, 'completed', turn.error));
    assert.deepEqual((await conversation(agy!.id)).messages.map(message => message.text),
      ['An earlier question', 'An earlier reply', 'Continue the existing chat', 'Resumed Antigravity reply']);
    const nativeWorkspace = nativePath('claude:' + externalClaude) + '/workspace';
    const nativeWorktree = await realpath(nativeCheckout);
    const nativeHead = (await execute('git', ['-C', nativeCheckout, 'rev-parse', '--short', 'HEAD'])).stdout.trim();
    assert.deepEqual(await request(nativeWorkspace), {
      cwd: nativeCheckout, git: { worktree: nativeWorktree, branch: null, commit: nativeHead },
    });
    await execute('git', ['-C', nativeCheckout, 'switch', '-c', 'review/native']);
    assert.deepEqual(await request(nativeWorkspace), {
      cwd: nativeCheckout, git: { worktree: nativeWorktree, branch: 'review/native' },
    });
    await execute('git', ['-C', nativeCheckout, 'switch', '--detach']);
    const historyDiff = await request<NativeDiff>(nativePath(outsideCodex.id) + '/diff?turn=recorded');
    assert.equal(historyDiff.selected, 'recorded');
    assert.match(historyDiff.diff.patch, /\+recorded edit/);
    const files = parsePatch(historyDiff.diff.patch);
    assert.deepEqual(files.map(file => [file.path, file.added, file.removed]), [
      ['history.txt', 1, 1], ['created.txt', 2, 0], ['removed.txt', 0, 1],
    ]);
    assert.deepEqual(files[0].rows.slice(-2), [
      { kind: 'removed', old: 2, text: '-- removed source text' },
      { kind: 'added', next: 2, text: '++ added source text' },
    ]);
    assert.ok(listing.nativeReviews.some(review => review.id === previousTurn && review.files === 1 && !review.reviewedAt));
    const claudeHistory = await request<NativeDiff>(nativePath('claude:' + externalClaude) + '/diff');
    assert.equal(claudeHistory.selected, 'recorded');
    assert.match(claudeHistory.diff.patch, /\+recorded Claude edit/);
    for (const [agent, id] of [['claude', 'claude:' + externalClaude], ['codex', outsideCodex.id]]) {
      const message = '--Keep working in this conversation\nwith this second line.';
      const turn = await request<NativeTurn>(nativePath(id) + '/follow-up', { prompt: message });
      const readFrame = (matches: (frame: NativeLiveTurn) => boolean) => eventually(async () => {
        const result = await request<{ live?: NativeLiveTurn }>(nativePath(id) + '/live');
        return result.live?.id === turn.id && matches(result.live) ? result.live : undefined;
      });
      const tools = await readFrame(frame => frame.activity === (agent === 'claude' ? 'Using Read' : 'Running a command'));
      assert.equal(tools.prompt, message);
      assert.ok(!JSON.stringify(tools).includes('private command metadata'));
      const partial = await readFrame(frame => frame.replies.some(reply => reply.text === 'Reply in the original'));
      assert.equal(partial.replies.length, 1);
      assert.equal((await state()).nativeTurns?.[id].status, 'running');
      await writeFile(join(codexHome, agent + '-release'), '');
      const complete = await readFrame(frame => frame.replies.some(reply => reply.text === 'Reply in the original ' + agent + ' chat'));
      assert.equal(complete.replies.length, 1);
      await eventually(async () => {
        const value = (await state()).nativeTurns?.[id];
        return value?.id === turn.id && value.status !== 'running' ? value : undefined;
      }).then(value => assert.equal(value.status, 'completed', value.error));
      assert.deepEqual((await conversation(id)).messages.slice(-2), [
        { role: 'user', text: message }, { role: 'assistant', text: 'Reply in the original ' + agent + ' chat' },
      ]);
      const captured = await request<NativeDiff>(nativePath(id) + '/diff');
      assert.equal(captured.selected, turn.id);
      assert.match(captured.diff.patch, new RegExp('\\+' + (agent === 'claude' ? 'Claude' : 'Codex') + ' changed this tracked file'));
      assert.doesNotMatch(captured.diff.patch, /^\+Pre-existing edit|already-staged.txt/m);
      if (agent === 'codex') assert.match(captured.diff.patch, /added-by-codex\.txt/);
      const { stdout: staged } = await execute('git', ['-C', nativeCheckout, 'diff', '--cached', '--name-only']);
      assert.equal(staged.trim(), 'already-staged.txt');
      const review = (await state()).nativeReviews.find(review => review.id === turn.id);
      assert.equal(review?.sessionId, id);
      assert.equal(review?.files, agent === 'claude' ? 1 : 2);
      assert.ok(!review?.reviewedAt);
      await request(nativePath(id) + '/diffs/' + turn.id + '/review', {});
      const reviewed = (await state()).nativeReviews.find(review => review.id === turn.id);
      assert.equal(typeof reviewed?.reviewedAt, 'number');
      await request(nativePath(id) + '/diffs/' + turn.id + '/review', {});
      const reviewedDiff = await request<NativeDiff>(nativePath(id) + '/diff?turn=' + turn.id);
      assert.equal(reviewedDiff.turns.find(candidate => candidate.id === turn.id)?.reviewedAt, reviewed?.reviewedAt);
    }
    const stopPath = nativePath(outsideCodex.id);
    const nativeWaiting = await request<NativeTurn>(stopPath + '/follow-up', { prompt: 'wait for stop' });
    const duplicate = await fetch(origin + '/api' + stopPath + '/follow-up', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'duplicate' }),
    });
    assert.equal(duplicate.status, 409);
    const activeTrash = await fetch(origin + '/api/trash', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'chat', id: outsideCodex.id }),
    });
    assert.equal(activeTrash.status, 409);
    await request(stopPath + '/stop', {});
    await eventually(async () => {
      const turn = (await state()).nativeTurns?.[outsideCodex.id];
      return turn?.id === nativeWaiting.id && turn.status === 'stopped' ? turn : undefined;
    });
    assert.ok(!(await state()).nativeReviews.some(review => review.id === nativeWaiting.id));
    assert.deepEqual((await state()).runs, []);
    const renamed = await request<{ title: string }>('/native-sessions/' + encodeURIComponent(outsideCodex.id), { title: 'Renamed external session' }, 'PATCH');
    assert.equal(renamed.title, 'Renamed external session');
    assert.match(await readFile(join(codexHome, 'session_index.jsonl'), 'utf8'), /"thread_name":"Renamed external session"/);
    const nativeMessages = await conversation(outsideCodex.id);
    const nativeTrash = { kind: 'chat', id: outsideCodex.id };
    await request('/trash', nativeTrash);
    const nativeHidden = await state();
    assert.ok(!nativeHidden.nativeSessions.some(session => session.id === outsideCodex.id));
    assert.ok(nativeHidden.trash.some(item => item.id === outsideCodex.id && item.title === renamed.title));
    assert.equal((await fetch(origin + '/api' + stopPath + '/messages')).status, 404);
    await request('/trash/restore', nativeTrash);
    assert.deepEqual(await conversation(outsideCodex.id), nativeMessages);
    const mcp = await request<{ id: string }>('/mcps', { name: 'docs', url: 'https://example.com/mcp' });
    const start = (agent: Agent, task: string, projectId?: string, model?: string) => request<Run>('/runs', {
      agent, ...(projectId ? { projectId } : { repositoryPath: project }), task, mcpIds: [mcp.id], model,
    });
    const find = async (id: string) => (await state()).runs.find(run => run.id === id);
    const waitStatus = (id: string, status: Run['status']) => eventually(async () => {
      const found = await find(id);
      return found?.status === status ? found : undefined;
    });

    for (const agent of ['claude', 'codex', 'gemini'] as const) {
      const run = agent === 'gemini' ? await start(agent, 'ask a model question', undefined, 'gemini-2.5-flash') : await start(agent, 'first task');
      if (agent === 'gemini') await waitStatus(run.id, 'waiting');
      if (agent === 'claude') {
        await eventually(async () => (await find(run.id))?.sessionId || undefined);
        await request('/runs/' + run.id, { title: 'Pinned Claude title' }, 'PATCH');
        assert.match(await readFile(transcript, 'utf8'), /"customTitle":"Pinned Claude title"/);
      }
      await request('/runs/' + run.id + '/follow-up', { prompt: 'follow-up', model: agent === 'gemini' ? 'gemini-2.5-pro' : undefined });
      const done = await waitStatus(run.id, 'review');
      if (agent === 'gemini') assert.equal(done.model, 'gemini-2.5-pro');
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
    const saved = listingAfterRuns.projects.filter(project => !project.historyOnly);
    assert.equal(saved.length, 1);
    assert.equal(listingAfterRuns.nativeSessions.length, 5);
    assert.ok(listingAfterRuns.nativeSessions.filter(session => session.sessionId !== folderChat).every(session => session.projectId === saved[0].id));
    assert.ok(listingAfterRuns.nativeSessions.every(session => session.sessionId !== '6f302892-8cbe-4c7a-9d26-ae26a2984cf7'));
    const registered = await request<{ id: string }>('/projects', { path: project });
    assert.equal(registered.id, saved[0].id);
    const managed = listingAfterRuns.runs.find(run => run.agent === 'codex')!;
    await request('/trash', { kind: 'chat', id: managed.id });
    const managedHidden = await state();
    assert.ok(!managedHidden.runs.some(run => run.id === managed.id));
    assert.ok(!managedHidden.nativeSessions.some(session => session.sessionId === managed.sessionId));
    await request('/trash', { kind: 'project', id: registered.id });
    const projectHidden = await state();
    assert.ok(!projectHidden.projects.some(project => project.id === registered.id));
    assert.equal(projectHidden.runs.length, 0);
    assert.equal(projectHidden.nativeSessions.length, 1);
    assert.match(await readFile(join(project, 'README.md'), 'utf8'), /^original/);
    await request('/trash/restore', { kind: 'project', id: saved[0].path });
    const projectRestored = await state();
    assert.equal(projectRestored.runs.length, listingAfterRuns.runs.length - 1);
    assert.equal(projectRestored.nativeSessions.length, listingAfterRuns.nativeSessions.length);
    await request('/trash/restore', { kind: 'chat', id: managed.id });
    assert.equal((await find(managed.id))?.status, 'reviewed');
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

    const standalone = await Promise.all((['claude', 'codex', 'gemini'] as const).map(agent =>
      request<Run>('/chats', { agent, task: 'Start a standalone conversation', mcpIds: [mcp.id] })));
    const chatGroup = (await state()).projects.find(project => project.standalone);
    assert.equal(chatGroup?.name, 'Standalone chats');
    assert.equal(new Set(standalone.map(chat => chat.worktree)).size, standalone.length);
    await Promise.all(standalone.map(async chat => {
      assert.equal(chat.projectId, chatGroup?.id);
      assert.equal(chat.base, null);
      assert.deepEqual(await request(`/runs/${chat.id}/workspace`), { cwd: chat.worktree });
      await assert.rejects(execute('git', ['-C', chat.worktree, 'rev-parse', '--show-toplevel']));
      const first = await waitStatus(chat.id, 'reviewed');
      assert.ok(first.sessionId);
      const jiraPrompt = 'Follow-up about https://example.atlassian.net/browse/PROJ-123';
      await request('/runs/' + chat.id + '/follow-up', { prompt: jiraPrompt });
      const second = await waitStatus(chat.id, 'reviewed');
      assert.equal(second.sessionId, first.sessionId);
      const events = await request<Log[]>('/runs/' + chat.id + '/logs');
      assert.deepEqual(events.filter(event => event.kind === 'user').map(event => event.text), [
        'Start a standalone conversation', jiraPrompt,
      ]);
      assert.ok(events.filter(event => event.kind === 'agent').length >= 2);
      assert.equal((await fetch(origin + '/api/runs/' + chat.id + '/diff')).status, 409);
      await writeFile(join(chat.worktree, 'earlier-note.txt'), 'An artifact from the standalone conversation.');
      const attached = await request<Run>('/runs/' + chat.id + '/repository', { repositoryPath: project });
      assert.equal(attached.id, chat.id);
      assert.equal(attached.sessionId, first.sessionId);
      assert.equal(attached.chatCwd, chat.worktree);
      assert.equal(attached.projectId, registered.id);
      assert.ok(attached.base);
      const attachedHead = (await execute('git', ['-C', attached.worktree, 'rev-parse', '--short', 'HEAD'])).stdout.trim();
      assert.deepEqual(await request(`/runs/${attached.id}/workspace`), {
        cwd: chat.worktree, git: { worktree: await realpath(attached.worktree), branch: null, commit: attachedHead },
      });
      assert.equal(await readFile(join(chat.worktree, 'earlier-note.txt'), 'utf8'), 'An artifact from the standalone conversation.');
      assert.deepEqual(await request<Log[]>('/runs/' + chat.id + '/logs'), events);
      await request('/runs/' + chat.id + '/follow-up', { prompt: 'Follow-up in the attached repo' });
      const afterAttachment = await waitStatus(chat.id, 'review');
      assert.equal(afterAttachment.sessionId, first.sessionId);
      const diff = await request<Diff>('/runs/' + chat.id + '/diff');
      assert.match(diff.patch, new RegExp('\\+Finished ' + chat.agent));
      assert.doesNotMatch(diff.patch, /earlier-note/);
    }));

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
    const upload = await fetch(origin + '/api/images', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
    assert.equal(upload.status, 201);
    const reference = (await upload.json() as { id: string }).id;
    const spoofed = await fetch(origin + '/api/images', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: '<svg />' });
    assert.equal(spoofed.status, 400);
    const imageChat = await request<Run>('/chats', {
      agent: 'codex', task: 'Generate image fixture', mcpIds: [mcp.id], references: [reference],
    });
    const originalImageChat = await waitStatus(imageChat.id, 'reviewed');
    const imageLogs = () => request<Log[]>('/runs/' + imageChat.id + '/logs');
    const firstResult = (await imageLogs()).find(event => event.kind === 'image');
    assert.ok(firstResult);
    assert.ok((await imageLogs()).some(event => event.kind === 'reference' && event.text === reference));
    const preview = await fetch(origin + '/api/images/' + firstResult.text);
    assert.equal(preview.headers.get('Content-Type'), 'image/png');
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);
    await request('/runs/' + imageChat.id + '/follow-up', { prompt: 'Generate image fixture edit', references: [firstResult.text] });
    const editedChat = await waitStatus(imageChat.id, 'reviewed');
    assert.equal(editedChat.sessionId, originalImageChat.sessionId);
    const results = (await imageLogs()).filter(event => event.kind === 'image');
    assert.equal(results.length, 2);
    assert.notEqual(results[0].text, results[1].text);
    assert.ok((await imageLogs()).some(event => event.kind === 'reference' && event.text === firstResult.text));

    const imageFollowup = { prompt: 'Native image edit', references: [reference] };
    const lock = join(codexHome, 'native-writer-lock');
    await writeFile(lock, '');
    const blockedEdit = await request<NativeTurn>(stopPath + '/follow-up', imageFollowup);
    const failedEdit = await eventually(async () => {
      const turn = (await state()).nativeTurns?.[outsideCodex.id];
      return turn?.id === blockedEdit.id && turn.status === 'failed' ? turn : undefined;
    });
    assert.equal(failedEdit.notStarted, true);
    assert.match(failedEdit.error ?? '', /This chat is in use in a separate Codex connection/);
    assert.ok(!(await conversation(outsideCodex.id)).messages.some(message => message.text === imageFollowup.prompt));
    await rm(lock);

    const nativeEdit = await request<NativeTurn>(stopPath + '/follow-up', imageFollowup);
    await eventually(async () => {
      const turn = (await state()).nativeTurns?.[outsideCodex.id];
      return turn?.id === nativeEdit.id && turn.status === 'completed' ? turn : undefined;
    });
    const nativeImages = (await conversation(outsideCodex.id)).messages;
    assert.ok(nativeImages.some(message => message.role === 'reference' && message.text === reference));
    const nativeResult = nativeImages.find(message => message.role === 'image');
    assert.ok(nativeResult);
    assert.equal((await fetch(origin + '/api/images/' + nativeResult.text)).status, 200);

    const localInput = { projectId: registered.id, agent: 'codex', task: 'Local Git task', mcpIds: [mcp.id], allowGitWrites: true };
    const invalidPermissions = await fetch(origin + '/api/runs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(localInput),
    });
    assert.equal(invalidPermissions.status, 400);

    const worktreesBefore = await execute('git', ['-C', project, 'worktree', 'list', '--porcelain']);
    await writeFile(join(project, 'local-only.txt'), 'Work already in this checkout.');
    const localRun = await request<Run>('/runs', { ...localInput, workspaceMode: 'local' });
    assert.equal(localRun.workspaceMode, 'local');
    const checkout = await realpath(project);
    const { stdout: branch } = await execute('git', ['-C', project, 'branch', '--show-current']);
    assert.deepEqual(await request(`/runs/${localRun.id}/workspace`), {
      cwd: checkout, git: { worktree: checkout, branch: branch.trim() },
    });
    await waitStatus(localRun.id, 'review');
    await request(`/runs/${localRun.id}/follow-up`, { prompt: 'Local Git follow-up' });
    await waitStatus(localRun.id, 'review');
    assert.equal(await readFile(join(project, 'codex.txt'), 'utf8'), 'Finished codex\n');
    assert.equal((await execute('git', ['-C', project, 'worktree', 'list', '--porcelain'])).stdout, worktreesBefore.stdout);

    const prompt = 'Implement the comparison fixture';
    const comparison = await request<Comparison>('/comparisons', {
      repositoryPath: project, task: prompt, mcpIds: [mcp.id], claudeModel: 'sonnet',
    });
    assert.equal(comparison.base, (await execute('git', ['-C', project, 'rev-parse', 'HEAD'])).stdout.trim());
    const [claude, codex] = await Promise.all([waitStatus(comparison.runs.claude, 'review'), waitStatus(comparison.runs.codex, 'review')]);
    assert.notEqual(claude.worktree, codex.worktree);
    assert.equal(claude.model, 'sonnet');
    assert.equal(codex.model, undefined);
    for (const run of [claude, codex]) {
      assert.equal(run.task, prompt);
      assert.equal(run.base, comparison.base);
      assert.equal(run.workspaceMode, 'worktree');
      assert.equal((await execute('git', ['-C', run.worktree, 'rev-parse', 'HEAD'])).stdout.trim(), comparison.base);
      await assert.rejects(readFile(join(run.worktree, 'local-only.txt')), { code: 'ENOENT' });
      const diff = await request<Diff>(`/runs/${run.id}/diff`);
      assert.match(diff.patch, new RegExp('\\+Finished ' + run.agent));
    }
    const smokePath = `/comparisons/${comparison.id}/smoke`;
    assert.deepEqual(await request(smokePath), { smoke: null });
    const comparisonCheck = await request<{ smoke: ComparisonSmoke }>(smokePath, {
      program: process.execPath, args: ['-e', "const fs = require('node:fs'); console.log(process.cwd()); process.exit(fs.existsSync('claude.txt') ? 0 : 7);"],
    });
    assert.equal(comparisonCheck.smoke.results.claude.passed, true);
    assert.equal(comparisonCheck.smoke.results.codex.passed, false);
    assert.match(comparisonCheck.smoke.results.codex.detail, /status 7/);
    assert.equal(comparisonCheck.smoke.results.claude.output.trim(), await realpath(claude.worktree));
    assert.equal(comparisonCheck.smoke.results.codex.output.trim(), await realpath(codex.worktree));
    assert.deepEqual(await request(smokePath), comparisonCheck);
    assert.deepEqual((await state()).comparisons.find(item => item.id === comparison.id), { ...comparison, checking: false });

    const landing = join(directory, 'landing-checkout');
    await execute('git', ['-C', project, 'worktree', 'add', '-b', 'comparison-target', landing, comparison.base]);
    const landingPath = await realpath(landing);
    const comparisonPath = `/comparisons/${comparison.id}`;
    const targetList = await request<{ targets: BranchCheckout[]; preferredPath: string }>(comparisonPath + '/apply-targets');
    assert.equal(targetList.preferredPath, checkout);
    assert.deepEqual(targetList.targets, [{ path: checkout, branch: branch.trim() }, { path: landingPath, branch: 'comparison-target' }]);
    const previewPath = comparisonPath + '/apply-preview';
    const codexOverlap = await request<BranchApplyPreview>(previewPath, { agent: 'codex', path: checkout });
    assert.deepEqual(codexOverlap.overlaps, ['codex.txt']);
    assert.equal(codexOverlap.token, undefined);

    const source = { agent: 'claude', path: landingPath };
    const previewLanding = () => request<BranchApplyPreview>(previewPath, source);
    const applyPath = comparisonPath + '/apply';
    const blockedApply = (token: string) => fetch(origin + '/api' + applyPath, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...source, token }),
    });
    await writeFile(join(claude.worktree, 'committed.txt'), 'from run commit\n');
    await execute('git', ['-C', claude.worktree, 'add', 'committed.txt']);
    await execute('git', ['-C', claude.worktree, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Run commit']);
    await writeFile(join(claude.worktree, 'README.md'), 'changed by Claude\n');
    const binary = Buffer.from([0, 1, 2, 255]);
    await writeFile(join(claude.worktree, 'binary.dat'), binary);
    await writeFile(join(landing, 'keep-staged.txt'), 'existing staged work\n');
    await execute('git', ['-C', landing, 'add', 'keep-staged.txt']);
    await writeFile(join(landing, 'keep-local.txt'), 'existing untracked work\n');
    const firstPreview = await previewLanding();
    assert.ok(firstPreview.token, JSON.stringify(firstPreview.conflicts));
    assert.deepEqual(firstPreview.files, ['README.md', 'binary.dat', 'claude.txt', 'committed.txt']);
    assert.match(firstPreview.patch, /Binary file changes/);
    await assert.rejects(readFile(join(landing, 'claude.txt')), { code: 'ENOENT' });

    await writeFile(join(landing, 'README.md'), 'uncommitted local edit\n');
    await execute('git', ['-C', landing, 'add', 'README.md']);
    assert.deepEqual((await previewLanding()).overlaps, ['README.md']);
    assert.equal((await blockedApply(firstPreview.token)).status, 409);
    assert.equal(await readFile(join(landing, 'README.md'), 'utf8'), 'uncommitted local edit\n');
    await assert.rejects(readFile(join(landing, 'claude.txt')), { code: 'ENOENT' });

    await execute('git', ['-C', landing, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit', '-m', 'Conflicting target edit', '--', 'README.md']);
    const conflict = await previewLanding();
    assert.deepEqual(conflict.overlaps, []);
    assert.ok(conflict.conflicts.some(error => error.includes('README.md')));
    assert.equal(conflict.token, undefined);
    await writeFile(join(landing, 'README.md'), 'original\n');
    await execute('git', ['-C', landing, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit', '-m', 'Restore target contents', '--', 'README.md']);
    assert.equal((await blockedApply(firstPreview.token)).status, 409);
    const nextPreview = await previewLanding();
    assert.ok(nextPreview.token);
    await appendFile(join(claude.worktree, 'claude.txt'), 'edited after preview\n');
    assert.equal((await blockedApply(nextPreview.token)).status, 409);
    const updatedPreview = await previewLanding();
    assert.ok(updatedPreview.token);
    const applied = await request<{ target: BranchCheckout; files: string[] }>(applyPath, { ...source, token: updatedPreview.token });
    assert.deepEqual(applied.files, updatedPreview.files);
    assert.deepEqual(applied.target, { path: landingPath, branch: 'comparison-target' });
    assert.deepEqual(await readFile(join(landing, 'binary.dat')), binary);
    assert.equal(await readFile(join(landing, 'claude.txt'), 'utf8'), 'Finished claude\nedited after preview\n');
    assert.equal(await readFile(join(landing, 'keep-local.txt'), 'utf8'), 'existing untracked work\n');
    assert.equal((await execute('git', ['-C', landing, 'rev-parse', 'HEAD'])).stdout.trim(), updatedPreview.head);
    assert.deepEqual((await execute('git', ['-C', landing, 'diff', '--cached', '--name-only'])).stdout.trim().split('\n'),
      [...updatedPreview.files, 'keep-staged.txt']);
    assert.equal((await execute('git', ['-C', claude.worktree, 'diff', '--cached', '--name-only'])).stdout, '');
  } finally {
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      await once(server, 'exit');
    }
    await rm(directory, { recursive: true, force: true });
  }
});
