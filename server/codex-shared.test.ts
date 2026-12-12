import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { CodexChatInUse, streamCodexTurn } from './native-stream.ts';
import type { NativeSession } from '../src/types.ts';

test('uses the App Server that already owns an open Codex chat', { timeout: 8_000 }, async () => {
  const home = await mkdtemp('/tmp/village-codex-');
  const control = join(home, 'app-server-control');
  const http = createServer();
  const sockets = new WebSocketServer({ server: http });
  const originalHome = process.env.CODEX_HOME;
  const threadId = 'dd0c4b80-9768-4339-b810-533c58d3ce0a';
  const session = { sessionId: threadId, cwd: home } as NativeSession;
  const reference = join(home, 'reference.png');
  let status = 'active';
  let starts = 0;
  let resumes = 0;
  let startInput: unknown;
  let resumeParams: unknown;
  const output: string[] = [];
  const images: (string | null | undefined)[] = [];
  sockets.on('connection', socket => {
    socket.on('message', data => {
      const { id, method, params } = JSON.parse(data.toString());
      const reply = (result: object) => socket.send(JSON.stringify({ id, result }));
      if (method === 'initialize') reply({});
      if (method === 'thread/read') reply({ thread: { id: threadId, status: { type: status } } });
      if (method === 'thread/resume') {
        resumes++;
        resumeParams = params;
        reply({ thread: { id: threadId, status: { type: status } } });
      }
      if (method === 'turn/start') {
        starts++;
        startInput = params;
        const turnId = 'dashboard-turn';
        const notify = (method: string, fields: object) => socket.send(JSON.stringify({ method, params: { threadId, turnId, ...fields } }));
        notify('turn/started', { turn: { id: 'desktop-turn', status: 'inProgress' } });
        notify('item/agentMessage/delta', { turnId: 'desktop-turn', itemId: 'unrelated', delta: 'Other reply' });
        notify('item/agentMessage/delta', { itemId: 'reply', delta: 'Dashboard reply' });
        notify('item/completed', { item: { id: 'image', type: 'imageGeneration', status: 'completed', savedPath: 'image.png' } });
        notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
        reply({ turn: { id: turnId, status: 'inProgress' } });
      }
    });
  });
  try {
    await mkdir(control);
    http.listen(join(control, 'app-server-control.sock'));
    await once(http, 'listening');
    process.env.CODEX_HOME = home;
    const followUp = () => streamCodexTurn(session, '/missing-codex', 'Edit this image', {
      text: (_id, text) => { output.push(text); },
      activity: () => {},
      image: async path => { images.push(path); },
    }, new AbortController().signal, () => assert.fail('Unexpected standalone Codex process'), [reference]);

    await assert.rejects(followUp(), CodexChatInUse);
    assert.equal(resumes, 0);
    assert.equal(starts, 0);
    status = 'idle';
    await followUp();
    assert.equal(starts, 1);
    assert.equal(resumes, 1);
    assert.deepEqual(resumeParams, { threadId, excludeTurns: true });
    assert.deepEqual(startInput, { threadId, input: [
      { type: 'text', text: 'Edit this image', text_elements: [] },
      { type: 'localImage', path: reference },
    ] });
    assert.deepEqual(output, ['Dashboard reply']);
    assert.deepEqual(images, ['image.png']);
  } finally {
    if (originalHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalHome;
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise<void>(resolve => http.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});
