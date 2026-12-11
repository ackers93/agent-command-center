type PatchRow = { kind: 'added' | 'removed' | 'context' | 'hunk' | 'meta'; text: string; old?: number; next?: number };
type PatchFile = { path: string; from?: string; added: number; removed: number; rows: PatchRow[] };

function headerPath(text: string) {
  const name = text.split('\t', 1)[0];
  // Git quotes paths containing unusual bytes. Keep its display form if it cannot be decoded as JSON.
  if (name.startsWith('"')) {
    try { return JSON.parse(name) as string; } catch { return name; }
  }
  return name;
}

export function parsePatch(patch: string): PatchFile[] {
  const files: PatchFile[] = [];
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const hasGitHeaders = lines.some(line => line.startsWith('diff --git '));
  let file: PatchFile | undefined;
  let old: number | undefined;
  let next: number | undefined;
  let hasHunk = false;

  function start(path: string) {
    const entry: PatchFile = { path, added: 0, removed: 0, rows: [] };
    files.push(entry);
    return entry;
  }

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.startsWith('diff --git ')) {
      const tail = line.match(/ (b\/.*|"b\/.*")$/)?.[1];
      file = start(tail ? headerPath(tail).replace(/^b\//, '') : line.slice('diff --git '.length));
      hasHunk = false;
      old = next = undefined;
      continue;
    }
    if (line.startsWith('--- ') && lines[index + 1]?.startsWith('+++ ') && (!hasGitHeaders || !hasHunk)) {
      const from = headerPath(line.slice(4));
      const to = headerPath(lines[++index].slice(4));
      const prefixed = hasGitHeaders && (from.startsWith('a/') || from === '/dev/null') &&
        (to.startsWith('b/') || to === '/dev/null');
      const path = to === '/dev/null' ? (prefixed ? from.slice(2) : from) : (prefixed ? to.slice(2) : to);
      const prior = prefixed ? from.replace(/^a\//, '') : from;
      if (!hasGitHeaders || !file) file = start(path);
      else file.path = path;
      if (prior !== '/dev/null' && to !== '/dev/null' && prior !== path) file.from = prior;
      hasHunk = false;
      old = next = undefined;
      continue;
    }
    file ??= start('Changes');
    if (line.startsWith('@@')) {
      const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      old = range ? Number(range[1]) : undefined;
      next = range ? Number(range[2]) : undefined;
      hasHunk = true;
      file.rows.push({ kind: 'hunk', text: line });
    } else if (hasHunk && line.startsWith('+')) {
      file.added++;
      file.rows.push({ kind: 'added', text: line.slice(1), next });
      if (next !== undefined) next++;
    } else if (hasHunk && line.startsWith('-')) {
      file.removed++;
      file.rows.push({ kind: 'removed', text: line.slice(1), old });
      if (old !== undefined) old++;
    } else if (hasHunk && line.startsWith(' ')) {
      file.rows.push({ kind: 'context', text: line.slice(1), old, next });
      if (old !== undefined) old++;
      if (next !== undefined) next++;
    } else if (line.startsWith('rename from ')) {
      file.from = headerPath(line.slice('rename from '.length));
    } else if (line.startsWith('rename to ')) {
      file.path = headerPath(line.slice('rename to '.length));
    } else if (line && !line.startsWith('index ')) {
      file.rows.push({ kind: 'meta', text: line });
    }
  }
  return files;
}
