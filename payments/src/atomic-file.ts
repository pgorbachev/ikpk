import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

/** Replace a state file only after its complete contents are durable and private. */
export function writePrivateAtomic(path: string, contents: string): void {
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${randomBytes(12).toString('hex')}.tmp`);
  let fd: number | undefined;
  let ownsTemporary = false;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    ownsTemporary = true;
    writeFileSync(fd, contents, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* preserve the original write error */ }
    }
    if (ownsTemporary) {
      try { unlinkSync(temporary); } catch { /* absent after rename */ }
    }
    throw error;
  }
}
