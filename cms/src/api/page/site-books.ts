import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BOOK_PAGE_SLUG, checkBookIntroduction, checkBookSellerDetails } from '../../lib/book-seller';

type PageRow = {
  id: number;
  document_id: string;
  slug: string;
  legacy_id: string;
  body: string | null;
  seller_name?: string | null;
  seller_inn?: string | null;
  seller_ogrnip?: string | null;
  title?: string | null;
  published_at: string | null;
  updated_at: string | number | Date | null;
  center_phone?: string | null;
  manager_phone?: string | null;
  seo?: { seo_title?: string | null; seo_description?: string | null; noindex?: boolean | null; og_image?: { id?: number } | null } | null;
};

function version(draft: PageRow, published: PageRow) {
  const time = (value: PageRow['updated_at']) => value instanceof Date ? value.getTime()
    : Number.isFinite(Number(value)) ? Number(value) : new Date(value ?? 0).getTime();
  const revision = createHash('sha256').update(JSON.stringify([
    draft.id, time(draft.updated_at), draft.body, draft.seller_name, draft.seller_inn, draft.seller_ogrnip,
    published.id, time(published.updated_at), published.body, published.seller_name, published.seller_inn, published.seller_ogrnip,
  ])).digest('hex');
  return {
    draft: draft.body ?? '',
    published: published.body ?? '',
    draftSeller: { name: draft.seller_name ?? '', inn: draft.seller_inn ?? '', ogrnip: draft.seller_ogrnip ?? '' },
    publishedSeller: { name: published.seller_name ?? '', inn: published.seller_inn ?? '', ogrnip: published.seller_ogrnip ?? '' },
    revision,
  };
}

async function hasOtherDraftChanges(strapi, draft: PageRow, published: PageRow, changes: Record<string, unknown> = {}) {
  const rows = await strapi.db.query('api::page.page').findMany({
    where: { id: { $in: [draft.id, published.id] } },
    select: ['title', 'slug', 'legacy_id', 'center_phone', 'manager_phone', 'seller_name', 'seller_inn', 'seller_ogrnip'],
    populate: { seo: { populate: { og_image: { select: ['id'] } } } },
  });
  const normalize = (row) => ({
    title: row.title,
    slug: row.slug,
    legacy_id: row.legacy_id,
    center_phone: row.center_phone,
    manager_phone: row.manager_phone,
    seller_name: row.seller_name,
    seller_inn: row.seller_inn,
    seller_ogrnip: row.seller_ogrnip,
    seo: row.seo ? {
      seo_title: row.seo.seo_title,
      seo_description: row.seo.seo_description,
      noindex: row.seo.noindex,
      og_image: row.seo.og_image?.id ?? null,
    } : null,
  });
  const byId = new Map<number, PageRow>(rows.map((row) => [row.id, row as PageRow]));
  const nextDraft = { ...(byId.get(draft.id) ?? {}), ...changes };
  const nextPublished = { ...(byId.get(published.id) ?? {}), ...changes };
  return !isDeepStrictEqual(normalize(nextDraft), normalize(nextPublished));
}

async function actorMayEdit(strapi, user) {
  if (!user?.id) return false;
  const stored = await strapi.db.query('admin::user').findOne({
    where: { id: user.id },
    populate: ['roles'],
  });
  return (stored?.roles ?? []).some(({ code }) => ['strapi-editor', 'content-admin', 'strapi-super-admin'].includes(code));
}

