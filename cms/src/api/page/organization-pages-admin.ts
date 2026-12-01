/* eslint-disable @typescript-eslint/no-explicit-any -- Strapi's dynamically registered admin routes are not typed. */
import { createHash } from 'node:crypto';

const PAGE_UID = 'api::page.page';
const DOCUMENT_UID = 'api::site-document.site-document';
const EDITOR_ROLES = new Set(['strapi-editor', 'content-admin', 'strapi-super-admin']);
const ORGANIZATION_SLUG = 'svedeniya-ob-obrazovatelnoy-organizatsii';
const PRIVACY_SLUG = 'politika-konfidencialnosti';
const PAGE_SLUGS = [ORGANIZATION_SLUG, PRIVACY_SLUG] as const;
const PAGE_LABELS = new Map([
  [ORGANIZATION_SLUG, 'Сведения об образовательной организации'],
  [PRIVACY_SLUG, 'Политика конфиденциальности'],
]);
const ALLOWED_KINDS = new Set(['content', 'basic', 'education', 'pedagogical_staff']);
const MAX_BODY_LENGTH = 250_000;

type Row = Record<string, any>;
const owns = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

async function actorMayEdit(strapi: any, user: Row | undefined): Promise<boolean> {
  if (!user?.id) return false;
  const stored = await strapi.db.query('admin::user').findOne({ where: { id: user.id }, populate: ['roles'] });
  return (stored?.roles ?? []).some((role: Row) => EDITOR_ROLES.has(role.code));
}

function htmlToText(value: unknown): string {
  if (typeof value !== 'string') return '';
  const entities: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»',
    mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©',
  };
  return value
    .replace(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_all, double, single, label) => `[${label.replace(/<[^>]*>/g, '')}](${double ?? single})`)
    .replace(/<h2\b[^>]*>/gi, '\n# ').replace(/<h3\b[^>]*>/gi, '\n## ')
    .replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**')
    .replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, '*$1*')
    .replace(/<li\b[^>]*>/gi, '\n- ').replace(/<\/(?:p|h[2-6]|li|div|blockquote|ul|ol)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
      if (entity.startsWith('#x') || entity.startsWith('#')) {
        const point = Number.parseInt(entity.startsWith('#x') ? entity.slice(2) : entity.slice(1), entity.startsWith('#x') ? 16 : 10);
        return Number.isInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
      }
      return entities[entity.toLowerCase()] ?? match;
    })
    .replace(/[\t\r ]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function safeHref(raw: string): string | null {
  const href = raw.trim();
  if (!href || href.startsWith('//') || [...href].some((character) => character.charCodeAt(0) <= 0x20 || character.charCodeAt(0) === 0x7f)) return null;
  if (href.startsWith('/') || /^(?:https?:|mailto:|tel:)/i.test(href)) return href;
  return null;
}

function textToHtml(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_BODY_LENGTH) return null;
  if ([...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f;
  })) return null;
  const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const inline = (text: string) => escape(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (match, label, escapedHref) => {
    const hrefText = escapedHref.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    const href = safeHref(hrefText);
    if (!href) return match;
    const external = /^https?:/i.test(href);
    return `<a href="${escape(href)}"${external ? ' rel="noopener noreferrer"' : ''}>${label}</a>`;
  });
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  const output: string[] = [];
  let list: string[] = [];
  const flushList = () => {
    if (list.length) output.push(`<ul>${list.map((item) => `<li>${inline(item)}</li>`).join('')}</ul>`);
    list = [];
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const bullet = line.match(/^[-*]\s+(.+)$/);
    if (bullet) { list.push(bullet[1]); continue; }
    flushList();
    if (!line) continue;
    if (line.startsWith('## ')) output.push(`<h3>${inline(line.slice(3))}</h3>`);
    else if (line.startsWith('# ')) output.push(`<h2>${inline(line.slice(2))}</h2>`);
    else output.push(`<p>${inline(line)}</p>`);
  }
  flushList();
  return output.join('\n');
}

