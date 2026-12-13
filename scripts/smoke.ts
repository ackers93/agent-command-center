import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { smokeTest } from '../server/smoke.ts';
import { smokePlan } from '../server/smoke-plan.ts';
import { dashboardSmokePlan } from '../src/smoke-plan.ts';

async function main() {
  const args = process.argv.slice(2);
  const project = process.env.INIT_CWD ?? process.cwd();
  if (args[0] === '--command') {
    const [, directory, command, ...commandArgs] = args;
    if (!directory || !command) throw new Error('Usage: npm run smoke -- --command <checkout> <program> [args...]');
    const cwd = resolve(project, directory);
    console.log(`Running ${command} in ${cwd}`);
    const result = spawnSync(command, commandArgs, { cwd, stdio: 'inherit', timeout: 60_000, killSignal: 'SIGKILL' });
    if (result.error) throw result.error;
    if (result.signal) throw new Error(`Command ended with signal ${result.signal}.`);
    console.log(result.status === 0 ? 'PASS: Command completed successfully.' : `FAIL: Command exited with status ${result.status}.`);
    process.exitCode = result.status ?? 1;
    return;
  }

  if (args.length > 1) throw new Error('Usage: npm run smoke -- [browser-plan.json]');
  const plan = smokePlan.parse(args[0]
    ? JSON.parse(await readFile(resolve(project, args[0]), 'utf8'))
    : { url: `http://127.0.0.1:${process.env.VILLAGE_PORT ?? 4317}/`, ...dashboardSmokePlan });
  console.log(`Testing ${plan.url}`);
  if (!args.length) {
    try {
      const response = await fetch(new URL('/api/smoke', plan.url), { signal: AbortSignal.timeout(2000) });
      if (!response.ok) throw new Error();
      const { checkout } = await response.json();
      if (typeof checkout !== 'string') throw new Error();
      console.log(`Served checkout: ${checkout}`);
    } catch {
      console.log('Dashboard runner checkout unavailable.');
    }
  }
  const result = await smokeTest(plan);
  for (const [index, step] of result.steps.entries()) {
    console.log(`${index + 1}. ${step.passed ? 'PASS' : 'FAIL'} ${step.action} ${step.selector}`);
  }
  console.log(`${result.passed ? 'PASS' : 'FAIL'}: ${result.detail}`);
  if (result.screenshot) {
    const directory = resolve('.local/smoke');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const capture = join(await mkdtemp(join(directory, 'capture-')), 'page.jpg');
    await writeFile(capture, Buffer.from(result.screenshot, 'base64'), { mode: 0o600 });
    console.log(`Screenshot: ${capture}`);
  }
  process.exitCode = result.passed ? 0 : 1;
}

main().catch(error => {
  console.error(`FAIL: ${error.message}`);
  process.exitCode = 1;
});
