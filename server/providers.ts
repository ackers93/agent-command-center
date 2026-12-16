import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Agent, Log, ModelChoice, Run } from '../src/types.ts';

export const execute = promisify(execFile);
export const providerEnv = { ...process.env };
for (const key of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'GEMINI_CLI', 'VILLAGE_JIRA_TOKEN']) {
  delete providerEnv[key];
}
providerEnv.PATH = [process.env.PATH, fileURLToPath(new URL('../.local/providers/node_modules/.bin', import.meta.url)), join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(delimiter);
providerEnv.NO_COLOR = '1';
providerEnv.GIT_TERMINAL_PROMPT = '0';

export async function findCli(agent: Agent | 'agy'): Promise<string | undefined> {
  for (const directory of providerEnv.PATH!.split(delimiter).filter(Boolean)) {
    const path = join(directory, agent);
    try { await access(path, constants.X_OK); return path; } catch { /* continue on PATH */ }
  }
}

export async function providerStatus(agent: Agent) {
  let antigravityStatus: { installed: true; auth: 'sign-in-required' | 'unknown'; backend: 'antigravity' } | undefined;
  if (agent === 'gemini') {
    const agy = await findCli('agy');
    if (agy) {
      const backend = 'antigravity' as const;
      try {
        await execute(agy, ['login', '--status'], { env: signedInEnv(), timeout: 7000 });
        return { installed: true, auth: 'signed-in' as const, backend };
      } catch (error) {
        antigravityStatus = { installed: true, auth: (error as { code?: number }).code === 1 ? 'sign-in-required' : 'unknown', backend };
      }
    }
  }
  const path = await findCli(agent);
  if (!path) return antigravityStatus ?? { installed: false, auth: 'unknown' as const };
  if (agent === 'gemini') {
    const path = join(providerEnv.GEMINI_CLI_HOME || homedir(), '.gemini', 'settings.json');
    try {
      const settings = JSON.parse(await readFile(path, 'utf8')) as { security?: { auth?: { selectedType?: string } }; selectedAuthType?: string };
      const selected = settings.security?.auth?.selectedType ?? settings.selectedAuthType;
      if (selected === 'oauth-personal') return { installed: true, auth: 'unknown' as const };
      return antigravityStatus ?? { installed: true, auth: 'sign-in-required' as const };
    } catch (error) {
      return antigravityStatus ?? { installed: true, auth: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'sign-in-required' as const : 'unknown' as const };
    }
  }
  try {
    const { stdout, stderr } = await execute(path, agent === 'claude' ? ['auth', 'status', '--json'] : ['login', 'status'], { env: providerEnv, timeout: 7000 });
    if (agent === 'claude') return claudeStatus(stdout);
    return { installed: true, auth: /chatgpt/i.test(stdout + stderr) ? 'signed-in' as const : 'unknown' as const };
  } catch (error) {
    const output = error as { stdout?: string; stderr?: string };
    if (agent === 'claude' && output.stdout?.trim().startsWith('{')) return claudeStatus(output.stdout);
    const unsigned = /not logged|not authenticated|sign in to/i.test((output.stdout ?? '') + (output.stderr ?? ''));
    return { installed: true, auth: unsigned ? 'sign-in-required' as const : 'unknown' as const };
  }
}

function claudeStatus(output: string) {
  try {
    const status = JSON.parse(output) as { loggedIn?: boolean; authMethod?: string };
    if (status.loggedIn === false) return { installed: true, auth: 'sign-in-required' as const };
    if (status.loggedIn && /claude\.ai|subscription|oauth/i.test(status.authMethod ?? '')) {
      return { installed: true, auth: 'signed-in' as const };
    }
  } catch { /* Indeterminate. */ }
  return { installed: true, auth: 'unknown' as const };
}

export async function antigravityModels(): Promise<ModelChoice[]> {
  const executable = await findCli('agy');
  if (!executable) return [];
  try {
    const { stdout } = await execute(executable, ['models'], { env: signedInEnv(), timeout: 10_000, maxBuffer: 128_000 });
    return stdout.split('\n').flatMap(line => {
      const model = /^([^\s-]\S*)\t+(.+)$/.exec(line.trim());
      return model ? [{ id: model[1], label: model[2].trim() }] : [];
    });
  } catch { return []; }
}

export function signedInEnv() {
  const env = { ...providerEnv };
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) delete env[key];
  return env;
}

