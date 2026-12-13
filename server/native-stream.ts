import type { ChildProcess } from 'node:child_process';
import type { NativeSession } from '../src/types.ts';
import { codexControlSocket, withCodexServer } from './codex-rpc.ts';
import { signedInEnv } from './providers.ts';

export type NativeOutput = {
  text: (id: string, text: string, replace?: boolean) => void;
  activity: (text: string) => void;
  image?: (path?: string | null, result?: string) => Promise<void>;
};

type ClaudeBlock = { type?: string; text?: string; name?: string };

export function claudeOutput(output: NativeOutput) {
  let message = 0;
  let streamed = false;
  let fallback = 0;
  function tool(name = '') {
    output.activity(/^[\w-]{1,80}$/.test(name) ? 'Using ' + name : 'Using a tool');
  }
  function text(id: string, text?: string) {
    if (!text) return;
    output.activity('Writing reply…');
    output.text(id, text);
  }
  return (line: string) => {
    let value: {
      type: string;
      event?: { type: string; index: number; delta?: ClaudeBlock; content_block?: ClaudeBlock };
      message?: { content: ClaudeBlock[] };
    };
    try { value = JSON.parse(line); } catch { return; }
    if (value?.type === 'stream_event' && value.event) {
      const event = value.event;
      const id = `claude-${message}-${event.index}`;
      if (event.type === 'message_start') {
        message++;
        streamed = false;
      } else if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
        tool(event.content_block.name);
      } else if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
        streamed = true;
        text(id, event.delta.text);
      } else if (event.type === 'content_block_start' && event.content_block?.type === 'text' && event.content_block.text) {
        streamed = true;
        text(id, event.content_block.text);
      }
    } else if (value?.type === 'assistant' && Array.isArray(value.message?.content)) {
      for (const block of value.message.content) {
        if (block.type === 'tool_use') tool(block.name);
        if (!streamed && block.type === 'text') text('claude-complete-' + ++fallback, block.text);
      }
    }
  };
}

type CodexTurn = { id: string; status: string; error?: { message?: string } | null };
type CodexItem = { id: string; type: string; text?: string; status?: string; savedPath?: string | null; result?: string };

export class CodexChatInUse extends Error {
  constructor(shared = false) {
    super(shared
      ? 'Codex is already working in this chat. Wait for it to finish, then send your follow-up here.'
      : 'This chat is in use in a separate Codex connection. Open Codex through the shared App Server or close the chat there, then try again here.');
  }
}

const tools: Record<string, string> = {
  commandExecution: 'Running a command', fileChange: 'Editing files', mcpToolCall: 'Using an MCP tool',
  dynamicToolCall: 'Using a tool', webSearch: 'Searching the web', imageView: 'Viewing an image',
  imageGeneration: 'Generating an image…',
};

type CodexNotification = {
  threadId?: string; turnId?: string; turn?: CodexTurn; item?: CodexItem; itemId?: string; delta?: string;
};
type CodexThread = { thread: { id: string; status?: { type: string } } };

export async function streamCodexTurn(session: NativeSession, executable: string, prompt: string, output: NativeOutput,
  signal: AbortSignal, onChild: (child: ChildProcess) => void, references: string[] = [], model?: string) {
  const threadId = session.sessionId;
  let starting = false;
  let turnId: string | undefined;
  const earlyEvents: { method: string; params: CodexNotification }[] = [];
  let requestInterrupt: (() => void) | undefined;
  let complete!: (turn: CodexTurn) => void;
  const completed = new Promise<CodexTurn>(resolve => { complete = resolve; });
  const images: Promise<void>[] = [];
  const interrupt = () => requestInterrupt?.();
  signal.addEventListener('abort', interrupt);
  function notify(method: string, params: CodexNotification | null) {
    if (!starting || params?.threadId !== threadId) return;
    if (!turnId) {
      if (earlyEvents.length < 128) earlyEvents.push({ method, params });
      return;
    }
    if (method === 'turn/completed' && params.turn && params.turn.id === turnId) complete(params.turn);
    if (params.turnId !== turnId) return;
    if (method === 'item/agentMessage/delta' && params.itemId && typeof params.delta === 'string') {
      output.activity('Writing reply…');
      output.text(params.itemId, params.delta);
    }
    if (method === 'item/started' && params.item && Object.hasOwn(tools, params.item.type)) {
      output.activity(tools[params.item.type]);
    }
    if (method === 'item/completed' && params.item?.type === 'agentMessage' && params.item.text) {
      output.text(params.item.id, params.item.text, true);
    }
    if (method === 'item/completed' && params.item?.type === 'imageGeneration' && params.item.status === 'completed' && output.image) {
      images.push(output.image(params.item.savedPath, params.item.result));
    }
  }

  async function run(socket?: string) {
    return withCodexServer(async request => {
      if (socket) {
        const { thread } = await request<CodexThread>('thread/read', { threadId, includeTurns: false });
        if (!thread.status || thread.status.type === 'notLoaded') return false;
        if (thread.status.type === 'active') throw new CodexChatInUse(true);
      }
      const resumed = await request<CodexThread>('thread/resume', {
        threadId, excludeTurns: true,
        ...(socket ? {} : { cwd: session.cwd, approvalPolicy: 'never', sandbox: 'workspace-write' }),
      }).catch(error => {
        if (error instanceof Error && /already has an active writer/i.test(error.message)) throw new CodexChatInUse();
        throw error;
      });
      if (resumed.thread.id !== threadId) throw new Error('Codex did not resume the requested chat.');
      if (resumed.thread.status?.type === 'active') throw new CodexChatInUse(!!socket);
      signal.throwIfAborted();
      output.activity('Working…');
      starting = true;
      const started = await request<{ turn: CodexTurn }>('turn/start', {
        ...(model ? { model } : {}),
        threadId, input: [{ type: 'text', text: prompt, text_elements: [] }, ...references.map(path => ({ type: 'localImage', path }))],
        ...(socket ? {} : { cwd: session.cwd }),
      });
      turnId = started.turn.id;
      for (const event of earlyEvents.splice(0)) notify(event.method, event.params);
      requestInterrupt = () => { void request('turn/interrupt', { threadId, turnId }).catch(() => {}); };
      if (signal.aborted) interrupt();
      const turn = await completed;
      await Promise.allSettled(images);
      if (turn.status !== 'completed') throw new Error(turn.error?.message || 'Codex did not complete the follow-up.');
      return true;
    }, {
      executable, cwd: session.cwd, env: signedInEnv(), onChild, socket,
      onNotification: (method, input) => notify(method, input as CodexNotification | null),
    });
  }

  try {
    const socket = await codexControlSocket();
    if (socket) {
      try {
        if (await run(socket)) return;
      } catch (error) {
        if (starting || error instanceof CodexChatInUse) throw error;
      }
    }
    signal.throwIfAborted();
    await run();
  } finally {
    signal.removeEventListener('abort', interrupt);
  }
}
