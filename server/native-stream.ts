import type { ChildProcess } from 'node:child_process';
import type { NativeSession } from '../src/types.ts';
import { withCodexServer } from './codex-rpc.ts';
import { signedInEnv } from './providers.ts';

export type NativeOutput = {
  text: (id: string, text: string, replace?: boolean) => void;
  activity: (text: string) => void;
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
type CodexItem = { id: string; type: string; text?: string };
const tools: Record<string, string> = {
  commandExecution: 'Running a command', fileChange: 'Editing files', mcpToolCall: 'Using an MCP tool',
  dynamicToolCall: 'Using a tool', webSearch: 'Searching the web', imageView: 'Viewing an image',
};

export async function streamCodexTurn(session: NativeSession, executable: string, prompt: string, output: NativeOutput,
  signal: AbortSignal, onChild: (child: ChildProcess) => void) {
  const threadId = session.sessionId;
  let starting = false;
  let turnId: string | undefined;
  let requestInterrupt: (() => void) | undefined;
  let complete!: (turn: CodexTurn) => void;
  const completed = new Promise<CodexTurn>(resolve => { complete = resolve; });
  const interrupt = () => requestInterrupt?.();
  signal.addEventListener('abort', interrupt);
  try {
    await withCodexServer(async request => {
      const resumed = await request<{ thread: { id: string; status?: { type: string } } }>('thread/resume', {
        threadId, cwd: session.cwd, approvalPolicy: 'never', sandbox: 'workspace-write', excludeTurns: true,
      });
      if (resumed.thread.id !== threadId) throw new Error('Codex did not resume the requested chat.');
      if (resumed.thread.status?.type === 'active') throw new Error('This chat already has an active turn.');
      signal.throwIfAborted();
      output.activity('Working…');
      starting = true;
      const started = await request<{ turn: CodexTurn }>('turn/start', {
        threadId, input: [{ type: 'text', text: prompt, text_elements: [] }], cwd: session.cwd,
      });
      turnId = started.turn.id;
      requestInterrupt = () => { void request('turn/interrupt', { threadId, turnId }).catch(() => {}); };
      if (signal.aborted) interrupt();
      const turn = await completed;
      if (turn.status !== 'completed') throw new Error(turn.error?.message || 'Codex did not complete the follow-up.');
    }, {
      executable, cwd: session.cwd, env: signedInEnv(), onChild,
      onNotification(method, input) {
        const params = input as { threadId?: string; turnId?: string; turn?: CodexTurn; item?: CodexItem; itemId?: string; delta?: string } | null;
        if (!starting || params?.threadId !== threadId) return;
        if (method === 'turn/started' && params.turn) turnId ??= params.turn.id;
        if (method === 'turn/completed' && params.turn && params.turn.id === turnId) complete(params.turn);
        if (!turnId || params.turnId !== turnId) return;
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
      },
    });
  } finally {
    signal.removeEventListener('abort', interrupt);
  }
}
