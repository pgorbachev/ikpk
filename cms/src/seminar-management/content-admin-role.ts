import { contentTypes as contentTypeUtils } from '@strapi/utils';

const ROLE_CODE = 'content-admin';

export function authorizableFields(model, components, prefix = '') {
  const hidden = new Set(contentTypeUtils.getNonVisibleAttributes(model));
  const fields = [];
  const attributes = model.attributes ?? {};
  for (const name of Object.keys(attributes)) {
    const attribute = attributes[name];
    if (hidden.has(name) || name === 'legacy_id' || name === 'content_format' || name === 'content_section_anchors') continue;
    const path = prefix ? `${prefix}.${name}` : name;
    if (attribute.type === 'component') {
      const children = authorizableFields(components[attribute.component], components, path);
      fields.push(...(children.length ? children : [path]));
      continue;
    }
    fields.push(path);
  }
  return fields;
}

// Explicit data migration: do not broaden customized roles on ordinary startup.
// Knex's transaction is supplied by Strapi, while tests provide a transactional mock.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function migrateContentAdminSchemaPermissions(strapi, { onApplied, additions: only }: { onApplied?: (trx: any, result: { updatedRows: number }) => Promise<void> | void; additions?: Record<string, string[]> } = {}) {
  if (onApplied !== undefined && typeof onApplied !== 'function') throw new Error('onApplied must be a function');
  const additions = only ?? {
    'api::seminar.seminar': [
      'duration', 'audience', 'documents.document_type_unspecified', 'documents.issuer_unknown', 'documents.completion_scope', 'documents.completion_cycle_name', 'documents.completion_required', 'documents.completion_after_seminar_number', 'documents.other_seminar_href', 'documents.other_seminar_label',
      'documents.signed_by', 'documents.qualification_topic', 'documents.hours_mode', 'documents.hours_may_vary', 'documents.regulation_url', 'documents.regulation_issuer', 'documents.document_on_template', 'documents.includes_completed_level',
      'documents.registry.name', 'documents.registry.international', 'documents.registry.subject', 'documents.registry.url', 'documents.registry.basis',
      'training_registries.name', 'training_registries.international', 'training_registries.subject', 'training_registries.url', 'training_registries.basis',
      'nmo.status', 'nmo.audience', 'nmo.awarded_for', 'nmo.completion_required', 'nmo.purpose', 'nmo.url', 'documents_owner_verified',
    ],
    'api::schedule-entry.schedule-entry': ['isOnline'],
    'api::course-group.course-group': ['editor_label'],
  };
  const role = await strapi.service('admin::role').findOne({ code: ROLE_CODE });
  return strapi.db.transaction(async ({ trx }) => {
    let updatedRows = 0;
    const query = strapi.db.query('admin::permission');
    const rows = role ? await query.findMany({ where: { role: { id: role.id } } }) : [];
    for (const row of rows) {
      const available = additions[row.subject];
      if (!available || !['read', 'create', 'update'].some((verb) => row.action === `plugin::content-manager.explorer.${verb}`)) continue;
      const fields = row.properties?.fields;
      if (!Array.isArray(fields)) continue;
      const modelFields = authorizableFields(strapi.contentType(row.subject), strapi.components);
      const newFields = available.filter((field) => modelFields.includes(field) && !fields.includes(field));
      if (newFields.length === 0) continue;
      const baseline = modelFields.filter((name) => !available.includes(name));
      if (!baseline.every((name) => fields.includes(name))) continue;
      await query.update({ where: { id: row.id }, data: { properties: { ...row.properties, fields: [...fields, ...newFields] } } });
      updatedRows++;
    }
    const result = { updatedRows };
    await onApplied?.(trx, result);
    return result;
  });
}