export function nativeClaudeResume(sessionId: string, model?: string) {
  const args = ['--print', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--permission-mode', 'default', '--resume', sessionId];
  if (model) args.push('--model', model);
  return { args, env: signedInEnv() };
}

export function invocation(run: Run, prompt: string, referencePaths: string[] = []) {
  const env = signedInEnv();
  if (run.base === null || run.chatCwd) env.GIT_CEILING_DIRECTORIES = dirname(run.chatCwd ?? run.worktree);
  const missing = run.mcps.find(server => server.tokenEnv && !env[server.tokenEnv]);
  if (missing) throw new Error('Set ' + missing.tokenEnv + ' in the runner environment before using ' + missing.name + '.');
  if (run.agent === 'claude') {
    const mcpServers = Object.fromEntries(run.mcps.map(server => [server.name, {
      type: 'http', url: server.url,
      ...(server.tokenEnv ? { headers: { Authorization: 'Bearer ${' + server.tokenEnv + '}' } } : {}),
    }]));
    const args = ['--print', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
      '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers })];
    if (run.model) args.push('--model', run.model);
    args.push(...(run.sessionId ? ['--resume', run.sessionId] : ['--session-id', run.id]), '--', prompt);
    return { args, env };
  }

  if (run.agent === 'codex') {
    const args = ['exec', '--json', '--ignore-user-config', '-c', 'approval_policy="never"'];
    if (run.workspaceMode === 'local' && run.allowGitWrites) {
      args.push('--strict-config',
        '-c', 'default_permissions="dashboard-local-git"',
        '-c', 'permissions.dashboard-local-git.extends=":workspace"',
        '-c', 'permissions.dashboard-local-git.filesystem={":workspace_roots"={".git"="write"}}');
    } else {
      args.push('-c', 'sandbox_mode="workspace-write"');
    }
    for (const server of run.mcps) {
      args.push('-c', `mcp_servers.${server.name}.url=${JSON.stringify(server.url)}`);
      if (server.tokenEnv) args.push('-c', `mcp_servers.${server.name}.bearer_token_env_var=${JSON.stringify(server.tokenEnv)}`);
    }
    if (run.sessionId) args.push('resume', run.sessionId);
    if (run.model) args.push('--model', run.model);
    if (run.base === null || run.chatCwd) args.push('--skip-git-repo-check');
    for (const path of referencePaths) args.push('--image', path);
    args.push('--', prompt);
    return { args, env };
  }

  if (run.geminiBackend === 'antigravity') return { args: ['acp'], env };
  return { args: ['--acp', '--approval-mode', 'auto_edit',
    '--allowed-mcp-server-names', run.mcps.map(server => server.name).join(',') || 'agent-village-no-servers'], env };
}

export type AgentEvent = { kind?: Exclude<Log['kind'], 'user'>; text?: string; sessionId?: string; title?: string; attention?: boolean; failed?: boolean; modelSelectionFailed?: boolean };
type Json = Record<string, unknown>;
const object = (value: unknown): Json => value && typeof value === 'object' ? value as Json : {};
const string = (value: unknown) => typeof value === 'string' ? value : undefined;

export function interpret(agent: Agent, line: string): AgentEvent[] {
  let value: Json;
  try { value = object(JSON.parse(line)); }
  catch { return [{ kind: 'system', text: line }]; }
  const type = value.type;
  if (type === 'thread.started' || (type === 'system' && value.subtype === 'init') || type === 'init') {
    return [{ sessionId: string(value.thread_id ?? value.session_id) }];
  }
  if (agent === 'claude' && (type === 'assistant' || type === 'user')) {
    const blocks = object(value.message).content;
    if (!Array.isArray(blocks)) return [];
    return blocks.flatMap((candidate): AgentEvent[] => {
      const block = object(candidate);
      if (type === 'assistant' && block.type === 'text') return [{ kind: 'agent', text: string(block.text) }];
      if (block.type === 'tool_use') return [{ kind: 'tool', text: string(block.name) ?? 'Tool call' }];
      if (block.type === 'tool_result' && block.is_error) {
        const content = Array.isArray(block.content)
          ? block.content.map(item => string(object(item).text)).filter(Boolean).join('\n')
          : string(block.content);
        return [{ kind: 'system', text: content || 'A tool returned an error.', attention: blocked(content) }];
      }
      return [];
    });
  }
  if (agent === 'claude' && type === 'result') {
    const denied = Array.isArray(value.permission_denials) && value.permission_denials.length > 0;
    return [
      ...(denied ? [{ kind: 'system' as const, text: 'Claude reported a tool permission denial.', attention: true }] : []),
      ...(value.is_error ? [{ kind: 'system' as const, text: string(value.result) ?? 'Claude stopped with an error.', failed: true }] : []),
    ];
  }
  if (agent === 'codex' && (type === 'item.started' || type === 'item.completed')) {
    const item = object(value.item);
    if (type === 'item.completed' && item.type === 'agent_message') return [{ kind: 'agent', text: string(item.text) }];
    if (type === 'item.started' && ['command_execution', 'mcp_tool_call', 'file_change'].includes(String(item.type))) {
      return [{ kind: 'tool', text: string(item.command) ?? [item.server, item.tool].filter(Boolean).join(' / ') }];
    }
    if (type === 'item.completed' && item.type === 'file_change') {
      const names = Array.isArray(item.changes) ? item.changes.map(change => string(object(change).path)).filter(Boolean) : [];
      return [{ kind: 'tool', text: names.join('\n') || 'Updated workspace files' }];
    }
    if (type === 'item.completed' && item.status === 'failed') {
      const message = string(object(item.error).message) ?? string(item.aggregated_output);
      return message ? [{ kind: 'system', text: message, attention: blocked(message) }] : [];
    }
  }
  if (type === 'error' || type === 'turn.failed') {
    const message = string(value.message) ?? string(object(value.error).message);
    return [{ kind: 'system', text: message ?? 'The provider reported an error.', failed: type === 'turn.failed' }];
  }
  return [];
}

export function blocked(message: string | undefined) {
  return /permission (denied|required)|approval (denied|required)|requires? (your )?(approval|permission)|awaiting approval|authentication required/i.test(message ?? '');
}
