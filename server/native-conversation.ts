import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import type { NativeConversation, NativeSession } from '../src/types.ts';
import { withCodexServer } from './codex-rpc.ts';

type Message = NativeConversation['messages'][number];
type ContentBlock = { type?: string; text?: string };
type CodexTurn = { items: { type: string; text?: string; content?: unknown }[] };
const pageSize = 24;

function textOf(content: unknown) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return (content as (ContentBlock | null)[]).flatMap(block => {
    if (block?.type === 'text' && typeof block.text === 'string') return [block.text];
    if (['image', 'localImage', 'input_image'].includes(block?.type ?? '')) return ['[Image]'];
    return [];
  }).join('\n\n').trim();
}

function page<T>(items: T[], before?: string) {
  const end = before === undefined ? items.length : Math.min(Number(before), items.length);
  const start = Math.max(0, end - pageSize);
  return { items: items.slice(start, end), older: start ? String(start) : undefined };
}

function codexMessages(turns: CodexTurn[]): Message[] {
  return turns.flatMap(turn => turn.items.flatMap(item => {
    const role = item.type === 'userMessage' ? 'user' : item.type === 'agentMessage' ? 'assistant' : undefined;
    const text = role && textOf(role === 'user' ? item.content : item.text);
    return role && text ? [{ role, text }] : [];
  }));
}

export async function readNativeConversation(session: NativeSession, before?: string): Promise<NativeConversation> {
  if (session.agent === 'claude') {
    const transcript = await getSessionMessages(session.sessionId);
    const messages = transcript.flatMap<Message>(entry => {
      if (entry.type !== 'user' && entry.type !== 'assistant') return [];
      const text = textOf((entry.message as { content?: unknown } | null)?.content);
      return text ? [{ role: entry.type, text }] : [];
    });
    const result = page(messages, before);
    return { messages: result.items, older: result.older };
  }

  return withCodexServer(async request => {
    if (!before?.startsWith('legacy:')) {
      try {
        const result = await request<{ data: CodexTurn[]; nextCursor?: string | null }>('thread/turns/list', {
          threadId: session.sessionId, limit: 12, sortDirection: 'desc', itemsView: 'full',
          ...(before ? { cursor: before } : {}),
        });
        return { messages: codexMessages(result.data.reverse()), older: result.nextCursor || undefined };
      } catch (error) {
        if (before || !(error instanceof Error) || !/unknown method|method not found/i.test(error.message)) throw error;
      }
    }
    const result = await request<{ thread: { turns: CodexTurn[] } }>('thread/read', {
      threadId: session.sessionId, includeTurns: true,
    });
    const older = page(codexMessages(result.thread.turns), before?.slice('legacy:'.length));
    return { messages: older.items, older: older.older && 'legacy:' + older.older };
  });
}
