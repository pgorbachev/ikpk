import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../src/', import.meta.url);
const schema = (path) => {
  try {
    return JSON.parse(readFileSync(new URL(path, root), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { kind: 'missing', attributes: {} };
  }
};

test('organization page has one ordered structured section field with editable document relations', () => {
  const page = schema('api/page/content-types/page/schema.json');
  const section = schema('components/organization/section.json');
  const field = page.attributes.organization_sections;

  assert.equal(field?.type, 'component');
  assert.equal(field?.component, 'organization.section');
  assert.equal(field?.repeatable, true);
  assert.equal(section.attributes.documents?.type, 'relation');
  assert.equal(section.attributes.documents?.target, 'api::site-document.site-document');
  assert.ok(['anchor', 'title', 'visible', 'kind', 'body'].every((name) => name in section.attributes));
  assert.ok(['details', 'programs'].every((name) => name in section.attributes));
});

test('privacy, books, and teacher editorial settings use the approved fields', () => {
  const page = schema('api/page/content-types/page/schema.json');
  const teacher = schema('api/teacher/content-types/teacher/schema.json');

  assert.equal(page.attributes.privacy_previous_edition?.type, 'relation');
  assert.equal(page.attributes.privacy_previous_edition?.target, 'api::site-document.site-document');
  assert.equal(page.attributes.show_privacy_previous_edition?.type, 'boolean');
  for (const field of ['seller_name', 'seller_inn', 'seller_ogrnip']) {
    assert.equal(page.attributes[field]?.type, 'string', `${field} is stored on the shared books page`);
  }
  assert.equal(teacher.attributes.hidden_from_listings?.type, 'boolean');
  assert.equal(teacher.attributes.hidden_from_listings?.default, false);
});

test('document versions describe private PDF metadata; the admin workflow remains separate', () => {
  const document = schema('api/site-document/content-types/site-document/schema.json');
  const version = schema('api/site-document-version/content-types/site-document-version/schema.json');

  assert.equal(document.kind, 'collectionType');
  assert.equal(version.kind, 'collectionType');
  assert.ok(Object.values(document.attributes).some((field) =>
    field.type === 'enumeration' && ['payment_offer_signed', 'organization_offer_unsigned', 'general']
      .every((purpose) => field.enum?.includes(purpose))));
  assert.equal(version.attributes.storage_key?.type, 'string');
  assert.equal(version.attributes.storage_key?.private, true);
  assert.equal(version.attributes.sha256?.type, 'string');
  assert.equal(version.attributes.file_size?.type, 'biginteger');
  assert.equal(version.attributes.mime_type?.default, 'application/pdf');
  assert.equal(Object.values(version.attributes).some((field) => field.type === 'media'), false,
    'private files stay outside Strapi public uploads/media; admin upload and version selection remain separate work');
});
