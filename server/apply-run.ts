import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { BranchApplyPreview, BranchCheckout, Run } from '../src/types.ts';
import { execute, providerEnv } from './providers.ts';

const options = { env: { ...providerEnv, GIT_OPTIONAL_LOCKS: '0' }, maxBuffer: 8_000_000, timeout: 25_000 };
const config = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
const patchOptions = ['--index', '--whitespace=nowarn', '--no-ignore-whitespace', '-p1'];

function git(path: string, args: string[]) {
  return execute('git', ['-C', path, ...config, ...args], options);
}

export class ApplyRunError extends Error {}

export async function branchCheckouts(repository: string): Promise<BranchCheckout[]> {
  const { stdout } = await git(repository, ['worktree', 'list', '--porcelain', '-z']);
  return stdout.split('\0\0').flatMap(entry => {
    const fields = entry.split('\0');
    const path = fields[0]?.slice('worktree '.length);
    const branch = fields.find(field => field.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length);
    if (!path || !branch || fields.some(field => field === 'prunable' || field.startsWith('prunable '))) return [];
    return [{ path, branch }];
  });
}

async function readTarget(target: BranchCheckout) {
  const [root, branch, head] = await Promise.all([
    git(target.path, ['rev-parse', '--show-toplevel']),
    git(target.path, ['symbolic-ref', '--quiet', 'HEAD']),
    git(target.path, ['rev-parse', '--verify', 'HEAD']),
  ]).catch(() => { throw new ApplyRunError('The selected branch checkout is unavailable. Choose a checkout and preview again.'); });
  if (root.stdout.slice(0, -1) !== target.path || branch.stdout.trimEnd() !== 'refs/heads/' + target.branch) {
    throw new ApplyRunError('The selected checkout changed branches. Choose a checkout and preview again.');
  }
  return head.stdout.trim();
}

async function collectPatch(run: Run, temporary: string) {
  const { stdout: root } = await git(run.worktree, ['rev-parse', '--show-toplevel']);
  if (root.slice(0, -1) !== await realpath(run.worktree)) throw new ApplyRunError('The run worktree is unavailable.');
  const [indexLocation, objectLocation] = await Promise.all([
    git(run.worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'index']),
    git(run.worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']),
  ]);
  const index = join(temporary, 'index');
  const objects = join(temporary, 'objects');
  await mkdir(objects);
  const scratch = ['-C', run.worktree, ...config, '-c', 'core.splitIndex=false'];
  const scratchOptions = {
    ...options, env: {
      ...options.env, GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [objectLocation.stdout.slice(0, -1), providerEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES]
        .filter(Boolean).join(delimiter),
    },
  };
  try { await copyFile(indexLocation.stdout.slice(0, -1), index); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await execute('git', [...scratch, 'read-tree', 'HEAD'], scratchOptions);
  }
  await execute('git', [...scratch, 'add', '-A', '--', '.'], scratchOptions);
  const diff = [...scratch, 'diff', '--cached', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv'];
  const [raw, patch] = await Promise.all([
    execute('git', [...diff, '--raw', '-z', run.base!, '--'], scratchOptions),
    execute('git', [...diff, '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', run.base!, '--'],
      { ...scratchOptions, encoding: 'buffer' }),
  ]);
  const files: string[] = [];
  const conflicts: string[] = [];
  const entries = raw.stdout.split('\0').slice(0, -1);
  for (let index = 0; index < entries.length; index += 2) {
    const file = entries[index + 1];
    files.push(file);
    if (/^:(?:160000 |\d+ 160000 )/.test(entries[index])) conflicts.push(`Submodule change requires manual review: ${file}`);
  }
  return { patch: patch.stdout, files, conflicts };
}

async function localOverlaps(target: BranchCheckout, files: string[]) {
  const [status, ignoreCase] = await Promise.all([
    git(target.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=none']),
    git(target.path, ['config', '--bool', 'core.ignorecase']).then(result => result.stdout.trim() === 'true', () => false),
  ]);
  const normalize = (path: string) => ignoreCase ? path.toLowerCase() : path;
  const paths = files.map(normalize);
  return status.stdout.split('\0').filter(Boolean).map(entry => entry.slice(3)).filter(path => {
    const local = normalize(path.replace(/\/$/, ''));
    return paths.some(file => file === local || file.startsWith(local + '/') || local.startsWith(file + '/'));
  });
}

export async function reviewRunPatch(run: Run, target: BranchCheckout, expectedToken?: string): Promise<BranchApplyPreview> {
  if (!run.base) throw new ApplyRunError('The source run has no starting commit.');
  const temporary = await mkdtemp(join(tmpdir(), 'village-apply-'));
  try {
    const head = await readTarget(target);
    const { patch, files, conflicts } = await collectPatch(run, temporary);
    const preview = patch.toString('utf8').split(/\n(?=diff --git )/).map(section => {
      const binary = section.indexOf('\nGIT binary patch\n');
      return binary === -1 ? section : section.slice(0, binary) + '\nBinary file changes';
    }).join('\n');
    if (preview.length > 600_000) throw new ApplyRunError('This patch is too large to preview in the dashboard.');
    const token = createHash('sha256').update(JSON.stringify([run.id, target.path, target.branch, head])).update(patch).digest('hex');
    if (expectedToken && expectedToken !== token) throw new ApplyRunError('The run or target branch changed since the preview. Preview the changes again.');
    const overlaps = await localOverlaps(target, files);
    const patchFile = join(temporary, 'run.patch');
    if (files.length && !conflicts.length) {
      await writeFile(patchFile, patch, { mode: 0o600 });
      await git(target.path, ['apply', '--check', ...patchOptions, patchFile]).catch(error => {
        const detail = (error as { stderr?: string }).stderr?.trim();
        conflicts.push(detail?.slice(0, 4000) || 'Git could not verify that the patch applies to this checkout.');
      });
    }
    const canApply = files.length > 0 && !overlaps.length && !conflicts.length;
    if (await readTarget(target) !== head) throw new ApplyRunError('The target branch moved during the check. Preview the changes again.');
    if (expectedToken) {
      if (!canApply) throw new ApplyRunError('The patch is blocked by conflicts or local edits. Preview again to see the details.');
      await git(target.path, ['apply', ...patchOptions, patchFile]).catch(error => {
        const detail = (error as { stderr?: string }).stderr?.trim();
        throw new ApplyRunError(detail?.slice(0, 4000) || 'Git could not apply this patch. Check the workspace and preview again.');
      });
    }
    return { target, head, patch: preview, files, overlaps, conflicts, token: canApply ? token : undefined };
  } catch (error) {
    if (error instanceof ApplyRunError) throw error;
    if ((error as { code?: string }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new ApplyRunError('This patch or checkout status is too large to review in the dashboard.');
    }
    throw new ApplyRunError('Git could not prepare the patch. Check both worktrees and resolve any Git errors before trying again.');
  } finally {
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
}