function relationId(value: unknown): number | null {
  const id = typeof value === 'object' && value !== null ? (value as Row).id : value;
  return Number.isInteger(Number(id)) && Number(id) > 0 ? Number(id) : null;
}

function pagePopulate() {
  return {
    seo: { populate: ['og_image'] },
    organization_sections: { populate: { details: true, programs: true, documents: true } },
    privacy_previous_edition: true,
  };
}

async function versionsFor(strapi: any, slug: string) {
  const pages = strapi.documents(PAGE_UID);
  const [drafts, published] = await Promise.all([
    pages.findMany({ status: 'draft', filters: { slug: { $eq: slug } }, populate: pagePopulate() }),
    pages.findMany({ status: 'published', filters: { slug: { $eq: slug } }, populate: pagePopulate() }),
  ]);
  if (drafts.length !== 1 || published.length !== 1 || drafts[0].documentId !== published[0].documentId) return null;
  return { draft: drafts[0], published: published[0] };
}

function sectionPayload(section: Row) {
  const documents = Array.isArray(section.documents) ? section.documents : [];
  return {
    id: section.id,
    anchor: section.anchor ?? '',
    legacyAnchor: section.legacy_anchor ?? '',
    title: section.title ?? '',
    visible: section.visible !== false,
    kind: section.kind ?? 'content',
    bodyText: htmlToText(section.body),
    details: (section.details ?? []).map((detail: Row) => ({
      label: detail.label ?? '', valueText: htmlToText(detail.value), phoneSource: detail.phone_source ?? '',
    })),
    programs: (section.programs ?? []).map((program: Row) => ({
      name: program.name ?? '', duration: program.duration ?? '', format: program.format ?? '',
    })),
    documentIds: documents.map((document: Row) => relationId(document)).filter(Boolean),
    documents: documents.map((document: Row) => ({ id: document.id, name: document.name, purpose: document.purpose })),
  };
}

function pagePayload(page: Row, published: Row, revision: string) {
  const seo = page.seo ?? {};
  const publishedSeo = published.seo ?? {};
  return {
    slug: page.slug,
    label: PAGE_LABELS.get(page.slug) ?? page.slug,
    title: page.title ?? '',
    bodyText: htmlToText(page.body),
    seo: { title: seo.seo_title ?? '', description: seo.seo_description ?? '' },
    publishedTitle: published.title ?? '',
    publishedBodyText: htmlToText(published.body),
    publishedSeo: { title: publishedSeo.seo_title ?? '', description: publishedSeo.seo_description ?? '' },
    sections: page.slug === ORGANIZATION_SLUG ? (page.organization_sections ?? []).map(sectionPayload) : [],
    privacyPreviousEditionId: relationId(page.privacy_previous_edition),
    showPrivacyPreviousEdition: page.show_privacy_previous_edition !== false,
    revision,
  };
}

function stablePage(page: Row) {
  return {
    id: page.id, updatedAt: page.updatedAt, title: page.title, slug: page.slug, legacy_id: page.legacy_id,
    body: page.body, seo: page.seo, center_phone: page.center_phone, manager_phone: page.manager_phone,
    student_document_form_url: page.student_document_form_url, seller_name: page.seller_name,
    seller_inn: page.seller_inn, seller_ogrnip: page.seller_ogrnip,
    organization_anchor_history: page.organization_anchor_history,
    sections: (page.organization_sections ?? []).map((section: Row) => ({
      id: section.id, anchor: section.anchor, legacy_anchor: section.legacy_anchor, title: section.title,
      visible: section.visible, kind: section.kind, body: section.body, details: section.details, programs: section.programs,
      documents: (section.documents ?? []).map(relationId),
    })),
    privacyPreviousEdition: relationId(page.privacy_previous_edition),
    showPrivacyPreviousEdition: page.show_privacy_previous_edition,
  };
}

function revisionOf(draft: Row, published: Row): string {
  return createHash('sha256').update(JSON.stringify([stablePage(draft), stablePage(published)])).digest('hex');
}

