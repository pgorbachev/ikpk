/* eslint-disable @typescript-eslint/no-explicit-any -- Strapi's dynamic query API has no common type here. */
import { createHash } from 'node:crypto';
import { htmlToText, textToHtml } from './organization-page-markdown';

const DOCUMENT_UID = 'api::site-document.site-document';
const PRIVACY_SLUG = 'politika-konfidencialnosti';
const SITE_HOSTS = new Set(['ikpk.su', 'www.ikpk.su', '194.226.99.10']);
const LEGACY_SIGNED_OFFER = '/documents/publichnaya-oferta-s-pechatyu.pdf';
const PDF_STORAGE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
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
    if (!SITE_HOSTS.has(url.hostname) || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    return decodeURIComponent(url.pathname).normalize('NFC').replace(/\/{2,}/g, '/');
  } catch {
    return null;
  }
}

function hrefsFromRichText(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const hrefs: string[] = [];
  for (const html of [value, textToHtml(htmlToText(value)) ?? '']) {
    for (const match of html.matchAll(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+))[^>]*>/gi)) {
      const href = htmlToText(match[1] ?? match[2] ?? match[3]);
      const normalized = normalizePublicHref(href);
      if (normalized) hrefs.push(normalized);
    }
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
  const hrefs = new Set([LEGACY_SIGNED_OFFER]);
  for (const document of documents) {
    const versions = Array.isArray(document.versions) ? document.versions : [];
    for (const version of [document.active_version, ...versions]) {
      const storageKey = version?.storage_key;
      if (typeof storageKey === 'string' && PDF_STORAGE_KEY.test(storageKey)) {
        hrefs.add(`/documents/site/${createHash('sha256').update(storageKey).digest('hex')}.pdf`);
      }
      for (const alias of Array.isArray(version?.legacy_aliases) ? version.legacy_aliases : []) {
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
