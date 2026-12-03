// Strict normalization of the Strapi 5.51.2 -> 5.65.0 core-store schema sync.
// This helper does NOT authorize a version transition: the caller must bind the
// exact source/target versions and integrity-checked migration plan first.
// It returns null on unknown changes. The caller must still compare the returned
// normalized candidate with the existing content/schema preservation contract.
import { createHash } from 'node:crypto';

const CONTENT_TYPES = 'strapi_content_types_schema';
const RELEASE = 'plugin_content_manager_configuration_content_types::plugin::content-releases.release';
const ACTION = 'plugin_content_manager_configuration_content_types::plugin::content-releases.release-action';
const AUDIT_CONFIG = 'plugin_content_manager_configuration_content_types::admin::audit-log';
const PERSISTED = 'core_persisted_tables';
const RELEASE_UID = 'plugin::content-releases.release';
const ACTION_UID = 'plugin::content-releases.release-action';
const AUDIT_UID = 'admin::audit-log';

// Exact canonical JSON digests of the generated 5.65 admin schema and UI config.
// Unknown configurations fail closed; these hashes are not general ACL grants.
const AUDIT_MODEL_SHA256 = '8cd9a685b5cc9e457a35f4e0fb7b808369c20098f4148636e727f00817f2ef1c';
const AUDIT_CONFIG_SHA256 = '88878399f96814000d4ca52ec16fcc65f041cfb8fad969ee5c033d82fe49f8f9';
const PERSISTED_SHA256 = '4c860ce7178892107be44280d43abfc312ddd2f7072b7e59d1cb57862723f475';

const releaseFields = {
  releaseCondition: { type: 'enumeration', enum: ['all_or_nothing', 'allow_partial'], default: 'all_or_nothing', required: true },
  totalPublishedEntries: { type: 'integer' },
  totalUnpublishedEntries: { type: 'integer' },
  totalSkippedEntries: { type: 'integer' },
  failureReason: { type: 'enumeration', enum: ['missed_schedule', 'failed_before_upgrade'] },
};
const actionFields = {
  outcome: { type: 'enumeration', enum: ['published', 'unpublished', 'skipped_invalid', 'skipped_not_approved', 'skipped_error', 'skipped_held', 'skipped_missed'] },
  reason: { type: 'json' },
};
const uploadIndexes = {
  'plugin::upload.file': [
    { name: 'upload_files_folder_path_index', columns: ['folder_path'], type: null },
    { name: 'upload_files_created_at_index', columns: ['created_at'], type: null },
    { name: 'upload_files_updated_at_index', columns: ['updated_at'], type: null },
    { name: 'upload_files_name_index', columns: ['name'], type: null },
    { name: 'upload_files_size_index', columns: ['size'], type: null },
    { name: 'upload_files_ext_index', columns: ['ext'], type: null },
  ],
  'plugin::upload.folder': [
    { name: 'upload_folders_path_id_index', columns: ['path_id'], type: 'unique' },
    { name: 'upload_folders_path_index', columns: ['path'], type: 'unique' },
  ],
};
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const equal = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => object(value) && Object.hasOwn(value, key);

function stripAddedFields(before, after, fields) {
  if (!object(before) || !object(after)) return false;
  for (const [name, definition] of Object.entries(fields)) {
    if (own(before, name) || !own(after, name) || !equal(after[name], definition)) return false;
    delete after[name];
  }
  return true;
}

