import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const Database = createRequire(import.meta.url)('better-sqlite3');
const { deriveBookSellerNormalization } = await import('../scripts/audit-data-migration.mjs');
const ADMITTED_ORGANIZATION_SEED = {
  operationId: 'seller-normalize-test',
  manifestSha256: 'a'.repeat(64),
  seedSha256: 'b'.repeat(64),
};

function database(t, { books = {}, cooperation = {} } = {}) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE pages (
    id INTEGER PRIMARY KEY, document_id TEXT NOT NULL, slug TEXT NOT NULL, legacy_id TEXT NOT NULL,
    body TEXT, seller_name TEXT, seller_inn TEXT, seller_ogrnip TEXT, published_at INTEGER
  )`);
  const addPair = db.prepare(`INSERT INTO pages
    (id, document_id, slug, legacy_id, body, seller_name, seller_inn, seller_ogrnip, published_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  addPair.run(1, 'books-doc', 'knigi-i-uchebnye-materialy', 'knigi-i-uchebnye-materialy',
    books.publishedBody ?? 'Издательский дом ИКПК выпускает книги и учебные материалы. Продавец книг — ИП Тучанфа В.А.',
    books.publishedName ?? null, books.publishedInn ?? null, books.publishedOgrnip ?? null, 10);
  addPair.run(2, 'books-doc', 'knigi-i-uchebnye-materialy', 'knigi-i-uchebnye-materialy',
    books.draftBody ?? '<p>Черновое вступление. Продавец книг — ИП Тучанфа В.А.</p><p>Черновое дополнение.</p>',
    books.draftName ?? null, books.draftInn ?? null, books.draftOgrnip ?? null, null);
  const legacyBlock = '<div class="cooperation_literatureCompanyInfo__EKJn2">ИП Пилявский Д.С.<br></br>Официальный дистрибьютор издательского дома "ИКПК"<br></br>ИНН 770000000001 | ОГРНИП 320770000000001</div>';
  addPair.run(3, 'coop-doc', 'sotrudnichestvo-s-nami', 'sotrudnichestvo-s-nami',
    cooperation.publishedBody ?? `<strong>Приобретение литературы</strong>${legacyBlock}<div>Описание издательства сохраняется.</div>`,
    cooperation.publishedName ?? 'ИП Пилявский Д.С.', cooperation.publishedInn ?? '770000000001', cooperation.publishedOgrnip ?? '320770000000001', 10);
  addPair.run(4, 'coop-doc', 'sotrudnichestvo-s-nami', 'sotrudnichestvo-s-nami',
    cooperation.draftBody ?? `<strong>Черновая редакция</strong>${legacyBlock}<div>Черновой текст.</div>`,
    cooperation.draftName ?? 'ИП Пилявский Д.С.', cooperation.draftInn ?? '770000000001', cooperation.draftOgrnip ?? '320770000000001', null);
  t.after(() => db.close());
  return db;
}

async function applyMigration() {
  return (await import('../database/migrations/data-steps/book-seller-normalize.mjs')).apply;
}

const pages = (db, slug) => db.prepare('SELECT * FROM pages WHERE slug=? ORDER BY id').all(slug);

test('auditor independently derives the exact helper row hashes and seller effects', async (t) => {
  for (const sellerTuple of [null, { seller_name: 'ИП Тучанфа В.А.', seller_inn: '781234567890', seller_ogrnip: '321780000000001' }]) {
    const db = database(t);
    const receipt = { operationId: ADMITTED_ORGANIZATION_SEED.operationId,
      organizationSeed: { effects: { seedSha256: ADMITTED_ORGANIZATION_SEED.seedSha256 } } };
    const derived = deriveBookSellerNormalization(db, receipt, { seedSha256: ADMITTED_ORGANIZATION_SEED.manifestSha256 }, false, sellerTuple);
    const apply = await applyMigration();
    const actual = apply(db, { admittedOrganizationSeed: ADMITTED_ORGANIZATION_SEED, sellerTuple });
    const serializable = { ...actual,
      bookPages: actual.bookPages.map(row => ({ ...row, id: String(row.id) })),
      cooperationPages: actual.cooperationPages.map(row => ({ ...row, id: String(row.id) })),
    };
    assert.deepEqual(derived.result, serializable);
  }
});

