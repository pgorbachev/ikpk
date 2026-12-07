import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyStaging193Bundle } from '../../scripts/lib/staging193-capture-bundle.mjs';
import { loadCaptureSchemas, readPublishedSqlite } from '../../scripts/lib/server-capture-sqlite.mjs';
import { contentFingerprint, snapshotId } from '../scripts/lib/content-snapshot.ts';

const repoRoot = join(import.meta.dirname, '../..');
const schemaRoot = join(repoRoot, 'cms/src');
const temporaryRoots: string[] = [];
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

interface FixtureAttribute {
  type: string;
}

interface FixtureSchema {
  collectionName: string;
  attributes: Record<string, FixtureAttribute>;
}

interface CapturedSeminar {
  teachers: { name: string }[];
  course_group: { slug: string };
  seo: { seo_title: string };
  documents: { document: string; registry: { name: string; url: string }[] }[];
  training_registries: { name: string }[];
  nmo: { status: string };
  image: { url: string }[];
}

interface VerifiedCaptureBundle {
  proof: { method: string };
  manifest: { schemaDigest: string };
  readback: { schemaDigest: string; collections: Record<string, unknown[]> };
  media: { url: string }[];
}

function fixtureDatabase(
  path: string,
  includeUnshownDocument = true,
  schemas = loadCaptureSchemas(schemaRoot) as Record<string, FixtureSchema>,
): void {
  const db = new DatabaseSync(path);
  const snake = (value: string) => value.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
    .replace(/([a-z])([0-9])/g, '$1_$2');
  for (const [uid, schema] of Object.entries(schemas)) {
    const scalar = Object.entries(schema.attributes).filter(([, attribute]) =>
      !['relation', 'media', 'component'].includes(attribute.type));
    const columns = scalar.map(([name, attribute]) =>
      `"${snake(name)}" ${['integer', 'boolean', 'decimal'].includes(attribute.type) ? 'NUMERIC' : 'TEXT'}`);
    const system = uid.startsWith('api::')
      ? ', document_id TEXT, created_at TEXT, updated_at TEXT, published_at TEXT, created_by_id INTEGER, updated_by_id INTEGER, locale TEXT'
      : '';
    db.exec(`CREATE TABLE "${schema.collectionName}" (id INTEGER PRIMARY KEY${system}, ${columns.join(',')})`);
    if (Object.values(schema.attributes).some((attribute) => attribute.type === 'component')) {
      db.exec(`CREATE TABLE "${schema.collectionName}_cmps" (id INTEGER PRIMARY KEY, entity_id INTEGER, cmp_id INTEGER, component_type TEXT, field TEXT, "order" REAL)`);
    }
  }
  // Join table names and directions are independently enumerated from Strapi's schema.
  for (const [table, left, right, order] of [
    ['course_groups_institute_lnk', 'course_group', 'institute', 'course_group'],
    ['seminars_course_group_lnk', 'seminar', 'course_group', 'seminar'],
    ['seminars_teachers_lnk', 'seminar', 'teacher', 'teacher'],
    ['teachers_institute_lnk', 'teacher', 'institute', null],
    ['schedule_entries_seminar_lnk', 'schedule_entry', 'seminar', 'schedule_entry'],
    ['schedule_entries_teachers_lnk', 'schedule_entry', 'teacher', 'teacher'],
    ['articles_categories_lnk', 'article', 'course_group', 'course_group'],
    ['pages_privacy_previous_edition_lnk', 'page', 'site_document', null],
    ['site_documents_active_version_lnk', 'site_document', 'site_document_version', null],
    ['site_document_versions_document_lnk', 'site_document_version', 'site_document', 'site_document_version'],
    ['components_organization_sections_documents_lnk', 'section', 'site_document', 'site_document'],
  ]) {
    db.exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, ${left}_id INTEGER, ${right}_id INTEGER${order ? `, ${order}_ord REAL` : ''}${table === 'seminars_teachers_lnk' ? ', seminar_ord REAL' : ''})`);
  }
  db.exec(`CREATE TABLE files (id INTEGER PRIMARY KEY, document_id TEXT, url TEXT, alternative_text TEXT);
    CREATE TABLE files_related_mph (id INTEGER PRIMARY KEY, file_id INTEGER, related_id INTEGER, related_type TEXT, field TEXT, "order" REAL);
    INSERT INTO institutes (id, document_id, name, slug, published_at) VALUES (1,'inst','Institute','inst','2026-10-01');
    INSERT INTO course_groups (id, document_id, name, slug, legacy_id, published_at) VALUES (2,'group','Group','group','group','2026-10-01');
    INSERT INTO teachers (id, document_id, name, slug, trait, published_at) VALUES (3,'teacher','Teacher','teacher','teacher','2026-10-01'), (4,'teacher','Draft teacher','draft','teacher',NULL);
    INSERT INTO seminars (id, document_id, name, slug, description, published_at) VALUES (5,'seminar','Published','seminar','<a href="/uploads/form.pdf">PDF</a>','2026-10-01'), (6,'seminar','Draft','draft','draft bytes',NULL);
    INSERT INTO articles (id, document_id, title, slug, body, legacy_id, published_at) VALUES (7,'article','Article','article','Article body','article','2026-10-01');
    INSERT INTO course_groups_institute_lnk VALUES (1,2,1,1);
    INSERT INTO seminars_course_group_lnk VALUES (1,5,2,1);
    INSERT INTO seminars_teachers_lnk VALUES (1,5,3,1,1), (2,5,4,2,2);
    INSERT INTO components_shared_seos (id, seo_title, seo_description) VALUES (10,'Published SEO','Published seminar'), (11,'Draft SEO','Draft seminar'), (13,'Article SEO','Article description');
    INSERT INTO seminars_cmps VALUES (1,5,10,'shared.seo','seo',1), (2,6,11,'shared.seo','seo',1);
    INSERT INTO articles_cmps VALUES (1,7,13,'shared.seo','seo',1);
    INSERT INTO files VALUES (20,'photo','/uploads/photo.jpg','Photo alternative text');
    INSERT INTO files_related_mph VALUES
      (1,20,5,'api::seminar.seminar','image',1),
      (2,20,7,'api::article.article','image',1),
      (3,20,10,'shared.seo','og_image',1),
      (4,20,13,'shared.seo','og_image',1);
  `);
  if (schemas['api::page.page']?.attributes.center_phone) {
    db.exec(`INSERT INTO pages (id, document_id, slug, legacy_id, title, center_phone, manager_phone, student_document_form_url, published_at)
      VALUES (1, 'contacts', 'kontakty', 'kontakty', 'Контакты сайта', '+78125550101', '+79815550202', NULL, '2026-10-01'),
             (2, 'payment', 'oplata', 'oplata', 'Оплата', NULL, NULL, 'https://b24-cbqwqo.bitrix24site.ru/crm_form_test9/', '2026-10-01')`);
  }
  if (includeUnshownDocument) {
    db.exec(`INSERT INTO components_seminar_document_records (id, document, issuer) VALUES (12,'Certificate','Issuer');
      INSERT INTO seminars_cmps VALUES (3,5,12,'seminar.document-record','documents',1);`);
  }
  if (includeUnshownDocument && schemas['seminar.registry-fact']) {
    db.exec(`INSERT INTO components_seminar_registry_facts (id,name,subject,url) VALUES (14,'Registry','document','https://example.org/#registry'), (15,'IAHE','training','https://example.org/#training');
      INSERT INTO components_seminar_nmo_facts (id,status) VALUES (16,'possible');
      INSERT INTO components_seminar_document_records_cmps VALUES (1,12,14,'seminar.registry-fact','registry',1);
      INSERT INTO seminars_cmps VALUES (4,5,15,'seminar.registry-fact','training_registries',1), (5,5,16,'seminar.nmo-fact','nmo',1);`);
  }
  db.close();
}

function unsealedBundle(includeUnshownDocument: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'staging193-capture-'));
  temporaryRoots.push(root);
  const database = join(root, 'database.sqlite');
  fixtureDatabase(database, includeUnshownDocument);
  const mediaDir = join(root, 'media');
  mkdirSync(mediaDir);
  const photo = Buffer.from('photo bytes');
  const form = Buffer.from('%PDF bytes');
  writeFileSync(join(mediaDir, 'photo.jpg'), photo);
  writeFileSync(join(mediaDir, 'form.pdf'), form);
  const media = [
    { url: '/uploads/photo.jpg', file: 'media/photo.jpg', sha256: hash(photo), size: photo.length },
    { url: '/uploads/form.pdf', file: 'media/form.pdf', sha256: hash(form), size: form.length },
  ];
  const mediaPath = join(root, 'media-manifest.json');
  writeFileSync(mediaPath, `${JSON.stringify({ media })}\n`);
  return root;
}

function sealedBundle(includeUnshownDocument = true, mutate?: (database: DatabaseSync) => void): string {
  const root = unsealedBundle(includeUnshownDocument);
  const database = join(root, 'database.sqlite');
  const mediaDir = join(root, 'media');
  const mediaPath = join(root, 'media-manifest.json');
  if (mutate) {
    const db = new DatabaseSync(database);
    mutate(db);
    db.close();
  }
  const dbBytes = readFileSync(database);
  const mediaBytes = readFileSync(mediaPath);
  const manifest = {
    version: 1,
    host: '194.226.99.10',
    siteUrl: 'https://194.226.99.10',
    sourceId: 'demo193-cms',
    operationId: 'test-capture-1',
    sourceSha: 'a'.repeat(40),
    capturedAt: '2026-10-18T00:00:00.000Z',
    schemaDigest: readPublishedSqlite(database, schemaRoot).schemaDigest,
    databaseSha256: hash(dbBytes),
    mediaManifestSha256: hash(mediaBytes),
  };
  writeFileSync(join(root, 'manifest.json'), `${JSON.stringify(manifest)}\n`);
  chmodSync(database, 0o440);
  chmodSync(mediaPath, 0o440);
  chmodSync(join(mediaDir, 'photo.jpg'), 0o440);
  chmodSync(join(mediaDir, 'form.pdf'), 0o440);
  chmodSync(mediaDir, 0o550);
  chmodSync(join(root, 'manifest.json'), 0o440);
  chmodSync(root, 0o550);
  return root;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    chmodSync(root, 0o700);
    if (existsSync(join(root, 'media'))) chmodSync(join(root, 'media'), 0o700);
    if (existsSync(join(root, 'private-pdfs'))) chmodSync(join(root, 'private-pdfs'), 0o700);
    const archive = join(root, 'archive');
    if (existsSync(archive)) {
      chmodSync(archive, 0o700);
      for (const entry of readdirSync(archive, { recursive: true, withFileTypes: true })) {
        if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o700);
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function archivedCaptureSchema(sourceSha: string): string {
  const root = mkdtempSync(join(tmpdir(), 'ikpk-archived-capture-schema-'));
  temporaryRoots.push(root);
  const archive = join(root, 'archive');
  const run = spawnSync('python3', ['-c', [
    'import sys',
    'from pathlib import Path',
    'from scripts.rehearsal.staging193 import production_paired_schema_from_commit',
    'print(production_paired_schema_from_commit(sys.argv[1], Path(sys.argv[2])))',
  ].join('\n'), sourceSha, archive], { cwd: repoRoot, encoding: 'utf8' });
  expect(run.status, run.stderr || run.error?.message).toBe(0);
  expect(run.stdout.trim()).toMatch(/^[0-9a-f]{64}$/);
  return archive;
}

function archivedFixtureSchemas(archive: string): Record<string, FixtureSchema> {
  const schemas: Record<string, FixtureSchema> = {};
  const apis = join(archive, 'api');
  for (const name of readdirSync(apis)) {
    schemas[`api::${name}.${name}`] = JSON.parse(readFileSync(
      join(apis, name, 'content-types', name, 'schema.json'), 'utf8',
    ));
  }
  for (const uid of ['shared.seo', 'seminar.document-record']) {
    schemas[uid] = JSON.parse(readFileSync(
      join(archive, 'components', ...uid.split('.')) + '.json', 'utf8',
    ));
  }
  return schemas;
}

describe('production backup schema compatibility', () => {
  it('keeps the private organization-history witness in memory for empty managed sections without exposing it', () => {
    const root = mkdtempSync(join(tmpdir(), 'organization-projection-'));
    temporaryRoots.push(root);
    const database = join(root, 'database.sqlite');
    fixtureDatabase(database, false);
    const db = new DatabaseSync(database);
    db.exec(`INSERT INTO pages (id, document_id, slug, legacy_id, title, body, organization_anchor_history, published_at)
      VALUES
        (3, 'org-managed', 'svedeniya-ob-obrazovatelnoy-organizatsii', 'svedeniya-ob-obrazovatelnoy-organizatsii', 'Сведения', '<p>Вступление</p>', '["section-1"]', '2026-10-01'),
        (4, 'org-legacy', 'svedeniya-ob-obrazovatelnoy-organizatsii', 'svedeniya-ob-obrazovatelnoy-organizatsii', 'Сведения', '<p>Вступление</p>', NULL, '2026-10-01')`);
    db.close();

    const collections = readPublishedSqlite(database, schemaRoot).collections as Record<string, Record<string, unknown>[]>;
    const pages = collections.pages!;
    const managed = pages.find((page) => page.documentId === 'org-managed')!;
    const legacy = pages.find((page) => page.documentId === 'org-legacy')!;
    expect(managed.body).toBe('<p>Вступление</p>');
    expect(managed.organization_sections).toEqual([]);
    expect(managed.__captureOrganizationSectionsInitialized).toBe(true);
    expect(legacy.organization_sections).toEqual([]);
    expect(legacy.__captureOrganizationSectionsInitialized).toBe(false);
    for (const page of [managed, legacy]) expect(page).not.toHaveProperty('organization_anchor_history');
  });

  it('projects SEO media alternative text from the sealed SQLite component relation', () => {
    const root = mkdtempSync(join(tmpdir(), 'og-sqlite-capture-'));
    temporaryRoots.push(root);
    const database = join(root, 'database.sqlite');
    fixtureDatabase(database);

    const captured = readPublishedSqlite(database, schemaRoot) as unknown as { collections: Record<string, Record<string, unknown>[]> };
    const seminar = captured.collections.seminars[0] as { seo: { og_image: { url: string; alternativeText: string } } };
    const article = captured.collections.articles[0] as { seo: { og_image: { url: string; alternativeText: string } } };
    expect(seminar.seo.og_image).toEqual({
      id: 20,
      documentId: 'photo',
      url: '/uploads/photo.jpg',
      alternativeText: 'Photo alternative text',
    });
    expect(article.seo.og_image).toEqual(seminar.seo.og_image);
  });

  it('projects published rows and legacy documents from the exact 9fad CMS schema', () => {
    const archive = archivedCaptureSchema('9fad640520a90518a89d2751701acd2faa10ab21');
    expect(existsSync(join(archive, 'components/seminar/registry-fact.json'))).toBe(false);
    expect(existsSync(join(archive, 'components/seminar/nmo-fact.json'))).toBe(false);
    const database = join(archive, '..', 'database.sqlite');
    fixtureDatabase(database, true, archivedFixtureSchemas(archive));

    const captured = readPublishedSqlite(database, archive);
    expect(captured.schemaDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(captured.collections).toMatchObject({
      seminars: [{
        documentId: 'seminar',
        name: 'Published',
        teachers: [{ documentId: 'teacher', name: 'Teacher' }],
        seo: { seo_title: 'Published SEO' },
        documents: [{ document: 'Certificate', issuer: 'Issuer' }],
        image: [{ url: '/uploads/photo.jpg' }],
      }],
    });
  });

  it('exports the referenced seminar component schemas at the exact b974 CMS revision', () => {
    const archive = archivedCaptureSchema('b974b71df79c6bdb1c2a7c692c27723e0b73e854');
    const schemas = loadCaptureSchemas(archive);
    expect(schemas).toMatchObject({
      'seminar.registry-fact': { collectionName: 'components_seminar_registry_facts' },
      'seminar.nmo-fact': { collectionName: 'components_seminar_nmo_facts' },
    });
  });

  it('rejects current schemas with a missing referenced component schema', () => {
    const root = mkdtempSync(join(tmpdir(), 'ikpk-missing-capture-component-'));
    temporaryRoots.push(root);
    const archive = join(root, 'schema');
    cpSync(schemaRoot, archive, { recursive: true });
    unlinkSync(join(archive, 'components/seminar/registry-fact.json'));

    const database = join(root, 'database.sqlite');
    fixtureDatabase(database);
    expect(() => readPublishedSqlite(database, archive)).toThrow(/registry-fact/);
  });
});

describe('staging193 sealed SQLite capture', () => {
  it('resolves a draft-linked event teacher to its published version and keeps an unpublished-only teacher empty', () => {
    const root = mkdtempSync(join(tmpdir(), 'event-teacher-capture-'));
    temporaryRoots.push(root);
    const database = join(root, 'database.sqlite');
    fixtureDatabase(database);
    const db = new DatabaseSync(database);
    db.exec(`INSERT INTO teachers (id, document_id, name, slug, trait, published_at)
        VALUES (5,'draft-only','Draft only','draft-only','teacher',NULL);
      INSERT INTO schedule_entries (id, document_id, name, city, start_at, end_at, entry_status, published_at)
        VALUES (40,'event-linked-draft','Event with published teacher','City','2099-03-17T00:00:00.000Z','2099-03-21T00:00:00.000Z','active','2026-10-01'),
               (41,'event-draft-only','Event with unpublished-only teacher','City','2099-03-17T00:00:00.000Z','2099-03-21T00:00:00.000Z','active','2026-10-01');
      INSERT INTO schedule_entries_teachers_lnk (id, schedule_entry_id, teacher_id, teacher_ord)
        VALUES (1,40,4,1), (2,41,5,1);`);
    db.close();

    const captured = readPublishedSqlite(database, schemaRoot) as unknown as {
      collections: Record<string, unknown[]>;
    };
    const events = captured.collections['schedule-entries'] as
      { documentId: string; teachers: { documentId: string; name: string }[] }[];
    expect(events.map((event) => [event.documentId, event.teachers.map((teacher) => [teacher.documentId, teacher.name])]))
      .toEqual([
        ['event-linked-draft', [['teacher', 'Teacher']]],
        ['event-draft-only', []],
      ]);
  });

  it('resolves seminar draft teacher relations to published versions and excludes draft-only teachers', () => {
    const root = mkdtempSync(join(tmpdir(), 'seminar-teacher-capture-'));
    temporaryRoots.push(root);
    const database = join(root, 'database.sqlite');
    fixtureDatabase(database);
    const db = new DatabaseSync(database);
    db.exec(`DELETE FROM seminars_teachers_lnk;
      INSERT INTO seminars_teachers_lnk (id, seminar_id, teacher_id, teacher_ord, seminar_ord)
        VALUES (3,5,4,1,1);
      INSERT INTO teachers (id, document_id, name, slug, trait, published_at)
        VALUES (5,'draft-only','Draft only','draft-only','teacher',NULL);
      INSERT INTO seminars (id, document_id, name, slug, description, published_at)
        VALUES (8,'seminar-draft-teacher','Draft-only teacher','seminar-draft-teacher','<p>Published seminar</p>','2026-10-01');
      INSERT INTO seminars_course_group_lnk VALUES (2,8,2,1);
      INSERT INTO seminars_teachers_lnk (id, seminar_id, teacher_id, teacher_ord, seminar_ord)
        VALUES (4,8,5,1,1);`);
    db.close();

    const captured = readPublishedSqlite(database, schemaRoot) as unknown as {
      collections: Record<string, unknown[]>;
    };
    const seminars = captured.collections.seminars as
      { documentId: string; teachers: { documentId: string; name: string }[] }[];
    expect(seminars.map((seminar) => [seminar.documentId, seminar.teachers.map((teacher) => [teacher.documentId, teacher.name])]))
      .toEqual([
        ['seminar', [['teacher', 'Teacher']]],
        ['seminar-draft-teacher', []],
      ]);
  });

  it('rejects a capture manifest from a different host or stale site URL', () => {
    for (const change of [{ host: '193.124.115.99' }, { siteUrl: 'https://193.124.115.99' }]) {
      const bundle = sealedBundle();
      const manifestPath = join(bundle, 'manifest.json');
      chmodSync(manifestPath, 0o640);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, ...change })}\n`);
      chmodSync(manifestPath, 0o440);
      expect(() => verifyStaging193Bundle(bundle, schemaRoot)).toThrow(/capture manifest identity is invalid/);
    }
  });

  it('audits a sealed candidate privately without emitting a publishable snapshot', () => {
    const bundle = sealedBundle(false);
    const output = mkdtempSync(join(tmpdir(), 'ikpk-history-audit-'));
    temporaryRoots.push(output);
    const report = join(output, 'history-review.json');
    const run = spawnSync(process.execPath, [
      '--experimental-strip-types', join(repoRoot, 'web/scripts/capture-content-snapshot.ts'), '--server-capture', bundle,
    ], { encoding: 'utf8', cwd: repoRoot, env: { ...process.env, CONTENT_SNAPSHOT_DIR: output, CONTENT_HISTORY_AUDIT_OUTPUT: report } });
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(output, 'snapshot.json'))).toBe(false);
    const audited = JSON.parse(readFileSync(report, 'utf8'));
    expect(audited).toMatchObject({ version: 1, candidates: [] });
    expect(audited.databaseDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('passes sealed staging capture orphan and duplicate records to bounded editor diagnostics', () => {
    const bundle = sealedBundle(false, (db) => {
      db.exec(`INSERT INTO schedule_entries (id, document_id, name, start_at, start_time, time_zone, city,
          is_online, price, is_free, entry_status, duration, published_at)
        VALUES (30, 'occ-orphan', 'Orphan occurrence', '2026-10-25T10:00:00.000Z', '13:00', 'Europe/Moscow',
          'Москва', 0, 100, 0, 'active', '2 часа', '2026-10-01');
        INSERT INTO schedule_entries_seminar_lnk (id, schedule_entry_id, seminar_id, schedule_entry_ord)
          VALUES (1, 30, 6, 1);
        INSERT INTO seminars (id, document_id, name, slug, description, published_at)
          VALUES (8, 'seminar-duplicate', 'Duplicate', 'seminar', '<p>text</p>', '2026-10-01');
        INSERT INTO seminars_course_group_lnk VALUES (2, 8, 2, 1);`);
    });
    const output = mkdtempSync(join(tmpdir(), 'staging193-diagnostics-'));
    temporaryRoots.push(output);
    const sidecar = join(output, 'diagnostics.json');
    const capture = spawnSync(process.execPath, [
      '--experimental-strip-types', join(repoRoot, 'web/scripts/capture-content-snapshot.ts'), '--server-capture', bundle,
    ], { encoding: 'utf8', cwd: repoRoot, env: { ...process.env, CONTENT_SNAPSHOT_DIR: output,
      IKPK_REFRESH_DIAGNOSTIC_FILE: sidecar } });
    expect(capture.status).not.toBe(0);
    expect(existsSync(sidecar), capture.stderr).toBe(true);
    const diagnostic = JSON.parse(readFileSync(sidecar, 'utf8'));
    expect(diagnostic, JSON.stringify(diagnostic)).toMatchObject({ version: 1, total: 3, truncated: false });
    expect(diagnostic.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'schedule', recordId: '30', documentId: 'occ-orphan', rule: 'broken-relation' }),
      expect.objectContaining({ type: 'seminars', recordId: 'seminar', documentId: 'seminar', rule: 'duplicate-identifier' }),
      expect.objectContaining({ type: 'seminars', recordId: 'seminar', documentId: 'seminar-duplicate', rule: 'duplicate-identifier' }),
    ]));
    expect(JSON.stringify(diagnostic)).not.toMatch(/<p>text|Orphan occurrence|999/);
  });

  it('preserves non-empty published relations, components, media, and excludes drafts', () => {
    const bundle = sealedBundle();
    const verified = verifyStaging193Bundle(bundle, schemaRoot) as unknown as VerifiedCaptureBundle;
    const collections = verified.readback.collections;
    const seminar = collections.seminars[0] as CapturedSeminar;
    expect(verified.proof.method).toBe('quiesced-sqlite-backup');
    expect(verified.readback.schemaDigest).toBe(verified.manifest.schemaDigest);
    expect(collections.seminars).toHaveLength(1);
    expect(seminar.teachers.map((teacher) => teacher.name)).toEqual(['Teacher']);
    expect(seminar.course_group.slug).toBe('group');
    expect(seminar.seo.seo_title).toBe('Published SEO');
    expect(seminar.documents[0].document).toBe('Certificate');
    expect(seminar.documents[0].registry[0]).toMatchObject({ name: 'Registry', url: 'https://example.org/#registry' });
    expect(seminar.training_registries[0].name).toBe('IAHE');
    expect(seminar.nmo.status).toBe('possible');
    expect(seminar.image[0].url).toBe('/uploads/photo.jpg');
    expect(verified.media.map((item) => item.url).sort()).toEqual(['/uploads/form.pdf', '/uploads/photo.jpg']);
  });

  it.each([1, 2] as const)('verifies a previous-day contract-v%s snapshot against the real sealed bundle', (contractVersion) => {
    const bundle = sealedBundle(false);
    const verified = verifyStaging193Bundle(bundle, schemaRoot);
    const snapshotRoot = mkdtempSync(join(tmpdir(), 'staging193-reused-snapshot-'));
    temporaryRoots.push(snapshotRoot);
    const capture = spawnSync(process.execPath, [
      '--experimental-strip-types', join(repoRoot, 'web/scripts/capture-content-snapshot.ts'),
      '--server-capture', bundle,
    ], { encoding: 'utf8', cwd: repoRoot, env: { ...process.env, CONTENT_SNAPSHOT_DIR: snapshotRoot } });
    expect(capture.status, capture.stderr).toBe(0);

    const snapshotPath = join(snapshotRoot, 'snapshot.json');
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
    snapshot.contractVersion = contractVersion;
    snapshot.referenceDate = '2026-10-17';
    snapshot.fingerprint = contentFingerprint(snapshot.content);
    snapshot.snapshotId = snapshotId({ fingerprint: snapshot.fingerprint, referenceDate: snapshot.referenceDate, contractVersion });
    writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2));
    const beforeSnapshot = readFileSync(snapshotPath);
    const beforeMedia = snapshot.content.media.map((item: { contentId: string }) => {
      const bytes = readFileSync(join(snapshotRoot, 'media', item.contentId));
      return { contentId: item.contentId, digest: hash(bytes), size: bytes.length };
    });
    const result = spawnSync(process.execPath, [
      '--experimental-strip-types', join(repoRoot, 'scripts/lib/verify-reused-staging193-snapshot.ts'),
      bundle, snapshotRoot, schemaRoot, verified.manifest.operationId, verified.manifest.sourceSha, snapshot.snapshotId,
    ], { encoding: 'utf8', cwd: repoRoot });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      snapshotId: snapshot.snapshotId, referenceDate: '2026-10-17',
      bundleDigest: verified.proof.bundleDigest,
    });
    expect(readFileSync(snapshotPath)).toEqual(beforeSnapshot);
    expect(snapshot.content.media.map((item: { contentId: string }) => {
      const bytes = readFileSync(join(snapshotRoot, 'media', item.contentId));
      return { contentId: item.contentId, digest: hash(bytes), size: bytes.length };
    })).toEqual(beforeMedia);
  });

  it('runs the packaged sealer against a real non-empty SQLite and media capture', () => {
    const root = mkdtempSync(join(tmpdir(), 'staging193-sealer-'));
    temporaryRoots.push(root);
    const database = join(root, 'database.sqlite');
    fixtureDatabase(database);
    const mediaDir = join(root, 'media');
    mkdirSync(mediaDir);
    const photo = Buffer.from('photo bytes');
    const form = Buffer.from('%PDF bytes');
    writeFileSync(join(mediaDir, 'photo.jpg'), photo);
    writeFileSync(join(mediaDir, 'form.pdf'), form);
    writeFileSync(join(root, 'media-manifest.json'), `${JSON.stringify({ media: [
      { url: '/uploads/photo.jpg', file: 'media/photo.jpg', sha256: hash(photo), size: photo.length },
      { url: '/uploads/form.pdf', file: 'media/form.pdf', sha256: hash(form), size: form.length },
    ] })}\n`);

    const result = spawnSync(process.execPath, [
      join(repoRoot, 'scripts/lib/seal-staging193-capture.mjs'), root, 'sealer-test', 'a'.repeat(40), schemaRoot,
    ], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const verified = verifyStaging193Bundle(root, schemaRoot) as unknown as VerifiedCaptureBundle;
    const collections = verified.readback.collections;
    const seminar = collections.seminars[0] as CapturedSeminar;
    expect(collections.seminars).toHaveLength(1);
    expect(seminar.teachers.map((teacher) => teacher.name)).toEqual(['Teacher']);
    expect(seminar.image[0].url).toBe('/uploads/photo.jpg');
    expect(verified.media.map((item) => item.url).sort()).toEqual(['/uploads/form.pdf', '/uploads/photo.jpg']);
  });

  it('refuses a database whose sealed bytes changed after manifest construction', () => {
    const bundle = sealedBundle();
    chmodSync(bundle, 0o750);
    chmodSync(join(bundle, 'database.sqlite'), 0o640);
    writeFileSync(join(bundle, 'database.sqlite'), 'tampered');
    chmodSync(join(bundle, 'database.sqlite'), 0o440);
    chmodSync(bundle, 0o550);
    expect(() => verifyStaging193Bundle(bundle, schemaRoot)).toThrow(/digest mismatch/);
  });

  it('refuses SQLite sidecars beside the sealed database image', () => {
    const bundle = sealedBundle();
    chmodSync(bundle, 0o750);
    writeFileSync(join(bundle, 'database.sqlite-wal'), 'uncheckpointed bytes');
    chmodSync(bundle, 0o550);
    expect(() => verifyStaging193Bundle(bundle, schemaRoot)).toThrow(/unexpected sidecar/);
  });

  it('refuses a referenced upload missing from the sealed media inventory', () => {
    const bundle = sealedBundle();
    chmodSync(bundle, 0o750);
    chmodSync(join(bundle, 'media-manifest.json'), 0o640);
    const mediaBytes = Buffer.from('{"media":[]}\n');
    writeFileSync(join(bundle, 'media-manifest.json'), mediaBytes);
    chmodSync(join(bundle, 'media-manifest.json'), 0o440);
    chmodSync(join(bundle, 'manifest.json'), 0o640);
    const manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'));
    manifest.mediaManifestSha256 = hash(mediaBytes);
    writeFileSync(join(bundle, 'manifest.json'), `${JSON.stringify(manifest)}\n`);
    chmodSync(join(bundle, 'manifest.json'), 0o440);
    chmodSync(bundle, 0o550);
    expect(() => verifyStaging193Bundle(bundle, schemaRoot)).toThrow(/referenced media missing/);
  });
});

