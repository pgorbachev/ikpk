/* eslint-disable @typescript-eslint/no-explicit-any -- Strapi's dynamic query API has no common type here. */
import { createHash } from 'node:crypto';
import { htmlToText, textToHtml } from './organization-page-markdown';

const DOCUMENT_UID = 'api::site-document.site-document';
const PRIVACY_SLUG = 'politika-konfidencialnosti';
const SITE_HOSTS = new Set(['ikpk.su', 'www.ikpk.su', '194.226.99.10']);
const LEGACY_SIGNED_OFFER = '/documents/publichnaya-oferta-s-pechatyu.pdf';
const PDF_STORAGE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Row = Record<string, any>;

function documentReferences(value: unknown): (number | string)[] {
  if (Array.isArray(value)) return value.flatMap(documentReferences);
  if (value && typeof value === 'object') {
    const relation = value as Row;
    return documentReferences(relation.set ?? relation.connect ?? relation.id ?? relation.documentId);
  }
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return [value];
  if (typeof value !== 'string' || !value.trim()) return [];
  return /^\d+$/.test(value) ? [Number(value)] : [value];
}

async function documentPlacementError(strapi: any, references: (number | string)[], privacy: boolean): Promise<string | null> {
  if (!references.length) return null;
  const ids = references.filter((id) => typeof id === 'number');
  const documentIds = references.filter((id) => typeof id === 'string');
  const documents: Row[] = await strapi.db.query(DOCUMENT_UID).findMany({
    where: { $or: [{ id: { $in: ids } }, { documentId: { $in: documentIds } }] }, populate: ['active_version'],
  });
  const byId = new Map<number | string, Row>(documents.flatMap((document) => [
    [document.id, document], [document.documentId, document],
  ]));
  for (const reference of references) {
    const document = byId.get(reference);
    if (document?.purpose === 'payment_offer_signed') {
      return 'Подписанная оферта доступна только в форме оплаты.';
    }
    if (!document?.name?.trim() || !document.active_version?.id || (privacy && document.purpose !== 'general')) {
      return privacy ? 'Выберите именованный действующий PDF предыдущей редакции с общим назначением.'
        : 'К разделу можно привязать только именованный действующий PDF.';
    }
  }
  return null;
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
  requirePrivacyDocument?: boolean;
}): Promise<string | null> {
  const values = [input.body, ...sectionTextValues(input.sections)];
  const links = values.flatMap(hrefsFromRichText);
  if (links.length) {
    const signedHrefs = await signedOfferHrefSet(strapi);
    const signedLink = links.find((href) => signedHrefs.has(href));
    if (signedLink) {
      return `Ссылка ${signedLink} ведёт на оферту с печатью. Для неё предусмотрена ссылка в форме оплаты.`;
    }
  }
  if (input.slug === PRIVACY_SLUG) {
    const references = documentReferences(input.privacyPreviousEdition);
    if (input.requirePrivacyDocument && references.length === 0) {
      return 'Выберите действующий PDF предыдущей редакции или отключите его показ.';
    }
    return documentPlacementError(strapi, references, true);
  }
  const sections = Array.isArray(input.sections) ? input.sections : [];
  return documentPlacementError(strapi, sections.flatMap((section: Row) =>
    documentReferences(section?.documents ?? section?.documentIds)), false);
}
