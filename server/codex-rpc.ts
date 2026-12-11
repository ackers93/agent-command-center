import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { findCli, providerEnv } from './providers.ts';

type Request = <T>(method: string, params: object) => Promise<T>;

export async function withCodexServer<T>(work: (request: Request) => Promise<T>): Promise<T> {
  const executable = await findCli('codex');
  if (!executable) throw new Error('Codex CLI unavailable.');
  const child = spawn(executable, ['app-server', '--listen', 'stdio://'], { env: providerEnv, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let sequence = 0;
  let closed: Error | undefined;
  function fail(error: Error) {
    closed = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.once('close', () => fail(new Error('Codex App Server exited.')));
  lines.on('line', line => {
    let message: { id?: number; result?: unknown; error?: { message?: string } };
    try { message = JSON.parse(line); } catch { return; }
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
    return await new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: value => resolve(value as T), reject });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  };
  const timeout = setTimeout(() => fail(new Error('Codex App Server timed out.')), 15_000);
  try {
    await request('initialize', { clientInfo: { name: 'agent-village', version: '0.1.0' } });
    child.stdin.write('{"method":"initialized"}\n');
    return await work(request);
  } finally {
    clearTimeout(timeout);
    lines.close();
    child.stdin.end();
    const cleanup = setTimeout(() => child.kill(), 750);
    cleanup.unref();
    child.once('close', () => clearTimeout(cleanup));
  }
}