test('moves the exact Books marker per version, leaves missing staging tax ids blank and removes only the legacy Cooperation block', async (t) => {
  const db = database(t);
  const apply = await applyMigration();
  const result = apply(db, { admittedOrganizationSeed: ADMITTED_ORGANIZATION_SEED });
  assert.deepEqual(result.organizationSeed, ADMITTED_ORGANIZATION_SEED);
  const books = pages(db, 'knigi-i-uchebnye-materialy');
  assert.deepEqual(books.map((row) => row.seller_name), ['ИП Тучанфа В.А.', 'ИП Тучанфа В.А.']);
  assert.ok(books.every((row) => row.seller_inn === null && row.seller_ogrnip === null));
  assert.equal(books[0].body, 'Издательский дом ИКПК выпускает книги и учебные материалы.');
  assert.equal(books[1].body, '<p>Черновое вступление.</p><p>Черновое дополнение.</p>');
  assert.ok(result.bookPages.every((row) => row.sellerInnAfterSha256 === null && row.sellerOgrnipAfterSha256 === null));

  const cooperation = pages(db, 'sotrudnichestvo-s-nami');
  assert.ok(cooperation.every((row) => !row.body.includes('cooperation_literatureCompanyInfo__')));
  assert.ok(cooperation.every((row) => row.body.includes('Официальный дистрибьютор издательского дома')));
  assert.ok(cooperation.every((row) => row.body.includes('Приобретение литературы') || row.body.includes('Черновая редакция')));
  assert.ok(cooperation.every((row) => row.body.includes('Описание издательства') || row.body.includes('Черновой текст')));
  assert.equal(cooperation[0].seller_name, 'ИП Пилявский Д.С.');
  assert.equal(cooperation[0].seller_inn, '770000000001');
  assert.equal(result.bookPages.length, 2);
  assert.equal(result.cooperationPages.filter((row) => row.legacyCompanyInfoRemoved).length, 2);

  const afterFirstRun = db.prepare('SELECT * FROM pages ORDER BY id').all();
  const replay = apply(db, { admittedOrganizationSeed: ADMITTED_ORGANIZATION_SEED });
  assert.deepEqual(db.prepare('SELECT * FROM pages ORDER BY id').all(), afterFirstRun);
  assert.ok(replay.bookPages.every((row) => !row.changed));
  assert.ok(replay.cooperationPages.every((row) => !row.legacyCompanyInfoRemoved));
});

test('does not apply a sealed seller tuple to Books when its exact name differs', async (t) => {
  const db = database(t);
  const before = db.prepare('SELECT * FROM pages ORDER BY id').all();
  const apply = await applyMigration();
  assert.throws(() => apply(db, { admittedOrganizationSeed: ADMITTED_ORGANIZATION_SEED, sellerTuple: {
    seller_name: 'ИП Другое лицо', seller_inn: '770000000001', seller_ogrnip: '320770000000001',
  } }), /does not match any Books version/);
  assert.deepEqual(db.prepare('SELECT * FROM pages ORDER BY id').all(), before);
});

test('applies an admitted tuple only to Books versions with the exact same seller name', async (t) => {
  const db = database(t, { books: { draftName: 'ИП Другой продавец' } });
  const apply = await applyMigration();
  apply(db, { admittedOrganizationSeed: ADMITTED_ORGANIZATION_SEED, sellerTuple: {
    seller_name: 'ИП Тучанфа В.А.', seller_inn: '781234567890', seller_ogrnip: '321780000000001',
  } });
  const books = pages(db, 'knigi-i-uchebnye-materialy');
  assert.equal(books[0].seller_inn, '781234567890');
  assert.equal(books[0].seller_ogrnip, '321780000000001');
  assert.equal(books[1].seller_name, 'ИП Другой продавец');
  assert.equal(books[1].seller_inn, null);
  assert.ok(books[1].body.includes('Продавец книг — ИП Тучанфа В.А.'));
});

test('preserves ambiguous Books markers and unrecognized Cooperation blocks', async (t) => {
  const db = database(t, {
    books: { publishedBody: '<p>Продавец книг — неизвестное лицо</p>' },
    cooperation: { publishedBody: '<div class="cooperation_literatureCompanyInfo__EKJn2">ИП Тест<br>Другой блок</div>' },
  });
  const apply = await applyMigration();
  assert.throws(() => apply(db, { admittedOrganizationSeed: ADMITTED_ORGANIZATION_SEED }), /published Books seller is ambiguous or conflicts/);
  assert.equal(pages(db, 'knigi-i-uchebnye-materialy')[0].body, '<p>Продавец книг — неизвестное лицо</p>');
  assert.equal(pages(db, 'sotrudnichestvo-s-nami')[0].body,
    '<div class="cooperation_literatureCompanyInfo__EKJn2">ИП Тест<br>Другой блок</div>');
});

test('preserves a Books field/body identity conflict and leaves Cooperation legacy content in place', async (t) => {
  const conflictBody = 'Издательский дом ИКПК выпускает книги и учебные материалы. Продавец книг — ИП Пилявский Д.С.';
  const db = database(t, { books: { publishedBody: conflictBody, publishedName: 'ИП Тучанфа В.А.' } });
  const apply = await applyMigration();
  assert.throws(() => apply(db, { admittedOrganizationSeed: ADMITTED_ORGANIZATION_SEED }), /published Books seller is ambiguous or conflicts/);
  const publishedBooks = pages(db, 'knigi-i-uchebnye-materialy')[0];
  const publishedCooperation = pages(db, 'sotrudnichestvo-s-nami')[0];
  assert.equal(publishedBooks.body, conflictBody);
  assert.equal(publishedBooks.seller_name, 'ИП Тучанфа В.А.');
  assert.ok(publishedCooperation.body.includes('cooperation_literatureCompanyInfo__'));
});

test('requires a valid admitted organization seed binding before any page write', async (t) => {
  const db = database(t);
  const before = db.prepare('SELECT * FROM pages ORDER BY id').all();
  const apply = await applyMigration();
  assert.throws(() => apply(db), /admitted organization seed binding is required/);
  assert.deepEqual(db.prepare('SELECT * FROM pages ORDER BY id').all(), before);
});