function protectedDraftProjection(row: Row) {
  return [row.slug, row.legacy_id, row.center_phone, row.manager_phone, row.student_document_form_url,
    row.seller_name, row.seller_inn, row.seller_ogrnip];
}

async function loadPayload(strapi: any) {
  const pairs = await Promise.all(PAGE_SLUGS.map((slug) => versionsFor(strapi, slug)));
  if (pairs.some((pair) => !pair)) return null;
  const pages = pairs.map((pair: any) => pagePayload(pair.draft, pair.published, revisionOf(pair.draft, pair.published)));
  const documents = await strapi.db.query(DOCUMENT_UID).findMany({
    populate: ['active_version'], orderBy: { name: 'asc' },
  });
  const activeDocuments = documents.flatMap((document: Row) => {
    const versionId = relationId(document.active_version);
    if (!versionId || !document.name?.trim() || document.purpose === 'payment_offer_signed') return [];
    return [{ id: document.id, name: document.name, purpose: document.purpose, activeVersionId: versionId }];
  });
  return { pages, documents: activeDocuments };
}

function expectedRevision(ctx: any, current: string): boolean {
  return ctx.get('If-Match') === `"${current}"`;
}

function badPageBody(body: Row, slug: string): string | null {
  const allowed = slug === ORGANIZATION_SLUG
    ? ['title', 'bodyText', 'seo', 'sections']
    : ['title', 'bodyText', 'seo', 'privacyPreviousEditionId', 'showPrivacyPreviousEdition'];
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !allowed.includes(key)) || !Object.keys(body).length) {
    return 'Переданы неподдерживаемые поля страницы.';
  }
  if (owns(body, 'title') && (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 200)) return 'Заголовок должен содержать от 1 до 200 символов.';
  if (owns(body, 'bodyText') && (typeof body.bodyText !== 'string' || body.bodyText.length > MAX_BODY_LENGTH || textToHtml(body.bodyText) === null)) return 'Текст страницы содержит недопустимые данные или слишком длинный.';
  if (owns(body, 'seo')) {
    const seo = body.seo;
    if (!seo || typeof seo !== 'object' || Array.isArray(seo) || Object.keys(seo).some((key) => !['title', 'description'].includes(key))
        || (owns(seo, 'title') && (typeof seo.title !== 'string' || seo.title.length > 255))
        || (owns(seo, 'description') && (typeof seo.description !== 'string' || seo.description.length > 320))) return 'Проверьте поля поискового заголовка и описания.';
  }
  if (owns(body, 'showPrivacyPreviousEdition') && typeof body.showPrivacyPreviousEdition !== 'boolean') return 'Признак предыдущей редакции должен быть переключателем.';
  if (owns(body, 'privacyPreviousEditionId') && body.privacyPreviousEditionId !== null && !Number.isInteger(Number(body.privacyPreviousEditionId))) return 'Выберите PDF предыдущей редакции.';
  if (owns(body, 'sections')) {
    if (!Array.isArray(body.sections) || body.sections.length > 100) return 'Разделы должны быть списком не длиннее 100 строк.';
    for (const [index, section] of body.sections.entries()) {
      if (!section || typeof section !== 'object' || Array.isArray(section)
          || Object.keys(section).some((key) => !['id', 'anchor', 'legacyAnchor', 'title', 'visible', 'kind', 'bodyText', 'details', 'programs', 'documentIds'].includes(key))) return `Проверьте состав раздела №${index + 1}.`;
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(section.anchor ?? '') || typeof section.title !== 'string' || !section.title.trim() || section.title.length > 200
          || typeof section.visible !== 'boolean' || !ALLOWED_KINDS.has(section.kind)
          || typeof section.bodyText !== 'string' || section.bodyText.length > MAX_BODY_LENGTH || textToHtml(section.bodyText) === null) return `Проверьте заголовок, ключ, видимость и текст раздела №${index + 1}.`;
      if (section.id != null && !Number.isInteger(Number(section.id))) return `Некорректный идентификатор раздела №${index + 1}.`;
      if (!Array.isArray(section.details) || !Array.isArray(section.programs) || !Array.isArray(section.documentIds)) return `Таблицы и документы раздела №${index + 1} должны быть списками.`;
      if (section.details.some((detail: Row) => !detail || typeof detail.label !== 'string' || typeof detail.valueText !== 'string' || textToHtml(detail.valueText) === null || !['', 'center', 'center_and_manager'].includes(detail.phoneSource ?? ''))) return `Проверьте строки основных сведений раздела №${index + 1}.`;
      if (section.programs.some((program: Row) => !program || typeof program.name !== 'string' || !program.name.trim() || typeof program.duration !== 'string' || typeof program.format !== 'string')) return `Проверьте строки программ раздела №${index + 1}.`;
      if (section.documentIds.some((id: unknown) => !Number.isInteger(Number(id)))) return `Выберите действующие документы раздела №${index + 1}.`;
    }
  }
  return null;
}

