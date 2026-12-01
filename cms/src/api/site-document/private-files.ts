import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';

const PDF_SIGNATURE = Buffer.from('%PDF-');

type PrivatePdfInput = {
  directory: string;
  source: AsyncIterable<Uint8Array>;
  maxBytes: number;
};

type PrivatePdfResult = {
  storageKey: string;
  sha256: string;
  fileSize: number;
};

async function validatePrivateDirectory(directory: string): Promise<string> {
  if (typeof directory !== 'string' || !directory || !directory.startsWith(sep)) {
    throw new TypeError('Private PDF directory must be an absolute canonical directory path');
  }

  const path = resolve(directory);
  if (path !== directory) {
    throw new TypeError('Private PDF vault path must use its canonical absolute spelling');
  }
  if (path === sep || path === dirname(path) || basename(path) === '.' || basename(path) === '..') {
    throw new TypeError('Refusing a dangerous private PDF directory path');
  }

  const info = await fs.lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new TypeError('Private PDF vault path must be a pre-provisioned directory, not a file or symlink');
  }

  const canonicalPath = await fs.realpath(path);
  if (canonicalPath !== path) {
    throw new TypeError('Private PDF vault path must be canonical and cannot traverse symlinks');
  }

  if ((info.mode & 0o077) !== 0) {
    throw new TypeError('Private PDF vault directory must not be accessible by group or other users');
  }

  return canonicalPath;
}

async function writeAll(file: Awaited<ReturnType<typeof fs.open>>, bytes: Buffer): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, null);
    if (bytesWritten === 0) throw new Error('Unable to write private PDF bytes');
    offset += bytesWritten;
  }
}

/** Store one PDF version in an already provisioned, private vault. */
export async function storePrivatePdf({ directory, source, maxBytes }: PrivatePdfInput): Promise<PrivatePdfResult> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < PDF_SIGNATURE.length) {
    throw new TypeError('Private PDF byte limit must be a positive safe integer');
  }
  if (!source || typeof source[Symbol.asyncIterator] !== 'function') {
    throw new TypeError('Private PDF source must be a readable byte stream');
  }

  const vault = await validatePrivateDirectory(directory);
  const storageKey = randomUUID();
  const temporaryPath = resolve(vault, `.pending-${storageKey}`);
  const destinationPath = resolve(vault, storageKey);
  if (!temporaryPath.startsWith(`${vault}${sep}`) || !destinationPath.startsWith(`${vault}${sep}`)) {
    throw new TypeError('Private PDF storage path escaped the vault');
  }

  let file: Awaited<ReturnType<typeof fs.open>> | undefined;
  let published = false;
  try {
    file = await fs.open(temporaryPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    const digest = createHash('sha256');
    let fileSize = 0;
    let signatureBytes = Buffer.alloc(0);

    for await (const chunk of source) {
      if (!(chunk instanceof Uint8Array)) throw new TypeError('Private PDF source must yield byte chunks');
      if (chunk.byteLength === 0) continue;
      if (fileSize + chunk.byteLength > maxBytes) {
        throw new RangeError(`Private PDF exceeds the ${maxBytes}-byte size limit`);
      }

      const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (signatureBytes.length < PDF_SIGNATURE.length) {
        const remaining = PDF_SIGNATURE.length - signatureBytes.length;
        signatureBytes = Buffer.concat([signatureBytes, bytes.subarray(0, remaining)]);
        if (signatureBytes.length === PDF_SIGNATURE.length && !signatureBytes.equals(PDF_SIGNATURE)) {
          throw new TypeError('Private file does not have a PDF signature');
        }
      }

      await writeAll(file, bytes);
      digest.update(bytes);
      fileSize += bytes.byteLength;
    }

    if (fileSize === 0) throw new TypeError('Private PDF file is empty');
    if (signatureBytes.length < PDF_SIGNATURE.length) throw new TypeError('Private PDF file is too short to contain a PDF signature');

    await file.sync();
    await file.close();
    file = undefined;

    // link() is an atomic, same-filesystem, no-clobber publication of the complete file.
    await fs.link(temporaryPath, destinationPath);
    published = true;
    await fs.unlink(temporaryPath);

    return { storageKey, sha256: digest.digest('hex'), fileSize };
  } catch (error) {
    if (file) await file.close().catch(() => undefined);
    await fs.unlink(temporaryPath).catch(() => undefined);
    if (published) await fs.unlink(destinationPath).catch(() => undefined);
    throw error;
  }
}
