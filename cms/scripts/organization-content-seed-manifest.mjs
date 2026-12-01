import { createHash } from 'node:crypto';
import {
  lstatSync, readFileSync, readdirSync, realpathSync,
} from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

const HASH = /^[a-f0-9]{64}$/;
const OPERATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]+$/;
const MAX_PDF_BYTES = 10 * 1024 * 1024;

function fail(message) { throw new Error(`organization seed manifest: ${message}`); }
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function isWithin(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}
function regularSingleLink(path, label) {
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || realpathSync(path) !== path || (info.mode & 0o077) !== 0) {
    fail(`${label} must be a private regular single-link file without symlink components`);
  }
  return info;
}

/** Read the only authorized organization seed format: operation-bound JSON plus hash-named PDFs. */
export function readOrganizationSeedManifest({ directory: rawDirectory, expectedSeedSha256, operationId }) {
  if (!HASH.test(expectedSeedSha256 ?? '')) fail('expected seed JSON needs an independently admitted SHA-256');
  if (!OPERATION_ID.test(operationId ?? '')) fail('operationId must be a stable non-empty identifier');
  if (typeof rawDirectory !== 'string' || !isAbsolute(rawDirectory) || rawDirectory !== rawDirectory.trim()) {
    fail('directory must be an absolute path without surrounding whitespace');
  }
  const directory = rawDirectory;
  const directoryInfo = lstatSync(directory);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() || realpathSync(directory) !== directory
      || (directoryInfo.mode & 0o077) !== 0
      || (typeof process.getuid === 'function' && directoryInfo.uid !== process.getuid())) {
    fail('directory must be a real owner-only (0700) directory owned by the runner user');
  }
  const manifestPath = join(directory, 'seed.json');
  regularSingleLink(manifestPath, 'seed.json');
  const manifestBytes = readFileSync(manifestPath);
  if (sha256(manifestBytes) !== expectedSeedSha256) fail('seed JSON differs from the independently admitted SHA-256');
  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString('utf8')); }
  catch (error) { fail(`seed.json is not valid JSON: ${error.message}`); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.schemaVersion !== 1) {
    fail('seed.json must be a schemaVersion 1 object');
  }
  if (manifest.operationId !== operationId) fail('operationId differs from the migration operation');
  if (!manifest.evidence || typeof manifest.evidence !== 'object' || Array.isArray(manifest.evidence)) fail('reviewed stage evidence is required');
  const evidence = Object.entries(manifest.evidence);
  if (!evidence.length || evidence.some(([key, value]) => !/^[A-Za-z][A-Za-z0-9]*Sha256$/.test(key) || !HASH.test(value ?? ''))) {
    fail('evidence must contain named SHA-256 bindings only');
  }
  if (!Array.isArray(manifest.documents) || manifest.documents.length === 0) fail('documents must be a non-empty array');
  const pdfDirectory = join(directory, 'pdfs');
  const pdfInfo = lstatSync(pdfDirectory);
  if (!pdfInfo.isDirectory() || pdfInfo.isSymbolicLink() || realpathSync(pdfDirectory) !== pdfDirectory
      || (pdfInfo.mode & 0o077) !== 0) fail('pdfs must be a real owner-only (0700) directory');
  const expectedFiles = new Set(['seed.json', 'pdfs']);
  const documentDigests = [];
  const seed = { ...manifest };
  delete seed.schemaVersion;
  delete seed.operationId;
  delete seed.evidence;
  seed.documents = manifest.documents.map((document, index) => {
    if (!document || typeof document !== 'object' || Array.isArray(document) || Object.hasOwn(document, 'bytes')) {
      fail(`document ${index + 1} must be JSON metadata without embedded bytes`);
    }
    const expectedFile = `pdfs/${document.sha256}.pdf`;
    if (!HASH.test(document.sha256 ?? '') || document.file !== expectedFile) fail(`document ${document.key ?? index + 1} file must be its exact hash-named PDF`);
    const filePath = join(directory, expectedFile);
    if (!isWithin(directory, filePath)) fail(`document ${document.key ?? index + 1} path escapes the admitted directory`);
    const info = regularSingleLink(filePath, `document ${document.key ?? index + 1} PDF`);
    if (info.size < 5 || info.size > MAX_PDF_BYTES) fail(`document ${document.key ?? index + 1} PDF exceeds the admitted size bounds`);
    const bytes = readFileSync(filePath);
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) fail(`document ${document.key ?? index + 1} has no PDF signature`);
    if (sha256(bytes) !== document.sha256) fail(`document ${document.key ?? index + 1} PDF SHA-256 mismatch`);
    expectedFiles.add(expectedFile);
    documentDigests.push({ file: expectedFile, sha256: document.sha256 });
    return { ...document, bytes };
  });
  const actualRootEntries = readdirSync(directory).sort();
  if (JSON.stringify(actualRootEntries) !== JSON.stringify([...expectedFiles].filter(file => !file.startsWith('pdfs/')).sort())) {
    fail('directory must contain only seed.json and pdfs');
  }
  const actualPdfEntries = readdirSync(pdfDirectory).sort().map(file => `pdfs/${file}`);
  const expectedPdfEntries = [...expectedFiles].filter(file => file.startsWith('pdfs/')).sort();
  if (JSON.stringify(actualPdfEntries) !== JSON.stringify(expectedPdfEntries)) fail('pdfs directory contains unbound or missing files');
  return { directory, manifestPath, operationId: manifest.operationId, seedSha256: expectedSeedSha256, seed, evidence: manifest.evidence, documentDigests };
}
