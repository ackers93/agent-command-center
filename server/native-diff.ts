import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import type { Diff, NativeSession } from '../src/types.ts';
import { withCodexServer } from './codex-rpc.ts';
import { execute, providerEnv } from './providers.ts';

const limit = 450_000;
const options = { env: { ...providerEnv, GIT_OPTIONAL_LOCKS: '0' }, timeout: 15_000, maxBuffer: limit };

export async function snapshotNativeWorktree(cwd: string) {
  const git = (args: string[]) => execute('git', ['-C', cwd, ...args], options);
  const { stdout } = await git(['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-path', 'objects']);
  const [root, objects] = stdout.trimEnd().split('\n');
  if (!root || !objects) throw new Error('No Git working tree');

  // Disable external clean/process filters and fsmonitor while collecting a private snapshot.
  const filters = await git(['config', '--name-only', '--get-regexp', '^filter\..*\.(clean|process|required)$']).catch(error => {
    if (error.code === 1) return { stdout: '' };
    throw error;
  });
  const config = filters.stdout.trim().split('\n').filter(Boolean)
    .flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')]);
  const temporary = await mkdtemp(join(tmpdir(), 'village-native-diff-'));
  const scratchObjects = join(temporary, 'objects');
  const env = {
    ...options.env, GIT_INDEX_FILE: join(temporary, 'index'), GIT_OBJECT_DIRECTORY: scratchObjects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: [objects, providerEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(delimiter),
  };
  const scratch = (args: string[]) => execute('git', ['-C', root, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.splitIndex=false', ...config, ...args], { ...options, env });
  async function capture() {
    const head = await git(['rev-parse', '--verify', 'HEAD']).then(result => result.stdout.trim(), () => '--empty');
    await scratch(['read-tree', head]);
    await scratch(['add', '-A']);
    return (await scratch(['write-tree'])).stdout.trim();
  }
  const discard = () => rm(temporary, { recursive: true, force: true });
  try {
    await mkdir(scratchObjects);
    const before = await capture();
    return {
      discard,
      async finish(): Promise<Diff> {
        const after = await capture();
        const base = ['diff', '--no-ext-diff', '--no-textconv'];
        const { stdout: status } = await scratch([...base, '--name-status', before, after, '--']);
        try {
          const { stdout: patch } = await scratch([...base, '--no-color', before, after, '--']);
          return { status, patch, truncated: false };
        } catch (error) {
          const result = error as { code?: string; stdout?: string };
          if (result.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
          return { status, patch: (result.stdout ?? '').slice(0, limit), truncated: true };
        }
      },
    };
  } catch (error) {
    await discard();
    throw error;
  }
}

type FileEdit = { path?: string; diff?: string; kind?: { type?: string; move_path?: string | null } };
type RecordedTurn = { items: { type: string; status?: string; changes?: FileEdit[] }[] };

export async function recordedNativeDiff(session: NativeSession): Promise<Diff> {
  if (session.agent === 'gemini') return { status: '', patch: '', truncated: false };
  let edits: FileEdit[];
  if (session.agent === 'codex') {
    edits = await withCodexServer(async request => {
      let turns: RecordedTurn[];
      try {
        const result = await request<{ data: RecordedTurn[] }>('thread/turns/list', {
          threadId: session.sessionId, limit: 100, sortDirection: 'desc', itemsView: 'full',
        });
        turns = result.data.reverse();
      } catch (error) {
        if (!(error instanceof Error) || !/unknown method|method not found/i.test(error.message)) throw error;
        const result = await request<{ thread: { turns: RecordedTurn[] } }>('thread/read', { threadId: session.sessionId, includeTurns: true });
        turns = result.thread.turns.slice(-100);
      }
      return turns.flatMap(turn => turn.items.flatMap(item =>
        item.type === 'fileChange' && item.status === 'completed' ? item.changes ?? [] : []));
    });
  } else {
    const rows = await getSessionMessages(session.sessionId);
    type Block = { type: string; id?: string; name?: string; tool_use_id?: string; is_error?: boolean;
      input?: { file_path?: string; old_string?: string; new_string?: string; replace_all?: boolean } };
    const blocks = rows.flatMap(row => {
      const content = (row.message as { content?: unknown } | undefined)?.content;
      return Array.isArray(content) ? content as Block[] : [];
    });
    const successful = new Set(blocks.filter(block => block.type === 'tool_result' && !block.is_error).map(block => block.tool_use_id));
    edits = blocks.flatMap(block => {
      const input = block.input;
      if (block.type !== 'tool_use' || block.name !== 'Edit' || !successful.has(block.id) ||
          typeof input?.file_path !== 'string' || typeof input.old_string !== 'string' || typeof input.new_string !== 'string') return [];
      const lines = (text: string, prefix: string) => text ? text.split('\n').map(line => prefix + line).join('\n') : '';
      return [{
        path: input.file_path,
        diff: [input.replace_all ? '@@ Replace all matching text @@' : '@@ Edited text @@',
          lines(input.old_string, '-'), lines(input.new_string, '+')].filter(Boolean).join('\n'),
      }];
    });
  }
  const paths = new Set<string>();
  const sections: string[] = [];
  let size = 0;
  let truncated = false;
  for (const edit of edits) {
    if (typeof edit.diff !== 'string' || typeof edit.path !== 'string') continue;
    const relativePath = (path: string) => path.startsWith('/') ? relative(session.cwd, path) : path;
    const oldPath = relativePath(edit.path);
    const move = edit.kind?.move_path || undefined;
    const path = move ? relativePath(move) : oldPath;
    const adding = edit.kind?.type === 'add';
    const deleting = edit.kind?.type === 'delete';
    let body = edit.diff.replace(/\r\n/g, '\n');
    if (adding || deleting) {
      if (body) {
        const lines = body.replace(/\n$/, '').split('\n');
        const range = adding ? `-0,0 +1,${lines.length}` : `-1,${lines.length} +0,0`;
        body = `@@ ${range} @@\n` + lines.map(line => (adding ? '+' : '-') + line).join('\n');
        if (!edit.diff.endsWith('\n')) body += '\n\\ No newline at end of file';
      } else body = adding ? 'Empty file added' : 'Empty file deleted';
    } else if (move) {
      const moveNote = '\n\nMoved to: ' + move;
      if (body.endsWith(moveNote)) body = body.slice(0, -moveNote.length);
    }
    if (!body && !move) continue;
    const from = adding ? '/dev/null' : JSON.stringify('a/' + oldPath);
    const to = deleting ? '/dev/null' : JSON.stringify('b/' + path);
    // The provider can return either an entire patch or a hunk without a file header.
    const section = body.startsWith('diff --git ') && !adding && !deleting ? body + (body.endsWith('\n') ? '' : '\n')
      : `diff --git ${JSON.stringify('a/' + oldPath)} ${JSON.stringify('b/' + path)}\n` +
        `--- ${from}\n+++ ${to}\n` + (body.startsWith('--- ') ? body.split('\n').slice(2).join('\n') : body) + '\n';
    paths.add(path);
    sections.push(section.slice(0, limit - size));
    size += section.length;
    if (size >= limit) { truncated = true; break; }
  }
  return { patch: sections.join(''), status: [...paths].join('\n'), truncated };
}
