import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import test from 'node:test';

const modulePath = new URL('../src/api/site-document/private-files.ts', import.meta.url);
const moduleDiskPath = fileURLToPath(modulePath);
const moduleImport = () => import(pathToFileURL(moduleDiskPath));
const pdf = Buffer.from('%PDF-1.7\nprivate document bytes\n%%EOF\n');

async function fixture(t) {
  const root = await mkdtemp(join(process.cwd(), '.private-pdf-test-'));
  const directory = join(root, 'vault');
  await mkdir(directory, { mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, directory };
}

function upload(storePrivatePdf, directory, bytes, maxBytes = 1024) {
  return storePrivatePdf({
    directory,
    source: Readable.from(bytes),
    maxBytes,
  });
}

test('private PDF storage ingress exposes the approved helper contract', async (t) => {
  const { existsSync } = await import('node:fs');
  assert.ok(existsSync(moduleDiskPath), 'CMS must expose storePrivatePdf in the private file-storage seam');
  const privateFiles = await moduleImport();
  assert.equal(typeof privateFiles.storePrivatePdf, 'function', 'private-files.ts must export storePrivatePdf');
  const { storePrivatePdf } = privateFiles;

  await t.test('stores exact PDF bytes under a fresh opaque UUID and returns their digest and size', async (st) => {
    const { directory } = await fixture(st);
    const first = await upload(storePrivatePdf, directory, [pdf]);
    const second = await upload(storePrivatePdf, directory, [pdf]);

    assert.match(first.storageKey, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.match(second.storageKey, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.notEqual(first.storageKey, second.storageKey, 'identical intentional uploads create distinct versions');
    for (const result of [first, second]) {
      const filePath = resolve(directory, result.storageKey);
      assert.ok(filePath.startsWith(`${resolve(directory)}${sep}`), 'storage key stays inside the private vault');
      assert.deepEqual(await readFile(filePath), pdf);
      assert.equal(result.sha256, createHash('sha256').update(pdf).digest('hex'));
      assert.equal(result.fileSize, pdf.length);
    }
  });

  await t.test('hashes the same detached bytes that it stores when a source reuses its buffer', async (st) => {
    const { directory } = await fixture(st);
    const reusable = Buffer.alloc(pdf.length);
    async function* chunks() {
      reusable.set(pdf);
      yield reusable;
      reusable.fill(0x61);
    }
    const result = await storePrivatePdf({ directory, source: chunks(), maxBytes: 1024 });
    const stored = await readFile(resolve(directory, result.storageKey));
    assert.deepEqual(stored, pdf);
    assert.equal(result.sha256, createHash('sha256').update(stored).digest('hex'));
  });

  await t.test('rejects empty and non-PDF streams without leaving committed bytes', async (st) => {
    const { directory } = await fixture(st);
    await assert.rejects(upload(storePrivatePdf, directory, []), /empty|PDF|file/i);
    await assert.rejects(upload(storePrivatePdf, directory, [Buffer.from('not a PDF')]), /PDF|signature|type/i);
    assert.deepEqual(await readdir(directory), []);
  });

  await t.test('enforces the byte cap while consuming a stream and removes partial output', async (st) => {
    const { directory } = await fixture(st);
    async function* chunks() {
      yield Buffer.from('%PDF-1.7\n');
      yield Buffer.alloc(32, 0x61);
    }

    await assert.rejects(
      storePrivatePdf({ directory, source: Readable.from(chunks()), maxBytes: 16 }),
      /size|large|limit|bytes/i,
    );
    assert.deepEqual(await readdir(directory), []);
  });

  await t.test('rejects a vault path that is not a directory and leaves it untouched', async (st) => {
    const { root, directory } = await fixture(st);
    const relativeDirectory = directory.slice(process.cwd().length + 1);
    await assert.rejects(upload(storePrivatePdf, relativeDirectory, [pdf]), /absolute|directory|vault|path/i);

    const filePath = join(root, 'not-a-vault');
    const sentinel = Buffer.from('keep this file unchanged');
    await writeFile(filePath, sentinel);

    await assert.rejects(upload(storePrivatePdf, filePath, [pdf]), /directory|vault|path/i);
    assert.deepEqual(await readFile(filePath), sentinel);
    assert.equal((await stat(filePath)).isFile(), true);
  });

  await t.test('rejects non-canonical, symlinked, or broadly accessible vault directories', async (st) => {
    const { root, directory } = await fixture(st);
    const alias = join(root, 'vault-alias');
    await symlink(directory, alias);

    await assert.rejects(upload(storePrivatePdf, `${root}/missing/../vault`, [pdf]), /canonical/i);
    await assert.rejects(upload(storePrivatePdf, alias, [pdf]), /directory|symlink|canonical/i);

    await chmod(directory, 0o750);
    await assert.rejects(upload(storePrivatePdf, directory, [pdf]), /private|accessible/i);
    await chmod(directory, 0o700);

    assert.deepEqual(await readdir(directory), []);
  });

  await t.test('removes partial output when the source stream fails', async (st) => {
    const { directory } = await fixture(st);
    async function* chunks() {
      yield Buffer.from('%PDF-1.7\npartial');
      throw new Error('source stream failed');
    }

    await assert.rejects(
      storePrivatePdf({ directory, source: Readable.from(chunks()), maxBytes: 1024 }),
      /source stream failed/,
    );
    assert.deepEqual(await readdir(directory), []);
  });
});