const organizationSlug = 'svedeniya-ob-obrazovatelnoy-organizatsii';
const privacySlug = 'politika-konfidencialnosti';

function syntheticPdf(label: string): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>',
  ];
  let pdf = '%PDF-1.4\n% synthetic ' + label + '\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return Buffer.from(`${pdf}trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

const managedVersions = [
  { id: 501, owner: 101, number: 1, bytes: syntheticPdf('charter archived') },
  { id: 502, owner: 101, number: 2, bytes: syntheticPdf('charter active') },
  { id: 503, owner: 101, number: 3, bytes: syntheticPdf('charter draft') },
  { id: 504, owner: 102, number: 1, bytes: syntheticPdf('unsigned offer') },
  { id: 505, owner: 103, number: 1, bytes: syntheticPdf('privacy previous edition') },
  { id: 506, owner: 104, number: 1, bytes: syntheticPdf('signed offer') },
  { id: 507, owner: 104, number: 2, bytes: syntheticPdf('signed offer draft') },
].map((version) => ({
  ...version,
  documentId: `internal-version-row-${version.id}`,
  storageKey: `00000000-0000-4000-8000-${String(version.id).padStart(12, '0')}`,
  originalName: `internal-filename-${version.id}.pdf`,
}));

type ManagedCaptureOptions = {
  charterVersion?: 501 | 502;
  signedOffer?: 'missing active link' | 'missing bytes' | 'wrong digest' | 'another document version';
  privacyWithSignedOffer?: boolean;
};

