import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readSync, closeSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';

/**
 * Files the web view can show: anything inside the repo a message points at
 * (agents cite paths; the user's attachments live in .board/attachments). Never
 * outside the repo, never inside .git.
 */

export const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};

const MAX_TEXT = 2 * 1024 * 1024;
const MAX_IMAGE = 20 * 1024 * 1024;
export const MAX_UPLOAD = 10 * 1024 * 1024;

export class FileError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Whether a path relative to the repo leaves it: `..` as its first part, not a
 * name that merely starts with dots like `..notes.md` (sonnet's project review #1).
 */
function outside(rel: string): boolean {
  return !rel || isAbsolute(rel) || rel.split(/[\\/]/)[0] === '..';
}

/** The real path of `path` (relative to the repo, or absolute inside it), or a FileError. */
export function resolveRepoFile(root: string, path: string): string {
  const p = path.trim().replace(/\\/g, '/');
  if (!p || p.includes('\0')) throw new FileError(400, 'Bad path.');
  const full = isAbsolute(p) || /^[A-Za-z]:\//.test(p) ? resolve(p) : resolve(root, p);
  // Outside the repo as written: refused before touching the disk, so the answer
  // can't tell whether such a file exists (nor reach out to a //host/share path).
  const written = relative(resolve(root), full);
  if (outside(written)) throw new FileError(403, `${path} is outside the repo.`);
  if (!existsSync(full)) throw new FileError(404, `No file ${path}.`);
  // The OS's own spelling of both paths: on Windows that fixes case, 8.3 short
  // names and trailing dots, so .GIT or GIT~1 can't pass for something else.
  const real = realpathSync.native(full);
  const base = realpathSync.native(root);
  const rel = relative(base, real);
  // Inside the repo (symlinks resolved), and not git's internals, in any case
  // (astra's files review #3: .GIT/config was served on Windows).
  if (outside(rel)) throw new FileError(403, `${path} is outside the repo.`);
  if (rel.split(/[\\/]/).some((part) => part.toLowerCase() === '.git')) throw new FileError(403, 'Git internals are not shown.');
  if (!statSync(real).isFile()) throw new FileError(400, `${path} is not a file.`);
  return real;
}

function looksBinary(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } finally {
    closeSync(fd);
  }
}

/** A repo file's bytes and content type: images as themselves, other files as text. */
export function readRepoFile(root: string, path: string): { body: Buffer; type: string } {
  const real = resolveRepoFile(root, path);
  const size = statSync(real).size;
  const image = IMAGE_TYPES[extname(real).toLowerCase()];
  if (image) {
    if (size > MAX_IMAGE) throw new FileError(413, 'Image too large to show.');
    return { body: readFileSync(real), type: image };
  }
  if (size > MAX_TEXT) throw new FileError(413, 'File too large to show here; open it in your editor.');
  if (looksBinary(real)) throw new FileError(415, 'Binary file; open it in your editor.');
  return { body: readFileSync(real), type: 'text/plain; charset=utf-8' };
}

/** Upload types and the bytes each file starts with. SVG isn't accepted: it can carry script. */
const UPLOADS: Record<string, { ext: string; magic: (b: Buffer) => boolean }> = {
  'image/png': { ext: '.png', magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { ext: '.jpg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/gif': { ext: '.gif', magic: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8' },
  'image/webp': { ext: '.webp', magic: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
};

/**
 * Saves an image the user attached, under .board/attachments/ (git-excluded with
 * the rest of .board), and returns its repo-relative path for the message.
 */
export function saveAttachment(boardDir: string, type: string, name: string, bytes: Buffer, now: Date = new Date()): string {
  const kind = UPLOADS[type.split(';')[0].trim().toLowerCase()];
  if (!kind) throw new FileError(415, 'Only PNG, JPEG, GIF and WebP images can be attached.');
  if (!bytes.length) throw new FileError(400, 'Empty file.');
  if (bytes.length > MAX_UPLOAD) throw new FileError(413, `Images can be up to ${MAX_UPLOAD / 1024 / 1024} MB.`);
  if (!kind.magic(bytes)) throw new FileError(415, `That file isn't a ${type.split('/')[1].toUpperCase()} image.`);
  const stem =
    basename(name, extname(name))
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 48) || 'image';
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const file = `${stamp}-${randomBytes(2).toString('hex')}-${stem}${kind.ext}`;
  const dir = join(boardDir, 'attachments');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), bytes, { flag: 'wx' });
  return `.board/attachments/${file}`;
}
