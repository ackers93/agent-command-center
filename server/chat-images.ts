import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';

export const maxUploadBytes = 10 * 1024 * 1024;
const maxResultBytes = 24 * 1024 * 1024;
const extensions = ['png', 'jpeg', 'webp'] as const;
type Format = typeof extensions[number];
const imageIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const codexImages = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'generated_images');

function format(bytes: Buffer): Format | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpeg';
  if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && /^WEBPVP8[ LX]$/.test(bytes.toString('ascii', 8, 16))) return 'webp';
}

export async function generatedFiles(threadId: string | null) {
  if (!threadId || !imageIdPattern.test(threadId)) return [];
  const directory = join(codexImages, threadId);
  const files = await readdir(directory, { withFileTypes: true }).catch(() => []);
  return files.filter(file => file.isFile()).map(file => join(directory, file.name));
}

export function chatImageStore(directory: string) {
  async function put(bytes: Buffer, id: string = randomUUID()) {
    const type = format(bytes);
    if (!type) return;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try { await writeFile(join(directory, id + '.' + type), bytes, { mode: 0o600, flag: 'wx' }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    return id;
  }

  async function find(id: string) {
    if (!imageIdPattern.test(id)) return;
    for (const type of extensions) {
      const path = join(directory, id + '.' + type);
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
      if (!file) continue;
      try {
        const info = await file.stat();
        if (info.isFile() && info.size <= maxResultBytes) return { path, type, size: info.size };
      } finally { await file.close(); }
    }
  }

  async function referenceId(path: string) {
    const id = basename(path).split('.')[0];
    if (!isAbsolute(path) || !imageIdPattern.test(id) || relative(directory, path) !== basename(path)) return;
    if ((await find(id))?.path === path) return id;
  }

  async function generated(threadId: string, source?: string | null, encoded?: string) {
    if (!imageIdPattern.test(threadId)) return;
    let bytes: Buffer | undefined;
    if (source && isAbsolute(source)) {
      const allowedRoot = await realpath(codexImages).catch(() => undefined);
      const actual = await realpath(source).catch(() => undefined);
      if (allowedRoot && actual && relative(join(allowedRoot, threadId), actual) === basename(actual)) {
        const file = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
        if (file) {
          try {
            const info = await file.stat();
            if (info.isFile() && info.size <= maxResultBytes) bytes = await file.readFile();
          } finally { await file.close(); }
        }
      }
    }
    if ((!bytes || !format(bytes)) && encoded && encoded.length <= Math.ceil(maxResultBytes / 3) * 4) {
      bytes = Buffer.from(encoded, 'base64');
    }
    if (!bytes || bytes.length > maxResultBytes) return;
    const hash = createHash('sha256').update(threadId).update(bytes).digest('hex').slice(0, 32);
    const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20)}`;
    return put(bytes, id);
  }

  return { put, find, referenceId, generated };
}