function captureManagedDocuments(options: ManagedCaptureOptions = {}) {
  const bundle = unsealedBundle(false);
  const output = mkdtempSync(join(tmpdir(), 'ikpk-managed-snapshot-'));
  temporaryRoots.push(output);
  // The host-side source copy is private. The sealed database and storage keys
  // select the bytes. A public media entry cannot prove this association.
  const privateFiles = join(bundle, 'private-pdfs');
  mkdirSync(privateFiles, { mode: 0o700 });
  const db = new DatabaseSync(join(bundle, 'database.sqlite'));
  try {
    db.exec(`
      INSERT INTO pages (id, document_id, slug, legacy_id, title, body, organization_anchor_history, show_privacy_previous_edition, published_at)
        VALUES (3, 'org-page', '${organizationSlug}', '${organizationSlug}', 'Organization', '<p>Summary</p>', '["section-one","section-two"]', NULL, '2026-10-01'),
               (4, 'privacy-page', '${privacySlug}', '${privacySlug}', 'Privacy', '<p>Policy</p>', NULL, 1, '2026-10-01');
      INSERT INTO components_organization_sections (id, anchor, title, visible, kind)
        VALUES (101, 'section-one', 'First', 1, 'content'), (102, 'section-two', 'Second', 1, 'content');
      INSERT INTO pages_cmps (entity_id, cmp_id, component_type, field, "order")
        VALUES (3, 102, 'organization.section', 'organization_sections', 2),
               (3, 101, 'organization.section', 'organization_sections', 1);
      INSERT INTO site_documents (id, document_id, name, purpose, description)
        VALUES (101, 'charter-card', 'Charter', 'general', 'internal document notes'),
               (102, 'unsigned-card', 'Unsigned offer', 'organization_offer_unsigned', NULL),
               (103, 'privacy-card', 'Earlier privacy policy', 'general', NULL),
               (104, 'signed-card', 'Signed offer', 'payment_offer_signed', NULL);
      INSERT INTO components_organization_sections_documents_lnk (section_id, site_document_id, site_document_ord)
        VALUES (101, 101, 2), (101, 102, 1), (102, 101, 1);
      INSERT INTO pages_privacy_previous_edition_lnk (page_id, site_document_id) VALUES (4, ${options.privacyWithSignedOffer ? 104 : 103});
      INSERT INTO site_documents_active_version_lnk (site_document_id, site_document_version_id)
        VALUES (101, ${options.charterVersion ?? 502}), (102, 504), (103, 505);
    `);
    if (options.signedOffer !== 'missing active link') {
      db.prepare('INSERT INTO site_documents_active_version_lnk (site_document_id, site_document_version_id) VALUES (104, ?)').run(
        options.signedOffer === 'another document version' ? 504 : 506,
      );
    }
    const addVersion = db.prepare(`
      INSERT INTO site_document_versions (id, document_id, version_number, sha_256, storage_key, original_name, mime_type, file_size, legacy_aliases)
        VALUES (?, ?, ?, ?, ?, ?, 'application/pdf', ?, ?)
    `);
    const addOwner = db.prepare(`
      INSERT INTO site_document_versions_document_lnk (site_document_version_id, site_document_id, site_document_version_ord)
        VALUES (?, ?, ?)
    `);
    for (const version of managedVersions) {
      const wrongBytes = options.signedOffer === 'wrong digest' && version.id === 506;
      const aliases = version.id === 501 ? ['/media/uploads/charter-from-legacy.pdf']
        : version.id === 506 ? ['/documents/signed-offer-from-legacy.pdf'] : null;
      addVersion.run(version.id, version.documentId, version.number, hash(version.bytes), version.storageKey, version.originalName,
        version.bytes.length, aliases && JSON.stringify(aliases));
      addOwner.run(version.id, version.owner, version.number);
      if (options.signedOffer === 'missing bytes' && version.id === 506) continue;
      const bytes = wrongBytes ? Buffer.from(version.bytes.toString().replace('signed offer', 'altered file')) : version.bytes;
      writeFileSync(join(privateFiles, version.storageKey), bytes, { mode: 0o600 });
    }
  } finally {
    db.close();
  }

  const env = {
    ...process.env,
    CMS_URL: '',
    STRAPI_URL: '',
    CONTENT_HISTORY_AUDIT_OUTPUT: '',
    CONTENT_CAPTURE_SCHEMA_ROOT: schemaRoot,
    CONTENT_SNAPSHOT_DIR: output,
  };
  const seal = spawnSync(process.execPath, [
    join(repoRoot, 'scripts/lib/seal-staging193-capture.mjs'),
    bundle, 'synthetic-managed-capture', 'a'.repeat(40), schemaRoot, 'production-static', '1', '1',
  ], { encoding: 'utf8', cwd: repoRoot, env });
  const snapshot = seal.status === 0
    ? spawnSync(process.execPath, [
        '--experimental-strip-types', join(repoRoot, 'web/scripts/capture-content-snapshot.ts'),
        '--server-capture', '--profile', 'production-static', bundle,
      ], { encoding: 'utf8', cwd: repoRoot, env })
    : seal;
  return { output, snapshot, step: seal.status === 0 ? 'snapshot capture' : 'sealing' };
}

