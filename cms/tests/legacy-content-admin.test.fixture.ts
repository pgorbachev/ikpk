// Recreate the legacy role on disposable databases for transition-compatibility tests.
import { authorizableFields } from '../src/seminar-management/content-admin-role.ts';

const CONTENT_TYPES = [
  'api::seminar.seminar',
  'api::schedule-entry.schedule-entry',
  'api::course-group.course-group',
  'api::teacher.teacher',
];

const WRITE_TYPES = new Set(['api::seminar.seminar', 'api::schedule-entry.schedule-entry']);

function permissions(strapi) {
  const rows = [];
  for (const subject of CONTENT_TYPES) {
    const fields = authorizableFields(strapi.contentType(subject), strapi.components);
    const withFields = () => ({ fields: [...fields] });
    rows.push({ action: 'plugin::content-manager.explorer.read', subject, properties: withFields() });
    if (!WRITE_TYPES.has(subject)) continue;
    rows.push({ action: 'plugin::content-manager.explorer.create', subject, properties: withFields() });
    rows.push({ action: 'plugin::content-manager.explorer.update', subject, properties: withFields() });
    rows.push({ action: 'plugin::content-manager.explorer.publish', subject });
  }
  rows.push({ action: 'plugin::upload.read' });
  rows.push({ action: 'plugin::upload.assets.create' });
  rows.push({ action: 'plugin::upload.assets.update' });
  rows.push({ action: 'plugin::upload.assets.download' });
  rows.push({ action: 'plugin::upload.assets.copy-link' });
  return rows;
}

export async function seedLegacyContentAdmin(strapi) {
  const roleService = strapi.service('admin::role');
  const role = await roleService.create({ name: 'Администратор контента', code: 'content-admin' });
  await roleService.assignPermissions(role.id, permissions(strapi));
  return role;
}
