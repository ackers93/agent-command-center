import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { defaultRepositoryPath, type FolderSuggestion, type RepositoryChoice } from '../src/types.ts';

export function expandHome(path: string) {
  return path.replace(/^~(?=\/|$)/, homedir());
}

export async function completeProjectFolders(path: string) {
  const visible = path === '~' ? '~/' : path;
  const expanded = expandHome(visible);
  if (!isAbsolute(expanded) || path.includes('\0')) return [];
  const slash = visible.lastIndexOf('/');
  const prefix = visible.slice(0, slash + 1);
  const partial = visible.slice(slash + 1);
  const directory = resolve(expandHome(prefix));
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const matches = entries.filter(entry => (entry.isDirectory() || entry.isSymbolicLink())
    && (partial.startsWith('.') || !entry.name.startsWith('.'))
    && entry.name.toLowerCase().startsWith(partial.toLowerCase()));
  matches.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const folders: FolderSuggestion[] = [];
  for (const entry of matches) {
    if (entry.isSymbolicLink() && !(await stat(join(directory, entry.name)).catch(() => undefined))?.isDirectory()) continue;
    folders.push({ name: entry.name, path: prefix + entry.name + '/' });
    if (folders.length === 12) break;
  }
  return folders;
}

export async function defaultPickerDirectory() {
  let directory = expandHome(defaultRepositoryPath);
  while (!(await stat(directory).catch(() => undefined))?.isDirectory()) {
    const parent = dirname(directory);
    if (parent === directory) return homedir();
    directory = parent;
  }
  return directory;
}

export async function discoverRepositories(directory = expandHome(defaultRepositoryPath)): Promise<RepositoryChoice[]> {
  const root = resolve(directory);
  const pending = [root];
  const repositories: RepositoryChoice[] = [];
  while (pending.length) {
    const batch = pending.splice(0, 16);
    await Promise.all(batch.map(async path => {
      const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
      if (entries.some(entry => entry.name === '.git' && (entry.isDirectory() || entry.isFile()))) {
        repositories.push({ path, label: relative(root, path) || path });
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
          pending.push(join(path, entry.name));
        }
      }
    }));
  }
  return repositories.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
}
