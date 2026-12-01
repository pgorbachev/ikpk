/* eslint-disable @typescript-eslint/no-explicit-any -- Strapi's dynamic query API has no common type here. */
import { createHash } from 'node:crypto';
import { htmlToText, textToHtml } from './organization-page-markdown';

const DOCUMENT_UID = 'api::site-document.site-document';
const PRIVACY_SLUG = 'politika-konfidencialnosti';
type Row = Record<string, any>;

function relationId(value: unknown): number | null {
  const relation = typeof value === 'object' && value !== null ? value as Row : null;
  const operationValue = relation?.connect ?? relation?.set;
  const operation = Array.isArray(operationValue) ? operationValue[0] : operationValue;
  const id = relation?.id ?? (typeof operation === 'object' && operation !== null ? (operation as Row).id : operation) ?? value;
  return Number.isInteger(Number(id)) && Number(id) > 0 ? Number(id) : null;
}

function normalizePublicHref(value: string): string | null {
  try {
    const url = new URL(value, 'https://ikpk.su');
    if (url.origin !== 'https://ikpk.su' || url.username || url.password) return null;
    return decodeURIComponent(url.pathname).replace(/\/{2,}/g, '/');
  } catch {
    return null;
  }
}

function hrefsFromRichText(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const markdown = htmlToText(value);
  const html = textToHtml(markdown) ?? '';
  const hrefs: string[] = [];
  for (const match of html.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi)) {
    const href = match[1] ?? match[2];
    const normalized = normalizePublicHref(href);
    if (normalized) hrefs.push(normalized);
  }
  return hrefs;
}

function sectionTextValues(sections: unknown): unknown[] {
  if (!Array.isArray(sections)) return [];
  return sections.flatMap((section: Row) => [section?.body ?? section?.bodyText,
    ...(Array.isArray(section?.details) ? section.details.map((detail: Row) => detail?.value ?? detail?.valueText) : [])]);
}

async function signedOfferHrefSet(strapi: any): Promise<Set<string>> {
  const documents = await strapi.db.query(DOCUMENT_UID).findMany({
    where: { purpose: 'payment_offer_signed' }, populate: ['versions', 'active_version'],
  });
  const hrefs = new Set<string>();
  for (const document of documents) {
    const active = typeof document.active_version === 'object' ? document.active_version : null;
    const storageKey = active?.storage_key;
    if (typeof storageKey === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(storageKey)) {
      hrefs.add(`/terms/${createHash('sha256').update(storageKey).digest('hex')}.pdf`);
    }
    for (const version of document.versions ?? []) {
      for (const alias of Array.isArray(version.legacy_aliases) ? version.legacy_aliases : []) {
        if (typeof alias !== 'string') continue;
        const normalized = normalizePublicHref(alias);
        if (normalized) hrefs.add(normalized);
      }
    }
  }
  return hrefs;
}

export async function organizationPageValidationError(strapi: any, input: {
  slug: string;
  body: unknown;
  sections?: unknown;
  privacyPreviousEdition?: unknown;
}): Promise<string | null> {
  const signedHrefs = await signedOfferHrefSet(strapi);
  const values = [input.body, ...sectionTextValues(input.sections)];
  if (values.some((value) => hrefsFromRichText(value).some((href) => signedHrefs.has(href)))) {
    return 'Обычная ссылка на оферту с печатью и её старые адреса запрещены. Используйте ссылку формы оплаты.';
  }
  if (input.slug === PRIVACY_SLUG && relationId(input.privacyPreviousEdition) !== null) {
    const relation = await strapi.db.query(DOCUMENT_UID).findOne({ where: { id: relationId(input.privacyPreviousEdition) } });
    if (relation?.purpose === 'payment_offer_signed') return 'Подписанная оферта не может быть предыдущей редакцией политики.';
  }
  return null;
}
