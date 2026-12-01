/* eslint-disable @typescript-eslint/no-explicit-any -- Strapi's dynamically registered admin routes are not typed. */
import { createReadStream } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { UPLOAD_SIZE_LIMIT_BYTES } from '../../../config/plugins';
import { PrivatePdfInputError, removePrivatePdf, storePrivatePdf } from './private-files';

const DOCUMENT_UID = 'api::site-document.site-document';
const VERSION_UID = 'api::site-document-version.site-document-version';
const EDITOR_ROLES = new Set(['strapi-editor', 'content-admin', 'strapi-super-admin']);
const PURPOSES = new Set(['payment_offer_signed', 'organization_offer_unsigned', 'general']);
function privateRoot(strapi: any): string {
  const filename = strapi.config.get('database.connection.connection.filename');
  const directory = process.env.IKPK_PRIVATE_DOCUMENTS_ROOT ||
    (typeof filename === 'string' && isAbsolute(filename) ? join(dirname(filename), 'private-documents') : '');
  const publicDir = strapi.dirs?.static?.public;
  if (!directory || !isAbsolute(directory) || typeof publicDir !== 'string') return '';
  const fromPublic = relative(publicDir, directory);
  return fromPublic === '..' || fromPublic.startsWith('../') ? directory : '';
}

type Row = Record<string, any>;

const mutationTails = new Map<string, Promise<void>>();

async function withMutationLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = mutationTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  mutationTails.set(key, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (mutationTails.get(key) === current) mutationTails.delete(key);
  }
}

async function actorMayEdit(strapi: any, user: Row | undefined): Promise<boolean> {
  if (!user?.id) return false;
  const stored = await strapi.db.query('admin::user').findOne({ where: { id: user.id }, populate: ['roles'] });
  return (stored?.roles ?? []).some((role: Row) => EDITOR_ROLES.has(role.code));
}

function versionPayload(version: Row | null | undefined) {
  if (!version) return null;
  return {
    id: version.id,
    versionNumber: version.version_number,
    sha256: version.sha256,
    originalName: version.original_name,
    mimeType: version.mime_type,
    fileSize: Number(version.file_size),
  };
}

function documentPayload(document: Row) {
  const activeId = typeof document.active_version === 'object' ? document.active_version?.id : document.active_version;
  return {
    id: document.id,
    name: document.name,
    purpose: document.purpose,
    description: document.description ?? '',
    activeVersion: activeId ?? null,
    versions: (document.versions ?? []).sort((a: Row, b: Row) => a.version_number - b.version_number).map(versionPayload),
  };
}

function rejectUnknown(body: Row, allowed: string[]) {
  return Object.keys(body).some((key) => !allowed.includes(key));
}

function route(strapi: any, method: string, path: string, handler: (ctx: any) => Promise<void>) {
  strapi.admin?.routes?.admin?.routes?.push({
    method,
    path,
    config: { policies: ['admin::isAuthenticatedAdmin'] },
    handler: async (ctx: any) => {
      if (!(await actorMayEdit(strapi, ctx.state.user))) return ctx.forbidden('Недостаточно прав для управления документами организации.');
      return handler(ctx);
    },
  });
}