function policyPublishError(bodyText: string, page: Row): string | null {
  const text = bodyText.replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;|&#xA0;/gi, ' ').replace(/\s+/g, ' ');
  if (text.replace(/\s/g, '').length < 2000 || !/персональн/i.test(text)) return 'Добавьте полный текст действующей политики и сведения о персональных данных.';
  const start = text.indexOf('1.1.4.');
  const end = text.indexOf('1.2.', start);
  const chat = start >= 0 && end > start ? text.slice(start, end) : '';
  if (!/(?<![а-яёa-z])чат/iu.test(text) || !/bitrix|битрикс/i.test(text)
      || !/(?:чат|платформа)[\s\S]{0,160}(?:при открытии страницы|при загрузке страницы)/i.test(chat)
      || !/метрик/i.test(text) || !/виджет|отзыв/i.test(text)
      || !text.includes('57020224') || !text.includes('39506315')) return 'Политика должна сохранять сведения о чате, получателе данных и обоих счётчиках. Проверьте разделы 1.1.4 и 1.4.';
  if (page.show_privacy_previous_edition !== false && !relationId(page.privacy_previous_edition)) return 'Выберите действующий PDF предыдущей редакции или отключите его показ.';
  return null;
}

function route(strapi: any, method: string, path: string, handler: (ctx: any) => Promise<void>) {
  strapi.admin?.routes?.admin?.routes?.push({
    method, path,
    config: { policies: ['admin::isAuthenticatedAdmin'] },
    handler: async (ctx: any) => {
      if (!(await actorMayEdit(strapi, ctx.state.user))) return ctx.forbidden('Недостаточно прав для изменения сведений и политики организации.');
      return handler(ctx);
    },
  });
}

