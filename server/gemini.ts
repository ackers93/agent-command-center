import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Run } from '../src/types.ts';
import type { AgentEvent } from './providers.ts';

export const geminiInitialize = { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agent-village', version: '0.1.0' } };

type Message = {
  id?: number | string;
  method?: string;
  error?: { code?: number; message?: string };
  result?: { sessionId?: string; protocolVersion?: number; stopReason?: string; modes?: { availableModes?: { id: string }[] } };
  params?: {
    toolCall?: { title?: string };
    update?: { sessionUpdate?: string; content?: { text?: string }; title?: string };
  };
};

export function runGemini(
  child: ChildProcess,
  run: Pick<Run, 'sessionId' | 'mcps' | 'worktree' | 'chatCwd' | 'geminiBackend'>,
  prompt: string,
  env: NodeJS.ProcessEnv,
  emit: (event: AgentEvent) => void,
  finish: () => void,
) {
  if (!child.stdin || !child.stdout) throw new Error('Gemini protocol streams unavailable.');
  const input = child.stdin;
  const output = createInterface({ input: child.stdout });
  let prompting = false;
  let done = false;
  let sessionId: string | null = null;
  const send = (message: object) => { if (input.writable) input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); };
  const complete = () => {
    if (done) return;
    done = true;
    clearTimeout(startupDeadline);
    finish();
    input.end();
    const timeout = setTimeout(() => child.kill('SIGTERM'), 900);
    timeout.unref();
    child.once('close', () => clearTimeout(timeout));
  };
  const startupDeadline = setTimeout(() => {
    emit({ kind: 'system', text: 'Gemini did not open a session. Check native sign-in and CLI settings.', failed: true });
    complete();
  }, 25_000);
  startupDeadline.unref();
  child.once('close', () => clearTimeout(startupDeadline));
  const mcpServers = run.mcps.map(server => ({
    type: 'http', name: server.name, url: server.url,
    headers: server.tokenEnv ? [{ name: 'Authorization', value: 'Bearer ' + env[server.tokenEnv] }] : [],
  }));
  function startPrompt() {
    clearTimeout(startupDeadline);
    prompting = true;
    send({ id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: prompt }] } });
  }
  input.on('error', error => { if (!done && (error as NodeJS.ErrnoException).code !== 'EPIPE') emit({ kind: 'system', text: error.message, failed: true }); });
  output.on('line', line => {
    if (done) return;
    let message: Message;
    try { message = JSON.parse(line) as Message; }
    catch { emit({ kind: 'system', text: line }); return; }

    if (message.method === 'session/request_permission') {
      emit({ kind: 'system', attention: true, text: 'Gemini needs permission for ' + (message.params?.toolCall?.title ?? 'a tool') + '.' });
      send({ id: message.id, result: { outcome: { outcome: 'cancelled' } } });
      return;
    }
    if (message.method === 'session/update') {
      const update = message.params?.update;
      if (update?.sessionUpdate === 'session_info_update' && update.title) emit({ title: update.title });
      if (!prompting) return;
      if (update?.sessionUpdate === 'agent_message_chunk') emit({ kind: 'agent', text: update.content?.text });
      else if (update?.sessionUpdate === 'tool_call') emit({ kind: 'tool', text: update.title ?? 'Tool call' });
      return;
    }
    if (message.method && message.id !== undefined) {
      send({ id: message.id, error: { code: -32601, message: 'Unsupported client method' } });
      return;
    }
    if (message.error) {
      const text = message.error.code === -32000 && /api key.*missing|auth.*required|sign.in|log.in|credential/i.test(message.error.message ?? '')
        ? 'Gemini needs Google sign-in. Run npm run gemini:login and choose Sign in with Google.'
        : message.error.message ?? 'Gemini protocol request failed.';
      emit({ kind: 'system', text, failed: true });
      complete();
    } else if (message.id === 1) {
      send({ id: 2, method: run.sessionId ? 'session/load' : 'session/new',
        params: { cwd: run.chatCwd ?? run.worktree, mcpServers, ...(run.sessionId ? { sessionId: run.sessionId } : {}) } });
    } else if (message.id === 2) {
      sessionId = message.result?.sessionId ?? run.sessionId;
      if (!sessionId) {
        emit({ kind: 'system', text: 'Gemini did not create a session.', failed: true });
        complete();
        return;
      }
      if (run.sessionId && sessionId !== run.sessionId) {
        emit({ kind: 'system', text: 'Gemini did not resume the original session.', failed: true });
        complete();
        return;
      }
      emit({ sessionId });
      if (run.geminiBackend === 'antigravity' && message.result?.modes?.availableModes?.some(mode => mode.id === 'accept-edits')) {
        send({ id: 4, method: 'session/set_mode', params: { sessionId, modeId: 'accept-edits' } });
      } else startPrompt();
    } else if (message.id === 4) {
      startPrompt();
    } else if (message.id === 3) {
      const reason = message.result?.stopReason;
      if (reason && reason !== 'end_turn' && reason !== 'cancelled') {
        emit({ kind: 'system', text: 'Gemini ended the turn: ' + reason.replaceAll('_', ' ') + '.', attention: true });
      }
      complete();
    }
  });
  send({ id: 1, method: 'initialize', params: geminiInitialize });
  return (sessionId: string) => send({ method: 'session/cancel', params: { sessionId } });
}
