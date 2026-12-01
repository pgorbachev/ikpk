import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';

const PDF_SIGNATURE = Buffer.from('%PDF-');

export class PrivatePdfInputError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'PrivatePdfInputError';
  }
}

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

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.open(directory, fsConstants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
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
        throw new PrivatePdfInputError(`Private PDF exceeds the ${maxBytes}-byte size limit`);
      }

      // Detach from caller-owned memory so the hash and persisted bytes describe the
      // same immutable snapshot even if a producer reuses its backing buffer.
      const bytes = Buffer.from(chunk);
      if (signatureBytes.length < PDF_SIGNATURE.length) {
        const remaining = PDF_SIGNATURE.length - signatureBytes.length;
        signatureBytes = Buffer.concat([signatureBytes, bytes.subarray(0, remaining)]);
        if (signatureBytes.length === PDF_SIGNATURE.length && !signatureBytes.equals(PDF_SIGNATURE)) {
          throw new PrivatePdfInputError('Private file does not have a PDF signature');
        }
      }

      await writeAll(file, bytes);
      digest.update(bytes);
      fileSize += bytes.byteLength;
    }

    if (fileSize === 0) throw new PrivatePdfInputError('Private PDF file is empty');
    if (signatureBytes.length < PDF_SIGNATURE.length) throw new PrivatePdfInputError('Private PDF file is too short to contain a PDF signature');

    await file.sync();
    await file.close();
    file = undefined;

    // link() is an atomic, same-filesystem, no-clobber publication of the complete file.
    await fs.link(temporaryPath, destinationPath);
    published = true;
    await fs.unlink(temporaryPath);
    await syncDirectory(vault);

    return { storageKey, sha256: digest.digest('hex'), fileSize };
  } catch (error) {
    if (file) await file.close().catch(() => undefined);
    await fs.unlink(temporaryPath).catch(() => undefined);
    if (published) {
      await fs.unlink(destinationPath).catch(() => undefined);
      await syncDirectory(vault).catch(() => undefined);
    }
    throw error;
  }
}

/** Remove an uncommitted private PDF after its database metadata write fails. */
export async function removePrivatePdf(directory: string, storageKey: string): Promise<void> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(storageKey)) {
    throw new TypeError('Invalid private PDF storage key');
  }
  const vault = await validatePrivateDirectory(directory);
  const filePath = resolve(vault, storageKey);
  if (!filePath.startsWith(`${vault}${sep}`)) throw new TypeError('Private PDF storage path escaped the vault');
  await fs.unlink(filePath);
  await syncDirectory(vault);
}
