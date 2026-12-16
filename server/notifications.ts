import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NotificationPermission } from '../src/types.ts';
import { execute } from './providers.ts';

type NotificationCommand = ['status'] | ['authorize'] | ['post', string, string, string];

export async function macNotification(bundle: string, command: NotificationCommand): Promise<NotificationPermission> {
  if (process.platform !== 'darwin' || !existsSync(join(bundle, 'Contents', 'MacOS', 'AgentDashboard'))) return 'unavailable';
  const exchange = await mkdtemp(join(tmpdir(), 'village-notification-')).catch(() => undefined);
  if (!exchange) return 'unavailable';
  try {
    const output = join(exchange, 'response');
    await execute('/usr/bin/open', ['-n', '-W', '-g', '--stdout', output, '-a', bundle, '--args', '--notification', ...command], {
      timeout: command[0] === 'authorize' ? 120_000 : 10_000, maxBuffer: 16_000,
    });
    const result = (await readFile(output, 'utf8')).trim();
    return result === 'allowed' || result === 'denied' || result === 'not-determined' ? result : 'unavailable';
  } catch { return 'unavailable'; }
  finally { await rm(exchange, { recursive: true, force: true }).catch(() => {}); }
}