function normalizeModelSchema(before, after) {
  if (!object(before) || !object(after) || own(before, AUDIT_UID)
      || !own(after, AUDIT_UID) || digest(after[AUDIT_UID]) !== AUDIT_MODEL_SHA256) return false;
  delete after[AUDIT_UID];
  for (const [uid, fields] of [[RELEASE_UID, releaseFields], [ACTION_UID, actionFields]]) {
    const source = before[uid], candidate = after[uid];
    if (!object(source) || !object(candidate)) return false;
    for (const key of ['attributes', '__schema__']) {
      const a = key === 'attributes' ? source.attributes : source.__schema__?.attributes;
      const b = key === 'attributes' ? candidate.attributes : candidate.__schema__?.attributes;
      if (!stripAddedFields(a, b, fields)) return false;
      if (uid === RELEASE_UID) {
        const previous = ['ready', 'blocked', 'failed', 'done', 'empty'];
        const upgraded = ['ready', 'blocked', 'failed', 'done', 'partial', 'empty'];
        if (!equal(a?.status?.enum, previous) || !equal(b?.status?.enum, upgraded)) return false;
        b.status.enum = previous;
      }
    }
  }
  for (const [uid, indexes] of Object.entries(uploadIndexes)) {
    const source = before[uid]?.__schema__, candidate = after[uid]?.__schema__;
    if (source === undefined && candidate === undefined) continue;
    if (!object(source) || !object(candidate) || own(source, 'indexes') || !equal(candidate.indexes, indexes)) return false;
    delete candidate.indexes;
  }
  return true;
}

function standardMetadata(name, searchable = true) {
  return { edit: { label: name, description: '', placeholder: '', visible: true, editable: true },
    list: { label: name, searchable, sortable: searchable } };
}
function normalizeConfiguration(before, after, uid) {
  if (!object(before) || !object(after) || before.uid !== uid || after.uid !== uid
      || !object(before.metadatas) || !object(after.metadatas)
      || !Array.isArray(before.layouts?.edit) || !Array.isArray(after.layouts?.edit)) return false;
  const fields = uid === RELEASE_UID ? releaseFields : actionFields;
  for (const name of Object.keys(fields)) {
    if (own(before.metadatas, name) || !equal(after.metadatas[name], standardMetadata(name, name !== 'reason'))) return false;
    delete after.metadatas[name];
  }
  const rows = after.layouts.edit;
  if (uid === RELEASE_UID) {
    const expectedSuffix = [
      [{ name: 'releaseCondition', size: 6 }, { name: 'totalPublishedEntries', size: 4 }],
      [{ name: 'totalUnpublishedEntries', size: 4 }, { name: 'totalSkippedEntries', size: 4 }],
      [{ name: 'failureReason', size: 6 }],
    ];
    if (rows.length < 3 || !equal(rows.slice(-3), expectedSuffix)) return false;
    rows.splice(-3);
  } else {
    if (rows.length < 2 || !equal(rows.at(-1), [{ name: 'reason', size: 12 }])) return false;
    const last = rows.at(-2);
    if (!Array.isArray(last) || !equal(last.at(-1), { name: 'outcome', size: 6 })) return false;
    last.pop(); rows.pop();
  }
  return equal(rows, before.layouts.edit);
}

// Parse and normalize only the three existing keys changed by this migration.
// Returning a JSON string is not approval: compare it with the original audit's
// exact expected value, which also checks the rest of the model/configuration.
export function normalizeStrapi565CoreStore(key, sourceValue, candidateValue) {
  if (![CONTENT_TYPES, RELEASE, ACTION].includes(key)) return null;
  try {
    const source = JSON.parse(sourceValue), candidate = JSON.parse(candidateValue);
    const valid = key === CONTENT_TYPES ? normalizeModelSchema(source, candidate)
      : normalizeConfiguration(source, candidate, key === RELEASE ? RELEASE_UID : ACTION_UID);
    return valid ? JSON.stringify(candidate) : null;
  } catch { return null; }
}

// These are the only new core-store values observed for 5.65. The caller must
// also enforce absent source, unique key, null environment/tag, exact value type,
// and safe row metadata before accepting a new record.
export function isStrapi565AddedCoreStoreValue(key, value) {
  const expected = key === AUDIT_CONFIG ? AUDIT_CONFIG_SHA256 : key === PERSISTED ? PERSISTED_SHA256 : null;
  if (!expected) return false;
  try { return digest(JSON.parse(value)) === expected; } catch { return false; }
}
