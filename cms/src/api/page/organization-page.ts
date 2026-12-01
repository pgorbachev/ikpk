import { privacyDisclosureError } from '../../lib/privacy-disclosures';
import { htmlToText } from './organization-page-markdown';
import { errors } from '@strapi/utils';
import { BOOK_PAGE_SLUG, checkBookSellerDetails } from '../../lib/book-seller';
import { isTrustedImport } from '../../seminar-management/rules.js';
import { organizationPageValidationError } from './organization-page-validation';

const PAGE_UID = 'api::page.page';
const ORGANIZATION_SLUG = 'svedeniya-ob-obrazovatelnoy-organizatsii';
const ANCHOR_HISTORY = 'organization_anchor_history';
export const HISTORICAL_ORGANIZATION_ANCHORS = [
  ...Array.from({ length: 17 }, (_, index) => `section-${index + 1}`),
  ...Array.from({ length: 17 }, (_, index) => String(index + 1)),
];

const { ValidationError } = errors;

function value(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function key(value: string): string {
  return value.toLocaleLowerCase('en-US');
}

function anchorsOf(sections: Record<string, unknown>[]) {
  return sections.flatMap((section) => [value(section.anchor), value(section.legacy_anchor)]).filter(Boolean);
}

export function organizationAnchorHistory(pageValue: {
  sections: Record<string, unknown>[];
  priorHistory?: unknown;
  currentSections?: Record<string, unknown>[];
  historicalSections?: Record<string, unknown>[];
  allowHistoricalSeed?: boolean;
}) {
  const { sections, currentSections = [], historicalSections = currentSections, allowHistoricalSeed = false } = pageValue;
  const prior = Array.isArray(pageValue.priorHistory)
    ? pageValue.priorHistory.filter((item): item is string => typeof item === 'string')
    : [];
  const reserved = new Set([...HISTORICAL_ORGANIZATION_ANCHORS, ...prior, ...anchorsOf(historicalSections)].map(key));
  const currentById = new Map(currentSections.filter((section) => section.id != null).map((section) => [String(section.id), section]));
  const seen = new Set<string>();
  const nextHistory = new Set([...reserved]);

  if (!Array.isArray(sections)) return { error: 'Разделы страницы должны быть списком.', history: [...nextHistory] };
  for (const [index, section] of sections.entries()) {
    const anchor = value(section.anchor);
    const legacy = value(section.legacy_anchor);
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(anchor)) {
      return { error: `Укажите ключ раздела №${index + 1}: используйте латинские буквы, цифры, дефис или подчёркивание.`, history: [...nextHistory] };
    }
    if (legacy && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(legacy)) {
      return { error: `Старый адрес раздела №${index + 1} содержит недопустимые символы.`, history: [...nextHistory] };
    }
    const old = section.id == null ? null : currentById.get(String(section.id));
    if (old && (value(old.anchor) !== anchor || value(old.legacy_anchor) !== legacy)) {
      return { error: 'Стабильный адрес существующего раздела нельзя менять. Переименуйте раздел, сохранив его адрес.', history: [...nextHistory] };
    }
    for (const candidate of [anchor, legacy].filter(Boolean)) {
      const normalized = key(candidate);
      if (seen.has(normalized)) {
        return { error: `Адрес «${candidate}» повторяется в основных или старых адресах разделов.`, history: [...nextHistory] };
      }
      seen.add(normalized);
      const isExisting = old && anchorsOf([old]).some((item) => key(item) === normalized);
      if (!allowHistoricalSeed && !isExisting && reserved.has(normalized)) {
        return { error: `Адрес «${candidate}» уже зарезервирован для исторической ссылки. Выберите новый ключ.`, history: [...nextHistory] };
      }
      nextHistory.add(candidate);
    }
  }
  return { history: [...nextHistory] };
}

async function pageVersion(strapi, documentId: string, published: boolean) {
  return strapi.db.query(PAGE_UID).findOne({
    where: { documentId, publishedAt: published ? { $notNull: true } : { $null: true } },
    populate: { organization_sections: { populate: ['details', 'documents'] }, privacy_previous_edition: true },
  });
}

export function registerOrganizationPageDocuments(strapi) {
  strapi.documents.use(async (context, next) => {
    if (context.uid !== PAGE_UID || !['create', 'update', 'publish'].includes(context.action)) return next();
    const data = context.params?.data ?? {};
    const documentId = context.params?.documentId;
    const draft = documentId ? await pageVersion(strapi, documentId, false) : null;
    const published = documentId ? await pageVersion(strapi, documentId, true) : null;
    const current = draft ?? published;
    const slug = value(data.slug) || value(current?.slug);
    if (slug !== ORGANIZATION_SLUG) {
      if (Object.prototype.hasOwnProperty.call(data, ANCHOR_HISTORY)) {
        throw new ValidationError('Историю адресов разделов меняет только сервер.');
      }
      if (slug === BOOK_PAGE_SLUG) {
        const seller = { ...current, ...data };
        if ([seller.seller_name, seller.seller_inn, seller.seller_ogrnip].some((part) => part != null)) {
          const error = checkBookSellerDetails(seller.seller_name, seller.seller_inn, seller.seller_ogrnip);
          if (error) throw new ValidationError(error);
        }
      }
      if (slug !== 'politika-konfidencialnosti') return next();
    }

    const isPublishing = context.action === 'publish' || context.params?.status === 'published';
    const showPrevious = Object.prototype.hasOwnProperty.call(data, 'show_privacy_previous_edition')
      ? data.show_privacy_previous_edition : current?.show_privacy_previous_edition;
    const validationError = await organizationPageValidationError(strapi, {
      slug,
      body: Object.prototype.hasOwnProperty.call(data, 'body') ? data.body : current?.body,
      sections: slug === ORGANIZATION_SLUG
        ? (Object.prototype.hasOwnProperty.call(data, 'organization_sections') ? data.organization_sections : current?.organization_sections)
        : undefined,
      requirePrivacyDocument: isPublishing && showPrevious === true,
      privacyPreviousEdition: slug === 'politika-konfidencialnosti'
        ? (Object.prototype.hasOwnProperty.call(data, 'privacy_previous_edition') ? data.privacy_previous_edition : current?.privacy_previous_edition)
        : undefined,
    });
    if (validationError) throw new ValidationError(validationError);

    if (slug !== ORGANIZATION_SLUG) {
      if (isPublishing) {
        const error = privacyDisclosureError(htmlToText(Object.prototype.hasOwnProperty.call(data, 'body') ? data.body : current?.body));
        if (error) throw new ValidationError(error);
      }
      return next();
    }


    const hasSections = Object.prototype.hasOwnProperty.call(data, 'organization_sections');
    const currentSections = draft?.organization_sections ?? published?.organization_sections ?? [];
    const historicalSections = [
      ...(draft?.organization_sections ?? []),
      ...(published?.organization_sections ?? []),
    ];
    const sections = hasSections ? data.organization_sections ?? [] : currentSections;
    const priorHistory = draft?.[ANCHOR_HISTORY] ?? published?.[ANCHOR_HISTORY] ?? [];
    const result = organizationAnchorHistory({
      sections,
      currentSections,
      historicalSections,
      priorHistory,
      allowHistoricalSeed: isTrustedImport(strapi),
    });
    if (result.error) throw new ValidationError(result.error);
    if (hasSections && context.action !== 'publish') data[ANCHOR_HISTORY] = result.history;
    return next();
  });
}
