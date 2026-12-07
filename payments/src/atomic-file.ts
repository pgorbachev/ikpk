import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

/** File data is synced before atomic replacement; the parent directory is synced afterward. */
export function writePrivateAtomic(
  path: string,
  contents: string,
  syncDirectory: (fd: number) => void = fsyncSync,
): void {
  let destination = path;
  let linkInfo: ReturnType<typeof lstatSync> | undefined;
  try {
    linkInfo = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (linkInfo?.isSymbolicLink()) destination = realpathSync(path);
  const directory = dirname(destination);
  const temporary = join(directory, `.${basename(destination)}.${randomBytes(12).toString('hex')}.tmp`);
  let fd: number | undefined;
  let directoryFd: number | undefined;
  let ownsTemporary = false;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    ownsTemporary = true;
    writeFileSync(fd, contents, 'utf8');
    fsyncSync(fd);
    const fileFd = fd;
    fd = undefined;
    closeSync(fileFd);
    renameSync(temporary, destination);
    ownsTemporary = false;
    directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    syncDirectory(directoryFd);
    const syncedDirectoryFd = directoryFd;
    directoryFd = undefined;
    closeSync(syncedDirectoryFd);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* preserve the original write error */ }
    }
    if (directoryFd !== undefined) {
      try { closeSync(directoryFd); } catch { /* preserve the original write error */ }
    }
    if (ownsTemporary) {
      try { unlinkSync(temporary); } catch { /* absent after rename */ }
    }
    throw error;
  }
}
