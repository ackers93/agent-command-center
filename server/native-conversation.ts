import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import type { NativeConversation, NativeSession } from '../src/types.ts';
import { withCodexServer } from './codex-rpc.ts';
import type { chatImageStore } from './chat-images.ts';
import { geminiMessages } from './gemini-history.ts';

type Message = NativeConversation['messages'][number];
type ContentBlock = { type?: string; text?: string; path?: string };
type CodexTurn = { items: {
  type: string; text?: string; content?: unknown; status?: string; savedPath?: string | null; result?: string;
}[] };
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

async function codexMessages(turns: CodexTurn[], sessionId: string, images: ReturnType<typeof chatImageStore>): Promise<Message[]> {
  const messages: Message[] = [];
  for (const item of turns.flatMap(turn => turn.items)) {
    if (item.type === 'imageGeneration' && item.status === 'completed') {
      const id = await images.generated(sessionId, item.savedPath, item.result).catch(() => undefined);
      if (id) messages.push({ role: 'image', text: id });
    } else if (item.type === 'agentMessage' && item.text?.trim()) {
      messages.push({ role: 'assistant', text: item.text.trim() });
    } else if (item.type === 'userMessage') {
      const text = typeof item.content === 'string' ? item.content.trim()
        : textOf(Array.isArray(item.content) ? item.content.filter(block => block?.type === 'text') : item.content);
      if (text) messages.push({ role: 'user', text });
      for (const block of Array.isArray(item.content) ? item.content as ContentBlock[] : []) {
        if (block?.type !== 'image' && block?.type !== 'localImage') continue;
        const id = typeof block.path === 'string' && await images.referenceId(block.path);
        messages.push(id ? { role: 'reference', text: id } : { role: 'user', text: '[Image]' });
      }
    }
  }
  return messages;
}

export async function readNativeConversation(session: NativeSession, before: string | undefined,
  images: ReturnType<typeof chatImageStore>): Promise<NativeConversation> {
  if (session.agent === 'gemini') {
    const result = page(await geminiMessages(session), before);
    return { messages: result.items, older: result.older };
  }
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
        return { messages: await codexMessages(result.data.reverse(), session.sessionId, images), older: result.nextCursor || undefined };
      } catch (error) {
        if (before || !(error instanceof Error) || !/unknown method|method not found/i.test(error.message)) throw error;
      }
    }
    const result = await request<{ thread: { turns: CodexTurn[] } }>('thread/read', {
      threadId: session.sessionId, includeTurns: true,
    });
    const older = page(await codexMessages(result.thread.turns, session.sessionId, images), before?.slice('legacy:'.length));
    return { messages: older.items, older: older.older && 'legacy:' + older.older };
  });
}