export function registerOrganizationPagesAdmin(strapi: any) {
  if (!Array.isArray(strapi.admin?.routes?.admin?.routes)) return;
  route(strapi, 'GET', '/organization-pages', async (ctx) => {
    if (Object.keys(ctx.query ?? {}).length) return ctx.badRequest('Список страниц не принимает параметры.');
    const current = await loadPayload(strapi);
    if (!current) return ctx.conflict('Нужны черновик и опубликованная версия каждой из двух страниц.');
    ctx.body = current;
  });

  for (const slug of PAGE_SLUGS) {
    route(strapi, 'PUT', `/organization-pages/${slug}/draft`, async (ctx) => {
      if (Object.keys(ctx.query ?? {}).length) return ctx.badRequest('Страницу выбирает сервер.');
      const body = ctx.request.body;
      const bodyError = badPageBody(body, slug);
      if (bodyError) return ctx.badRequest(bodyError);
      try {
        let response: Row | null = null;
        await strapi.db.transaction(async ({ trx }: any) => {
          await trx('pages').where('slug', slug).forUpdate();
          const pair = await versionsFor(strapi, slug);
          if (!pair) { ctx.conflict('Не найдены черновик и опубликованная версия выбранной страницы.'); return; }
          const revision = revisionOf(pair.draft, pair.published);
          if (!expectedRevision(ctx, revision)) { ctx.conflict('Страница уже изменилась. Загрузите актуальные значения и повторите правку.'); return; }
          const data: Row = {};
          if (owns(body, 'title')) data.title = body.title.trim();
          if (owns(body, 'bodyText')) data.body = textToHtml(body.bodyText);
          if (owns(body, 'seo')) data.seo = {
            ...(pair.draft.seo?.id ? { id: pair.draft.seo.id } : {}),
            seo_title: body.seo.title ?? pair.draft.seo?.seo_title ?? '',
            seo_description: body.seo.description ?? pair.draft.seo?.seo_description ?? '',
            og_title: pair.draft.seo?.og_title ?? null,
            og_description: pair.draft.seo?.og_description ?? null,
            og_image: relationId(pair.draft.seo?.og_image),
            noindex: pair.draft.seo?.noindex ?? false,
          };
          if (slug === ORGANIZATION_SLUG && owns(body, 'sections')) {
            const existing = new Map<number, Row>((pair.draft.organization_sections ?? []).map((section: Row) => [Number(section.id), section] as [number, Row]));
            const sections = body.sections.map((section: Row) => {
              const old = section.id == null ? null : existing.get(Number(section.id));
              if (section.id != null && !old) throw new Error('В списке есть раздел, который не принадлежит этой странице.');
              if (old && (old.anchor !== section.anchor || (old.legacy_anchor ?? '') !== (section.legacyAnchor ?? ''))) {
                throw new Error('Стабильный адрес существующего раздела нельзя менять. Переименуйте раздел, сохранив его адрес.');
              }
              return {
                ...(old ? { id: old.id } : {}), anchor: section.anchor, legacy_anchor: section.legacyAnchor || null,
                title: section.title.trim(), visible: section.visible, kind: section.kind, body: textToHtml(section.bodyText),
                details: section.details.map((detail: Row) => ({
                  ...(detail.id ? { id: detail.id } : {}), label: detail.label.trim(), value: textToHtml(detail.valueText), phone_source: detail.phoneSource || null,
                })),
                programs: section.programs.map((program: Row) => ({
                  ...(program.id ? { id: program.id } : {}), name: program.name.trim(), duration: program.duration.trim(), format: program.format.trim(),
                })),
                documents: section.documentIds,
              };
            });
            const allowedDocuments = await strapi.db.query(DOCUMENT_UID).findMany({
              where: { id: { $in: [...new Set(sections.flatMap((section: Row) => section.documents))] } }, populate: ['active_version'],
            });
            const allowedIds = new Set(allowedDocuments.filter((document: Row) => relationId(document.active_version) && document.name?.trim() && document.purpose !== 'payment_offer_signed').map((document: Row) => document.id));
            if (sections.some((section: Row) => section.documents.some((id: number) => !allowedIds.has(Number(id))))) {
              ctx.badRequest('Выбирайте только именованные PDF с опубликованной версией. Подписанная оферта доступна только в оплате.'); return;
            }
            data.organization_sections = sections;
          }
          if (slug === PRIVACY_SLUG && (owns(body, 'privacyPreviousEditionId') || owns(body, 'showPrivacyPreviousEdition'))) {
            const documentId = owns(body, 'privacyPreviousEditionId') ? body.privacyPreviousEditionId : relationId(pair.draft.privacy_previous_edition);
            const show = owns(body, 'showPrivacyPreviousEdition') ? body.showPrivacyPreviousEdition : pair.draft.show_privacy_previous_edition !== false;
            if (show) {
              const document = documentId == null ? null : await strapi.db.query(DOCUMENT_UID).findOne({ where: { id: Number(documentId) }, populate: ['active_version'] });
              if (!document || document.purpose !== 'general' || !document.name?.trim() || !relationId(document.active_version)) {
                ctx.badRequest('Предыдущей редакцией может быть только именованный действующий PDF с общим назначением.'); return;
              }
            }
            if (owns(body, 'privacyPreviousEditionId')) data.privacy_previous_edition = documentId == null ? null : Number(documentId);
            if (owns(body, 'showPrivacyPreviousEdition')) data.show_privacy_previous_edition = show;
          }
          await strapi.documents(PAGE_UID).update({ documentId: pair.draft.documentId, status: 'draft', data });
          const updated = await versionsFor(strapi, slug);
          response = updated ? { page: pagePayload(updated.draft, updated.published, revisionOf(updated.draft, updated.published)) } : null;
        });
        if (ctx.status === 409 || ctx.status === 400) return;
        if (!response) return ctx.conflict('Не удалось перечитать страницу после сохранения.');
        ctx.body = response;
      } catch (error) {
        if (String((error as Row)?.code).startsWith('SQLITE_BUSY')) return ctx.conflict('Страница сейчас меняется. Загрузите актуальные значения и повторите правку.');
        if (error instanceof Error && /Стабильный адрес|не принадлежит этой странице|исторической ссылк|повторяется/.test(error.message)) return ctx.badRequest(error.message);
        throw error;
      }
    });

    route(strapi, 'POST', `/organization-pages/${slug}/publish`, async (ctx) => {
      if (Object.keys(ctx.query ?? {}).length) return ctx.badRequest('Страницу выбирает сервер.');
      if (!ctx.request.body || typeof ctx.request.body !== 'object' || Array.isArray(ctx.request.body) || Object.keys(ctx.request.body).length) return ctx.badRequest('Публикация не принимает поля страницы.');
      try {
        let response: Row | null = null;
        await strapi.db.transaction(async ({ trx }: any) => {
          await trx('pages').where('slug', slug).forUpdate();
          const pair = await versionsFor(strapi, slug);
          if (!pair) { ctx.conflict('Не найдены черновик и опубликованная версия выбранной страницы.'); return; }
          const revision = revisionOf(pair.draft, pair.published);
          if (!expectedRevision(ctx, revision)) { ctx.conflict('Страница уже изменилась. Загрузите актуальные значения и повторите публикацию.'); return; }
          const rows = await trx('pages').select('id', 'slug', 'legacy_id', 'center_phone', 'manager_phone', 'student_document_form_url', 'seller_name', 'seller_inn', 'seller_ogrnip', 'published_at').where('document_id', pair.draft.documentId);
          const draftRow = rows.find((row: Row) => row.published_at === null);
          const publishedRow = rows.find((row: Row) => row.published_at !== null);
          if (!draftRow || !publishedRow || JSON.stringify(protectedDraftProjection(draftRow)) !== JSON.stringify(protectedDraftProjection(publishedRow))) {
            ctx.conflict('У черновика есть другие изменения страницы. Сначала согласуйте их в обычной записи CMS; редактор разделов их не опубликует.'); return;
          }
          if (slug === PRIVACY_SLUG) {
            const error = policyPublishError(pair.draft.body ?? '', pair.draft);
            if (error) { ctx.badRequest(error); return; }
            if (pair.draft.show_privacy_previous_edition !== false) {
              const previousId = relationId(pair.draft.privacy_previous_edition);
              const previous = previousId == null ? null : await strapi.db.query(DOCUMENT_UID).findOne({ where: { id: previousId }, populate: ['active_version'] });
              if (!previous || previous.purpose !== 'general' || !previous.name?.trim() || !relationId(previous.active_version)) {
                ctx.badRequest('Предыдущей редакцией может быть только именованный действующий PDF с общим назначением.'); return;
              }
            }
          }
          await strapi.documents(PAGE_UID).publish({ documentId: pair.draft.documentId });
          const updated = await versionsFor(strapi, slug);
          response = updated ? { page: pagePayload(updated.draft, updated.published, revisionOf(updated.draft, updated.published)) } : null;
        });
        if (ctx.status === 409 || ctx.status === 400) return;
        if (!response) return ctx.conflict('Не удалось перечитать страницу после публикации.');
        ctx.body = response;
      } catch (error) {
        if (String((error as Row)?.code).startsWith('SQLITE_BUSY')) return ctx.conflict('Страница сейчас меняется. Загрузите актуальные значения и повторите публикацию.');
        throw error;
      }
    });
  }
}