export function registerSiteBooks(strapi) {
  const routes = strapi.admin?.routes?.admin?.routes;
  if (!Array.isArray(routes)) return;
  for (const [method, path, action] of [
    ['GET', '/site-books', 'read'],
    ['PUT', '/site-books/draft', 'save'],
    ['POST', '/site-books/publish', 'publish'],
  ]) {
    routes.push({
      method, path,
      config: { policies: ['admin::isAuthenticatedAdmin'] },
      handler: async (ctx) => {
        if (!(await actorMayEdit(strapi, ctx.state.user))) return ctx.forbidden('Недостаточно прав для изменения вводного текста книг.');
        if (Object.keys(ctx.query ?? {}).length) return ctx.badRequest('Страницу книг выбирает сервер.');
        const body = action === 'read' ? {} : ctx.request.body;
        const allowed = new Set(['body', 'seller_name', 'seller_inn', 'seller_ogrnip']);
        if (!body || typeof body !== 'object' || Array.isArray(body)
            || Object.keys(body).some((key) => !allowed.has(key))
            || (action !== 'read' && Object.keys(body).length === 0)) {
          return ctx.badRequest('Можно передать только вводный текст и реквизиты продавца страницы книг.');
        }
        const owns = (field: string) => Object.prototype.hasOwnProperty.call(body, field);
        const error = action === 'read' ? null : owns('body') ? checkBookIntroduction(body.body) : null;
        if (error) return ctx.badRequest(error);
        const sellerFields = ['seller_name', 'seller_inn', 'seller_ogrnip'];
        if (action !== 'read' && sellerFields.some(owns)) {
          if (!sellerFields.every(owns)) return ctx.badRequest('Передайте все три поля продавца.');
          const sellerError = checkBookSellerDetails(body.seller_name, body.seller_inn, body.seller_ogrnip);
          if (sellerError) return ctx.badRequest(sellerError);
        }
        try {
          await strapi.db.transaction(async ({ trx }) => {
            const query = trx('pages').select('id', 'document_id', 'slug', 'legacy_id', 'body', 'seller_name', 'seller_inn', 'seller_ogrnip', 'published_at', 'updated_at')
              .where('slug', BOOK_PAGE_SLUG).orWhere('legacy_id', BOOK_PAGE_SLUG).orderBy('id');
            const rows: PageRow[] = await (action === 'read' ? query : query.forUpdate());
            const draft = rows.find((row) => row.published_at === null);
            const published = rows.find((row) => row.published_at !== null);
            if (rows.length !== 2 || !draft || !published || !draft.document_id
                || draft.document_id !== published.document_id
                || rows.some((row) => row.slug !== BOOK_PAGE_SLUG || row.legacy_id !== BOOK_PAGE_SLUG)) {
              return ctx.conflict('Для страницы книг нужны одна опубликованная версия и один черновик одной Page.');
            }
            const current = version(draft, published);
            if (action === 'read') {
              ctx.body = current;
              return;
            }
            if (ctx.get('If-Match') !== `"${current.revision}"`) {
              return ctx.conflict('Текст уже изменился. Загрузите актуальные значения и повторите правку.');
            }
            const changes = Object.fromEntries(['body', ...sellerFields]
              .filter(owns)
              .map((field) => [field, body[field]]));
            if (action === 'publish') {
              for (const field of sellerFields) {
                if (!owns(field) && draft[field] !== published[field]) changes[field] = draft[field];
              }
            }
            const next = { ...draft, ...changes };
            if (action === 'publish' && sellerFields.some((field) => next[field] != null)) {
              const sellerError = checkBookSellerDetails(next.seller_name, next.seller_inn, next.seller_ogrnip);
              if (sellerError) return ctx.badRequest(sellerError);
            }
            const pending = action === 'publish'
              ? await hasOtherDraftChanges(strapi, draft, published, changes)
              : false;
            const previousPublication = new Date(published.updated_at ?? 0).getTime();
            const now = Math.max(Date.now(), previousPublication + 1);
            const publishedTime = action === 'publish' ? new Date(now) : published.updated_at;
            const draftTime = action === 'publish'
              ? new Date(pending ? Math.max(now, new Date(publishedTime).getTime() + 1) : now)
              : new Date(Math.max(now, new Date(draft.updated_at ?? 0).getTime() + 1));
            if (action === 'publish') await trx('pages').where({ id: published.id }).update({ ...changes, updated_at: publishedTime, updated_by_id: ctx.state.user.id });
            await trx('pages').where({ id: draft.id }).update({ ...changes, updated_at: draftTime, updated_by_id: ctx.state.user.id });
            ctx.body = version({ ...draft, ...changes, updated_at: draftTime }, {
              ...published, ...(action === 'publish' ? { ...changes, updated_at: publishedTime } : {}),
            });
          });
        } catch (cause) {
          if (String(cause?.code).startsWith('SQLITE_BUSY')) return ctx.conflict('Текст сейчас меняется. Загрузите актуальные значения и повторите правку.');
          throw cause;
        }
      },
    });
  }
}
