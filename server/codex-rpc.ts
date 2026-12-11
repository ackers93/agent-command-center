import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { findCli, providerEnv } from './providers.ts';

type Request = <T>(method: string, params: object) => Promise<T>;
type ServerOptions = {
  executable?: string; cwd?: string; env?: NodeJS.ProcessEnv;
  onChild?: (child: ChildProcess) => void;
  onNotification?: (method: string, params: unknown) => void;
};

export async function withCodexServer<T>(work: (request: Request) => Promise<T>, options: ServerOptions = {}): Promise<T> {
  const executable = options.executable ?? await findCli('codex');
  if (!executable) throw new Error('Codex CLI unavailable.');
  const child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
    cwd: options.cwd, env: options.env ?? providerEnv, detached: !!options.onChild, stdio: ['pipe', 'pipe', 'ignore'],
  });
  options.onChild?.(child);
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let sequence = 0;
  let closed: Error | undefined;
  let rejectTransport!: (error: Error) => void;
  const transportClosed = new Promise<never>((_resolve, reject) => { rejectTransport = reject; });
  function fail(error: Error) {
    if (closed) return;
    closed = error;
    rejectTransport(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.once('close', () => fail(new Error('Codex App Server exited.')));
  lines.on('line', line => {
    let message: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };
    try { message = JSON.parse(line); } catch { return; }
    if (message?.method) {
      if (message.id === undefined) options.onNotification?.(message.method, message.params);
      else child.stdin.write(JSON.stringify({
        id: message.id, error: { code: -32601, message: 'Interactive requests are unavailable in the dashboard.' },
      }) + '\n');
      return;
    }
    if (typeof message?.id !== 'number') return;
    const callback = pending.get(message.id);
    if (!callback) return;
    pending.delete(message.id);
    if (message.error) callback.reject(new Error(message.error.message || 'Codex rejected the request.'));
    else callback.resolve(message.result);
  });
  const request: Request = async <T>(method: string, params: object) => {
    if (closed) throw closed;
    const id = ++sequence;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: value => resolve(value as T), reject });
        timer = setTimeout(() => reject(new Error('Codex App Server timed out.')), 15_000);
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  };
  try {
    return await Promise.race([transportClosed, (async () => {
      await request('initialize', { clientInfo: { name: 'agent-village', version: '0.1.0' } });
      child.stdin.write('{"method":"initialized"}\n');
      return await work(request);
    })()]);
  } finally {
    lines.close();
    child.stdin.end();
    const cleanup = setTimeout(() => child.kill(), 750);
    cleanup.unref();
    child.once('close', () => clearTimeout(cleanup));
  }
}