export function registerSiteDocumentsAdmin(strapi: any) {
  const routes = strapi.admin?.routes?.admin?.routes;
  if (!Array.isArray(routes)) return;

  route(strapi, 'GET', '/site-documents', async (ctx) => {
    if (Object.keys(ctx.query ?? {}).length) return ctx.badRequest('Список документов не принимает параметры.');
    const documents = await strapi.db.query(DOCUMENT_UID).findMany({
      populate: ['versions', 'active_version'],
      orderBy: { id: 'asc' },
    });
    ctx.body = { documents: documents.map(documentPayload) };
  });

  route(strapi, 'POST', '/site-documents', async (ctx) => {
    const body = ctx.request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || rejectUnknown(body, ['name', 'purpose', 'description', 'confirmPurpose'])
        || typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200
        || !PURPOSES.has(body.purpose)
        || (body.description !== undefined && (typeof body.description !== 'string' || body.description.length > 5000))
        || (body.purpose !== 'general' && body.confirmPurpose !== true)
        || (body.confirmPurpose !== undefined && body.confirmPurpose !== true)) {
      return ctx.badRequest('Укажите название, назначение документа и подтверждение для подписанного или неподписанного предложения.');
    }
    const created = await withMutationLock<Row | null>('site-document-publication', () => strapi.db.transaction(async () => {
      if (body.purpose !== 'general' && await strapi.db.query(DOCUMENT_UID).findOne({
        where: { purpose: body.purpose }, select: ['id'],
      })) return null;
      return strapi.db.query(DOCUMENT_UID).create({ data: {
        name: body.name.trim(), purpose: body.purpose,
        description: typeof body.description === 'string' ? body.description.trim() : null,
      } });
    }));
    if (!created) return ctx.conflict('Карточка оферты уже существует. Загрузите новую версию в неё.');
    ctx.status = 201;
    ctx.body = { document: documentPayload({ ...created, versions: [], active_version: null }) };
  });

  route(strapi, 'POST', '/site-documents/:documentId/versions', async (ctx) => {
    if (Object.keys(ctx.query ?? {}).length || !/^\d+$/.test(String(ctx.params.documentId))) return ctx.badRequest('Некорректный адрес документа.');
    const document = await strapi.db.query(DOCUMENT_UID).findOne({ where: { id: Number(ctx.params.documentId) } });
    if (!document) return ctx.notFound('Документ не найден.');
    const field = ctx.request.files?.file;
    const upload = Array.isArray(field) ? null : field;
    const fileName = typeof upload?.originalFilename === 'string' ? basename(upload.originalFilename) : '';
    if (!upload || typeof upload.filepath !== 'string' || !fileName || fileName.length > 255
        || !fileName.toLocaleLowerCase('en-US').endsWith('.pdf')
        || upload.mimetype !== 'application/pdf' || Number(upload.size) < 5
        || Number(upload.size) > UPLOAD_SIZE_LIMIT_BYTES) {
      return ctx.badRequest('Загрузите один PDF-файл допустимого размера.');
    }
    const vault = privateRoot(strapi);
    if (!vault) return ctx.internalServerError('Не настроено приватное хранилище документов.');

    let stored: Awaited<ReturnType<typeof storePrivatePdf>> | undefined;
    try {
      stored = await storePrivatePdf({ directory: vault, source: createReadStream(upload.filepath), maxBytes: UPLOAD_SIZE_LIMIT_BYTES });
    } catch (error) {
      if (error instanceof PrivatePdfInputError) return ctx.badRequest('Файл должен быть непустым PDF допустимого размера.');
      throw error;
    }
    try {
      const version = await withMutationLock(`versions:${document.id}`, () => strapi.db.transaction(async () => {
        const existing = await strapi.db.query(VERSION_UID).findMany({
          where: { document: { id: document.id } }, select: ['version_number'], orderBy: { version_number: 'desc' }, limit: 1,
        });
        return strapi.db.query(VERSION_UID).create({ data: {
          document: document.id,
          version_number: (existing[0]?.version_number ?? 0) + 1,
          sha256: stored!.sha256,
          storage_key: stored!.storageKey,
          original_name: fileName,
          mime_type: 'application/pdf',
          file_size: stored!.fileSize,
        } });
      }));
      ctx.status = 201;
      ctx.body = { version: versionPayload(version) };
    } catch (error) {
      if (stored) {
        try {
          await removePrivatePdf(vault, stored.storageKey);
        } catch (cleanupError) {
          strapi.log.error('Не удалось удалить незарегистрированный приватный PDF после ошибки записи метаданных.', cleanupError);
        }
      }
      throw error;
    }
  });

  route(strapi, 'POST', '/site-documents/:documentId/versions/:versionId/publish', async (ctx) => {
    if (Object.keys(ctx.query ?? {}).length || !/^\d+$/.test(String(ctx.params.documentId)) || !/^\d+$/.test(String(ctx.params.versionId))) {
      return ctx.badRequest('Некорректный адрес версии документа.');
    }
    const body = ctx.request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || rejectUnknown(body, ['confirmPurpose'])) return ctx.badRequest('Некорректное подтверждение публикации.');
    const result: Row = await withMutationLock('site-document-publication', () => strapi.db.transaction(async () => {
      const document = await strapi.db.query(DOCUMENT_UID).findOne({ where: { id: Number(ctx.params.documentId) }, populate: ['active_version'] });
      if (!document) return { ok: false as const, status: 'notFound' as const, message: 'Документ не найден.' };
      if (document.purpose !== 'general' && body.confirmPurpose !== true) {
        return { ok: false as const, status: 'badRequest' as const, message: 'Подтвердите назначение версии перед публикацией.' };
      }
      const version = await strapi.db.query(VERSION_UID).findOne({ where: { id: Number(ctx.params.versionId) }, populate: ['document'] });
      const versionDocumentId = typeof version?.document === 'object' ? version.document?.id : version?.document;
      if (!version || versionDocumentId !== document.id) {
        return { ok: false as const, status: 'notFound' as const, message: 'Версия этого документа не найдена.' };
      }
      const activeVersion = typeof document.active_version === 'object' ? document.active_version : null;
      if (activeVersion && version.version_number < activeVersion.version_number) {
        return { ok: false as const, status: 'badRequest' as const, message: 'Нельзя повторно опубликовать предыдущую версию документа.' };
      }
      if (document.purpose === 'payment_offer_signed') {
        const peers = await strapi.db.query(DOCUMENT_UID).findMany({
          where: { id: { $ne: document.id } }, populate: ['active_version'],
        });
        if (peers.some((peer: Row) => peer.purpose === 'payment_offer_signed' && peer.active_version)) {
          return { ok: false as const, status: 'conflict' as const, message: 'Уже есть действующая оферта для оплаты. Загрузите версию в её карточку.' };
        }
        if (peers.some((peer: Row) => peer.active_version?.sha256 === version.sha256)) {
          return { ok: false as const, status: 'badRequest' as const, message: 'Этот PDF уже опубликован как другой документ.' };
        }
      } else {
        const signedVersions = await strapi.db.query(VERSION_UID).findMany({
          where: { sha256: version.sha256, document: { purpose: 'payment_offer_signed' } },
          select: ['version_number'], populate: { document: { populate: ['active_version'] } },
        });
        if (signedVersions.some((signed: Row) => signed.document?.active_version
          && signed.version_number <= signed.document.active_version.version_number)) {
          return { ok: false as const, status: 'badRequest' as const, message: 'PDF подписанной оферты можно использовать только в форме оплаты.' };
        }
      }
      const updated = await strapi.db.query(DOCUMENT_UID).update({ where: { id: document.id }, data: { active_version: version.id } });
      return { ok: true as const, document: documentPayload({ ...updated, active_version: version.id, versions: [] }) };
    }));
    if (!result.ok) return ctx[result.status](result.message);
    ctx.body = { document: result.document };
  });
}
