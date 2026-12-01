/** Read-only projection of the current Strapi v5 SQLite layout. Never loads Strapi. */
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const TYPES = ['institute', 'course-group', 'seminar', 'teacher', 'article', 'schedule-entry', 'news-item', 'promotion', 'page', 'video-playlist'];
const PRIVATE_RELATION_TYPES = ['site-document', 'site-document-version'];
const BASE_COMPONENTS = ['shared.seo', 'seminar.document-record'];
const MIGRATION_COMPONENTS = ['seminar.registry-fact', 'seminar.nmo-fact'];
const ORGANIZATION_COMPONENTS = ['organization.section', 'organization.detail', 'organization.program'];
const COMPONENTS = [...BASE_COMPONENTS, ...MIGRATION_COMPONENTS, ...ORGANIZATION_COMPONENTS];
const scalarTypes = new Set(['string', 'text', 'richtext', 'uid', 'enumeration', 'integer', 'biginteger', 'decimal', 'boolean', 'json', 'date', 'datetime']);
const snake = (s) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`).replaceAll('-', '_')
  .replace(/([a-z])([0-9])/g, '$1_$2');
const quote = (s) => { if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`unsupported SQL identifier: ${s}`); return `"${s}"`; };

export function loadCaptureSchemas(schemaRoot) {
  const schemas = {};
  for (const name of TYPES) schemas[`api::${name}.${name}`] = JSON.parse(readFileSync(join(schemaRoot, 'api', name, 'content-types', name, 'schema.json'), 'utf8'));
  for (const name of PRIVATE_RELATION_TYPES) {
    const path = join(schemaRoot, 'api', name, 'content-types', name, 'schema.json');
    if (existsSync(path)) schemas[`api::${name}.${name}`] = JSON.parse(readFileSync(path, 'utf8'));
  }
  const components = new Map();
  function loadComponent(name) {
    if (components.has(name)) return;
    if (!COMPONENTS.includes(name)) throw new Error(`schema unsupported component: ${name}`);
    const schema = JSON.parse(readFileSync(join(schemaRoot, 'components', ...name.split('.')) + '.json', 'utf8'));
    components.set(name, schema);
    loadReferencedComponents(schema);
  }
  function loadReferencedComponents(schema) {
    for (const attr of Object.values(schema.attributes)) {
      if (attr.type === 'component') loadComponent(attr.component);
    }
  }
  for (const name of BASE_COMPONENTS) loadComponent(name);
  for (const schema of Object.values(schemas)) loadReferencedComponents(schema);
  // Preserve the historical ordering used in both capture digests.
  for (const name of COMPONENTS) {
    if (components.has(name)) schemas[name] = components.get(name);
  }
  return schemas;
}

export function schemaContractDigest(schemaRoot) {
  return createHash('sha256').update(JSON.stringify(loadCaptureSchemas(schemaRoot))).digest('hex');
}

export function readPublishedSqlite(database, schemaRoot, { privatePdfRoot, requireSealedPrivatePdfs = false } = {}) {
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${database}${suffix}`)) throw new Error(`sealed SQLite image has an unexpected sidecar: ${suffix}`);
  }
  const schemas = loadCaptureSchemas(schemaRoot);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON');
    const info = new Map();
    function requireColumns(table, columns) {
      if (!info.has(table)) {
        if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)) throw new Error(`schema incompatible: table ${table} missing`);
        info.set(table, new Set(db.prepare(`PRAGMA table_info(${quote(table)})`).all().map((r) => r.name)));
      }
      for (const column of columns) if (!info.get(table).has(column)) throw new Error(`schema incompatible: ${table}.${column} missing`);
    }
    function relationSpec(uid, name, attr) {
      const owner = attr.mappedBy ? schemas[attr.target] : schemas[uid];
      const ownerAttr = attr.mappedBy ? owner?.attributes[attr.mappedBy] : attr;
      const ownerName = attr.mappedBy ?? name;
      const target = schemas[ownerAttr?.target];
      if (!owner || !target || ownerAttr?.useJoinTable === false) throw new Error(`schema unsupported relation: ${uid}.${name}`);
      const ownerNameSingular = owner.info.singularName ?? uid.split('.').at(-1);
      const targetNameSingular = target.info.singularName ?? ownerAttr?.target?.split('.').at(-1);
      if (!ownerNameSingular || !targetNameSingular) throw new Error(`schema unsupported relation names: ${uid}.${name}`);
      const left = snake(ownerNameSingular);
      const right = snake(targetNameSingular);
      const inverse = Boolean(attr.mappedBy);
      return { table: `${owner.collectionName}_${snake(ownerName)}_lnk`, from: `${inverse ? right : left}_id`, to: `${inverse ? left : right}_id`, order: attr.relation.endsWith('Many') ? `${inverse ? left : right}_ord` : null };
    }
    // Validate every type even when it has zero rows. Missing schema is never an empty collection.
    for (const [uid, schema] of Object.entries(schemas)) {
      const scalar = Object.entries(schema.attributes).filter(([, a]) => scalarTypes.has(a.type));
      requireColumns(schema.collectionName, ['id', ...scalar.map(([n]) => snake(n)), ...(uid.startsWith('api::') ? ['document_id', 'created_at', 'updated_at', 'published_at'] : [])]);
      const allowed = new Set(['id', 'document_id', 'created_at', 'updated_at', 'published_at', 'created_by_id', 'updated_by_id', 'locale', ...scalar.map(([n]) => snake(n))]);
      for (const column of info.get(schema.collectionName)) if (!allowed.has(column)) throw new Error(`schema incompatible: undeclared ${schema.collectionName}.${column}`);
      for (const [name, attr] of Object.entries(schema.attributes)) {
        if (attr.type === 'relation') {
          const r = relationSpec(uid, name, attr); requireColumns(r.table, [r.from, r.to, ...(r.order ? [r.order] : [])]);
        } else if (attr.type === 'component') {
          if (!schemas[attr.component]) throw new Error(`schema unsupported component: ${attr.component}`);
          requireColumns(`${schema.collectionName}_cmps`, ['entity_id', 'cmp_id', 'component_type', 'field', 'order']);
        } else if (attr.type !== 'media' && !scalarTypes.has(attr.type)) throw new Error(`schema unsupported attribute: ${uid}.${name}`);
      }
    }
    requireColumns('files', ['id', 'document_id', 'url', 'alternative_text']);
    requireColumns('files_related_mph', ['file_id', 'related_id', 'related_type', 'field', 'order']);
    const rows = new Map();
    for (const [uid, schema] of Object.entries(schemas)) rows.set(uid, new Map(db.prepare(`SELECT * FROM ${quote(schema.collectionName)} ORDER BY id`).all().map((r) => [r.id, r])));
    const published = (uid, row) => row && (!uid.startsWith('api::') || row.published_at !== null);
    const managedDocuments = new Map();
    const managedPdfs = [];
    const managedLegacyAliases = new Set();
    const managedSignedOfferAliases = new Set();
    const documentUid = 'api::site-document.site-document';
    const versionUid = 'api::site-document-version.site-document-version';
    if (rows.has(documentUid) && rows.has(versionUid)) {
      const documentSchema = schemas[documentUid];
      const versionSchema = schemas[versionUid];
      const activeSpec = relationSpec(documentUid, 'active_version', documentSchema.attributes.active_version);
      const ownerSpec = relationSpec(versionUid, 'document', versionSchema.attributes.document);
      const activeLinks = db.prepare(`SELECT ${quote(activeSpec.from)} AS source, ${quote(activeSpec.to)} AS target FROM ${quote(activeSpec.table)} ORDER BY ${quote(activeSpec.from)}, ${quote(activeSpec.to)}`).all();
      const ownersByVersion = new Map();
      for (const link of db.prepare(`SELECT ${quote(ownerSpec.from)} AS source, ${quote(ownerSpec.to)} AS target FROM ${quote(ownerSpec.table)} ORDER BY ${quote(ownerSpec.from)}, ${quote(ownerSpec.to)}`).all()) {
        const owners = ownersByVersion.get(link.source) ?? [];
        owners.push(link.target);
        ownersByVersion.set(link.source, owners);
      }
      const aliasesByVersion = new Map();
      for (const version of rows.get(versionUid).values()) {
        if (version.legacy_aliases == null) continue;
        const aliases = JSON.parse(version.legacy_aliases);
        if (!Array.isArray(aliases)) throw new Error('managed PDF legacy aliases are not a list');
        if (aliases.length === 0) continue;
        const owners = ownersByVersion.get(version.id) ?? [];
        const document = owners.length === 1 ? rows.get(documentUid).get(owners[0]) : undefined;
        if (!document) throw new Error('managed PDF legacy aliases have no unique document');
        for (const alias of aliases) {
          if (typeof alias !== 'string' || alias !== alias.normalize('NFC') || managedLegacyAliases.has(alias)
              || !/^\/(?:[\p{L}\p{N}._~-]+\/)*[\p{L}\p{N}._~-]+\.pdf$/iu.test(alias)
              || alias.split('/').some((part) => part === '.' || part === '..') || alias.startsWith('/documents/site/')) {
            throw new Error('managed PDF legacy alias is malformed or duplicated');
          }
          managedLegacyAliases.add(alias);
          if (document.purpose === 'payment_offer_signed') managedSignedOfferAliases.add(alias);
        }
        aliasesByVersion.set(version.id, aliases);
      }
      const activeByDocument = new Map();
      for (const link of activeLinks) {
        const active = activeByDocument.get(link.source) ?? [];
        active.push(link.target);
        activeByDocument.set(link.source, active);
      }
      const signedDocuments = [...rows.get(documentUid).values()].filter((row) => row.purpose === 'payment_offer_signed');
      if (rows.get(documentUid).size > 0 && signedDocuments.length !== 1) throw new Error('signed payment offer document is missing or duplicated');
      const activeSigned = signedDocuments.length ? (activeByDocument.get(signedDocuments[0].id) ?? []) : [];
      if (signedDocuments.length && activeSigned.length !== 1) throw new Error('signed payment offer active version is missing or ambiguous');
      let privateRoot;
      if (privatePdfRoot && rows.get(documentUid).size > 0) {
        privateRoot = resolve(privatePdfRoot);
        const rootStat = lstatSync(privateRoot);
        if (!rootStat.isDirectory() || rootStat.isSymbolicLink() ||
            (requireSealedPrivatePdfs ? (rootStat.mode & 0o222) !== 0 : (rootStat.mode & 0o077) !== 0)) {
          throw new Error('private PDF source directory is not sealed and private');
        }
      }
      const usedStorageKeys = new Set();
      for (const document of rows.get(documentUid).values()) {
        const active = activeByDocument.get(document.id) ?? [];
        if (active.length > 1) throw new Error(`site document ${document.id} has ambiguous active version`);
        if (active.length === 0) {
          if (document.purpose === 'payment_offer_signed') throw new Error('signed payment offer active version is missing');
          continue;
        }
        const version = rows.get(versionUid).get(active[0]);
        if (!version) throw new Error(`active version missing for site document ${document.id}`);
        const owners = ownersByVersion.get(version.id) ?? [];
        if (owners.length !== 1 || owners[0] !== document.id) {
          throw new Error(`active version does not belong to its own site document ${document.id}`);
        }
        const storageKey = version.storage_key;
        if (typeof storageKey !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(storageKey)) {
          throw new Error(`active site document version has an invalid private file key`);
        }
        if (usedStorageKeys.has(storageKey)) throw new Error('active document versions share a private file key');
        usedStorageKeys.add(storageKey);
        if (typeof version.sha_256 !== 'string' || !/^[a-f0-9]{64}$/.test(version.sha_256)) {
          throw new Error(`active version has invalid sha256 digest for ${String(document.name ?? 'document')}`);
        }
        const fileSize = typeof version.file_size === 'string' && /^[1-9][0-9]*(?:\.0+)?$/.test(version.file_size)
          ? Number(version.file_size) : version.file_size;
        if (version.mime_type !== 'application/pdf' || !Number.isSafeInteger(fileSize) || fileSize <= 0 || fileSize > 10 * 1024 * 1024) {
          throw new Error(`active version has invalid PDF file metadata for ${String(document.name ?? 'document')} (${String(version.mime_type)}, ${String(version.file_size)} ${typeof version.file_size})`);
        }
        if (typeof document.name !== 'string' || !document.name.trim() ||
            !['payment_offer_signed', 'organization_offer_unsigned', 'general'].includes(document.purpose)) {
          throw new Error('active site document has invalid public title or purpose');
        }
        if (!privateRoot) throw new Error(`active PDF bytes missing for ${String(document.name)}`);
        const path = resolve(privateRoot, storageKey);
        if (!path.startsWith(`${privateRoot}${sep}`)) throw new Error('private PDF file escaped its source directory');
        const fileStat = lstatSync(path);
        if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.nlink !== 1 ||
            (requireSealedPrivatePdfs && (fileStat.mode & 0o222) !== 0)) {
          throw new Error(`active PDF file is missing or not sealed for ${String(document.name)}`);
        }
        const bytes = readFileSync(path);
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (bytes.length !== fileSize) throw new Error(`active PDF file size mismatch for ${String(document.name)}`);
        if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error(`active PDF signature invalid for ${String(document.name)}`);
        if (digest !== version.sha_256) throw new Error(`active PDF sha256 digest mismatch for ${String(document.name)}`);
        const identity = createHash('sha256').update(storageKey).digest('hex');
        const publicDocument = { title: document.name.trim(), purpose: document.purpose, url: `/documents/site/${identity}.pdf`, sha256: digest };
        managedDocuments.set(document.id, publicDocument);
        const aliases = aliasesByVersion.get(version.id);
        managedPdfs.push({ ...publicDocument, ...(aliases ? { aliases } : {}), bytes });
      }
      const signed = managedPdfs.find((item) => item.purpose === 'payment_offer_signed');
      if (signed && managedPdfs.some((item) => item !== signed && item.sha256 === signed.sha256)) {
        throw new Error('signed offer PDF sha256 digest matches a document outside payment');
      }
    }
    const publishedTeachersByDocument = new Map();
    for (const row of rows.get('api::teacher.teacher').values()) {
      if (published('api::teacher.teacher', row)) {
        publishedTeachersByDocument.set(row.document_id, row);
      }
    }
    function scalarRecord(uid, row) {
      const result = { id: row.id };
      if (uid.startsWith('api::')) {
        if (row.locale !== undefined && row.locale !== null) throw new Error(`unsupported localized published record: ${uid}#${row.id}`);
        if (!row.document_id) throw new Error(`schema incompatible: missing document_id in ${uid}#${row.id}`);
        result.documentId = row.document_id;
        for (const n of ['createdAt', 'updatedAt', 'publishedAt']) result[n] = dateTime(row[snake(n)]);
      }
      for (const [name, attr] of Object.entries(schemas[uid].attributes)) {
        if (!scalarTypes.has(attr.type)) continue;
        if (attr.private === true) continue;
        const value = row[snake(name)];
        if (value === null) result[name] = null;
        else if (attr.type === 'json') result[name] = JSON.parse(value);
        else if (attr.type === 'boolean') {
          if (![0, 1].includes(value)) throw new Error(`schema incompatible boolean: ${uid}.${name}`);
          result[name] = value === 1;
        } else result[name] = attr.type === 'datetime' ? dateTime(value) : value;
      }
      return result;
    }
    function project(uid, row) {
      const out = scalarRecord(uid, row);
      for (const [name, attr] of Object.entries(schemas[uid].attributes)) {
        if (attr.type === 'relation') {
          const r = relationSpec(uid, name, attr);
          const links = db.prepare(`SELECT ${quote(r.to)} AS target FROM ${quote(r.table)} WHERE ${quote(r.from)}=? ORDER BY ${r.order ? `${quote(r.order)},` : ''}${quote(r.to)}`).all(row.id);
          if (attr.target === 'api::site-document.site-document') {
            const allowedPlacement = (uid === 'organization.section' && name === 'documents') ||
              (uid === 'api::page.page' && name === 'privacy_previous_edition');
            if (!allowedPlacement && links.length > 0) throw new Error(`managed document relation is unsupported: ${uid}.${name}`);
            const relatedDocuments = links.map((link) => {
              const document = managedDocuments.get(link.target);
              if (!document) throw new Error(`managed document has no verified active version: ${uid}.${name}`);
              if (document.purpose === 'payment_offer_signed') {
                throw new Error('signed payment offer cannot be placed outside the payment form');
              }
              if (uid === 'api::page.page' && document.purpose !== 'general') {
                throw new Error('previous privacy edition requires a general-purpose document');
              }
              return { title: document.title, url: document.url };
            });
            out[name] = cardinality(relatedDocuments, attr.relation.endsWith('Many'), `${uid}.${name}`);
            continue;
          }
          if (PRIVATE_RELATION_TYPES.some((type) => attr.target === `api::${type}.${type}`) && links.length > 0) {
            throw new Error(`managed document relation is active: ${uid}.${name}; private-file projection is unsupported`);
          }
          const teacherRelation = (uid === 'api::schedule-entry.schedule-entry' || uid === 'api::seminar.seminar') &&
            name === 'teachers' && attr.target === 'api::teacher.teacher';
          const seenTeacherDocumentIds = new Set();
          const related = links.flatMap((link) => {
            const target = rows.get(attr.target).get(link.target);
            if (!target) throw new Error(`broken relation: ${uid}.${name}#${link.target}`);
            // A draft relation is not published content. Do not silently substitute its draft fields.
            let resolved = published(attr.target, target) ? target : null;
            if (teacherRelation) {
              const documentId = target.document_id;
              resolved = documentId ? publishedTeachersByDocument.get(documentId) ?? null : null;
            }
            if (resolved && teacherRelation) {
              if (seenTeacherDocumentIds.has(resolved.document_id)) return [];
              seenTeacherDocumentIds.add(resolved.document_id);
            }
            return resolved ? [scalarRecord(attr.target, resolved)] : [];
          });
          out[name] = cardinality(related, attr.relation.endsWith('Many'), `${uid}.${name}`);
        } else if (attr.type === 'media') {
          const links = db.prepare('SELECT file_id FROM files_related_mph WHERE related_id=? AND related_type=? AND field=? ORDER BY "order", file_id').all(row.id, uid, name);
          const related = links.map(({ file_id }) => {
            const media = db.prepare('SELECT id, document_id AS documentId, url, alternative_text AS alternativeText FROM files WHERE id=?').get(file_id);
            if (!media || typeof media.url !== 'string' || !media.url.startsWith('/uploads/')) throw new Error(`broken or nonlocal media: ${uid}.${name}#${file_id}`);
            return { ...media };
          });
          out[name] = cardinality(related, attr.multiple, `${uid}.${name}`);
        } else if (attr.type === 'component') {
          const links = db.prepare(`SELECT cmp_id, component_type FROM ${quote(`${schemas[uid].collectionName}_cmps`)} WHERE entity_id=? AND field=? ORDER BY "order", cmp_id`).all(row.id, name);
          const related = links.map((link) => {
            if (link.component_type !== attr.component) throw new Error(`schema incompatible component: ${uid}.${name}`);
            const component = rows.get(attr.component).get(link.cmp_id);
            if (!component) throw new Error(`broken component: ${uid}.${name}#${link.cmp_id}`);
            return project(attr.component, component);
          });
          out[name] = cardinality(related, attr.repeatable, `${uid}.${name}`);
        }
      }
      if (uid === 'api::page.page' && row.slug === 'svedeniya-ob-obrazovatelnoy-organizatsii') {
        // The private history is never projected. Its nonempty, server-maintained array only
        // tells the producer that an empty component list is an intentional managed state.
        let history = row.organization_anchor_history;
        if (typeof history === 'string') {
          try { history = JSON.parse(history); } catch { throw new Error('schema incompatible: invalid page organization history'); }
        }
        out.__captureOrganizationSectionsInitialized = Array.isArray(history) && history.length > 0 && history.every((item) => typeof item === 'string');
      }
      return out;
    }
    const collections = {};
    for (const name of TYPES) {
      const uid = `api::${name}.${name}`;
      const publicRows = [...rows.get(uid).values()].filter((r) => published(uid, r));
      if (new Set(publicRows.map((r) => r.document_id)).size !== publicRows.length) throw new Error(`schema incompatible: duplicate published document in ${uid}`);
      collections[schemas[uid].info.pluralName] = publicRows.map((r) => project(uid, r));
    }
    // Includes actual SQLite DDL as well as the expected CMS contract.
    const ddl = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const schemaDigest = createHash('sha256').update(JSON.stringify({ schemas, ddl })).digest('hex');
    return { collections, schemaDigest, managedPdfs, managedLegacyAliases: [...managedLegacyAliases].sort(),
      managedSignedOfferAliases: [...managedSignedOfferAliases].sort() };
  } finally { db.close(); }
}
function cardinality(rows, multiple, where) {
  if (!multiple && rows.length > 1) throw new Error(`schema incompatible cardinality: ${where}`);
  return multiple ? rows : (rows[0] ?? null);
}
function dateTime(value) {
  if (value === null) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error('schema incompatible datetime');
  return date.toISOString();
}