interface PublicDocument {
  title: string;
  purpose: string;
  url: string;
  sha256: string;
  aliases?: string[];
}

interface ManagedSnapshot {
  snapshotId: string;
  content: {
    site_documents: PublicDocument[];
    managed_legacy_pdf_aliases?: string[];
    managed_signed_offer_aliases?: string[];
    types: {
      static_pages: {
        slug: string;
        organization_sections?: { anchor: string; documents: { title: string; url: string }[] }[];
        privacy_previous_edition?: { title: string; url: string };
      }[];
    };
  };
}

function successfulManagedCapture(options?: ManagedCaptureOptions) {
  const { output, snapshot, step } = captureManagedDocuments(options);
  expect(snapshot.status, `${step}\n${snapshot.stderr || snapshot.error?.message}`).toBe(0);
  const json = readFileSync(join(output, 'snapshot.json'), 'utf8');
  return { output, json, captured: JSON.parse(json) as ManagedSnapshot };
}

function publicSnapshotFiles(output: string) {
  return readdirSync(output, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return { path: relative(output, path), bytes: readFileSync(path) };
    });
}

describe('managed documents through sealed SQLite snapshot capture', () => {
  it('projects only selected versions with exact bytes and keeps the published section and document order', () => {
    const { output, json, captured } = successfulManagedCapture();
    const documents = captured.content.site_documents;
    const pages = captured.content.types.static_pages;
    expect(documents.map(({ title, purpose, sha256 }) => ({ title, purpose, sha256 }))).toEqual(expect.arrayContaining([
      { title: 'Charter', purpose: 'general', sha256: hash(managedVersions[1]!.bytes) },
      { title: 'Unsigned offer', purpose: 'organization_offer_unsigned', sha256: hash(managedVersions[3]!.bytes) },
      { title: 'Earlier privacy policy', purpose: 'general', sha256: hash(managedVersions[4]!.bytes) },
      { title: 'Signed offer', purpose: 'payment_offer_signed', sha256: hash(managedVersions[5]!.bytes) },
    ]));
    expect(documents).toHaveLength(4);
    expect(new Set(documents.map(({ url }) => url)).size).toBe(4);
    for (const { url } of documents) {
      expect(url).toMatch(/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+\.pdf$/);
      expect(url.split('/')).not.toContain('..');
      expect(url.split('/')).not.toContain('.');
    }
    const byTitle = (title: string) => {
      const document = documents.find((item) => item.title === title)!;
      return expect.objectContaining({ title, url: document.url });
    };
    expect(pages.find((page) => page.slug === organizationSlug)?.organization_sections).toMatchObject([
      { anchor: 'section-one', documents: [byTitle('Unsigned offer'), byTitle('Charter')] },
      { anchor: 'section-two', documents: [byTitle('Charter')] },
    ]);
    expect(pages.find((page) => page.slug === privacySlug)?.privacy_previous_edition).toEqual(byTitle('Earlier privacy policy'));

    const files = publicSnapshotFiles(output);
    const publicPaths = files.map(({ path }) => path).join('\n');
    for (const version of managedVersions) {
      for (const privateValue of [version.documentId, version.storageKey, version.originalName]) {
        expect(json).not.toContain(privateValue);
        expect(publicPaths).not.toContain(privateValue);
      }
      const exported = files.some(({ bytes }) => bytes.equals(version.bytes));
      expect(exported, `snapshot export of fixture version ${version.id}`).toBe([502, 504, 505, 506].includes(version.id));
    }
    expect(json).not.toMatch(/storage_key|private-pdfs|internal document notes/);
    for (const id of [501, 503, 507]) {
      expect(json).not.toContain(hash(managedVersions.find((version) => version.id === id)!.bytes));
    }
  });

  it('changes the canonical address at all placements when the same document gets a new active version', () => {
    const before = successfulManagedCapture({ charterVersion: 501 });
    const after = successfulManagedCapture({ charterVersion: 502 });
    const charter = (captured: ManagedSnapshot) => captured.content.site_documents.find(({ title }) => title === 'Charter')!;
    const oldAddress = charter(before.captured).url;
    const newAddress = charter(after.captured).url;
    expect(newAddress).not.toBe(oldAddress);
    expect(after.captured.snapshotId).not.toBe(before.captured.snapshotId);
    expect(after.json).not.toContain(oldAddress);
    expect(charter(before.captured).aliases).toEqual(['/media/uploads/charter-from-legacy.pdf']);
    expect(charter(after.captured).aliases ?? []).toEqual([]);
    expect(after.captured.content.managed_legacy_pdf_aliases).toContain('/media/uploads/charter-from-legacy.pdf');
    expect(after.captured.content.managed_signed_offer_aliases).toEqual(['/documents/signed-offer-from-legacy.pdf']);
    const page = after.captured.content.types.static_pages.find(({ slug }) => slug === organizationSlug);
    expect(page?.organization_sections?.flatMap(({ documents }) => documents.filter(({ title }) => title === 'Charter').map(({ url }) => url)))
      .toEqual([newAddress, newAddress]);
  });

  it('refuses to project a printed offer used in the privacy relation', () => {
    const { output, snapshot } = captureManagedDocuments({ privacyWithSignedOffer: true });
    expect(snapshot.status).not.toBe(0);
    expect(existsSync(join(output, 'snapshot.json'))).toBe(false);
    expect(snapshot.stderr).toMatch(/signed payment offer.*outside the payment form/i);
  });

  it.each([
    ['missing active link', /active.{0,30}version|version.{0,30}(?:missing|not found)|(?:signed|payment).{0,30}(?:missing|unavailable)/i],
    ['missing bytes', /missing.{0,30}(?:bytes|pdf|file)|(?:bytes|pdf|file).{0,30}missing|ENOENT/i],
    ['wrong digest', /sha256|digest|checksum/i],
    ['another document version', /version.{0,50}(?:own|belong|different|another)|(?:own|belong|different|another).{0,50}version/i],
  ] as const)('refuses to write a snapshot for a signed offer with %s', (signedOffer, diagnostic) => {
    const { output, snapshot } = captureManagedDocuments({ signedOffer });
    expect(snapshot.status).toEqual(expect.any(Number));
    expect(snapshot.status).not.toBe(0);
    expect(existsSync(join(output, 'snapshot.json'))).toBe(false);
    expect(snapshot.stderr.split('\n').filter((line) => /(?:^Error:|^Error \[)/.test(line)).join(' ')).toMatch(diagnostic);
  });
});
