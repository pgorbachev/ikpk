import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { REPO_ROOT, WEB_ROOT } from './helpers/cms-content-publication-contract';
import { attr, findAll, textOf, walk } from './helpers/dom';
import { managedPdfDownloadFilename, managedPdfHref, selectSiteDocumentHref, validateSellerRecords, validateSiteDocumentCollection } from '../src/lib/data';
import { legacySectionTargetMap, translateLegacySectionQuery } from '../src/lib/legacy-section-query';
import { publishManagedPdfRelease } from '../scripts/lib/managed-pdf-release';
import { validPrivacyText } from '../../cms/tests/fixtures/organization-privacy.mjs';

const PINNED = join(REPO_ROOT, 'fixtures', 'content-snapshot');
const ASTRO = join(WEB_ROOT, 'node_modules', '.bin', 'astro');
const ORG = 'svedeniya-ob-obrazovatelnoy-organizatsii';
const PRIVACY = 'politika-konfidencialnosti';
const BOOKS = 'knigi-i-uchebnye-materialy';
const COOPERATION = 'sotrudnichestvo-s-nami';
const SIGNED_HREF = `/documents/site/${'1'.repeat(64)}.pdf`;
const UNSIGNED_HREF = `/documents/site/${'2'.repeat(64)}.pdf`;
const PREVIOUS_PRIVACY_HREF = `/documents/site/${'3'.repeat(64)}.pdf`;
const SIGNED_LEGACY_HREF = '/documents/publichnaya-oferta-s-pechatyu.pdf';
const UNSIGNED_LEGACY_HREF = '/documents/publichnaya-oferta.pdf';
const RETIRED_PRIVACY_HREF = '/terms/Пользовательское_соглашение_и_политика_конфиденциальности.pdf';
const TEST_CENTER_PHONE = '+7 (800) 555-01-02';
const TEST_MANAGER_PHONE = '+7 800 555-03-04';
let scratch: string | undefined;

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

function root(): string {
  const buildWorkspace = join(WEB_ROOT, '.astro');
  mkdirSync(buildWorkspace, { recursive: true });
  scratch ??= mkdtempSync(join(buildWorkspace, 'ikpk-org-content-'));
  return scratch;
}

function migratedCooperationBody(body: string): string {
  const companyInfo = /<div\b(?=[^>]*class=(['"])[^'"]*\bcooperation_literatureCompanyInfo__[A-Za-z0-9_-]+[^'"]*\1)[^>]*>([\s\S]*?)<\/div>/gi;
  let matches = 0;
  const result = body.replace(companyInfo, (block, _quote, inner) => {
    const text = String(inner).replace(/<br\s*\/?\s*>/gi, ' ').replace(/<[^>]*>/g, ' ')
      .replace(/&quot;/gi, '"').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
    if (!/^ИП\s+[\p{L}-]+(?:\s*[\p{Lu}]\.){1,2}\s+Официальный дистрибьютор издательского дома\s+["«]ИКПК["»]\s+ИНН\s+\d{10,12}\s*\|\s*ОГРНИП\s+\d{15}$/u.test(text)) return block;
    matches += 1;
    return '';
  });
  return matches === 1 ? result : body;
}

type TestSnapshot = { content: { types: Record<string, unknown>; site_documents?: unknown; managed_legacy_pdf_aliases?: string[] } };

function snapshotDir(name: string, previousPrivacy = true, mutate?: (snapshot: TestSnapshot) => void): string {
  const dir = join(root(), `snapshot-${name}`);
  cpSync(PINNED, dir, { recursive: true });
  const path = join(dir, 'snapshot.json');
  const snapshot = JSON.parse(readFileSync(path, 'utf8'));
  const pages = snapshot.content.types.static_pages as Record<string, unknown>[];
  const org = pages.find((page) => page.slug === ORG)!;
  org.body_html = '<p>Редактируемое вступление: начало.</p><p>Редактируемое вступление: полный конец.</p><h2>Продолжение вступления</h2><p>Текст после подзаголовка тоже остаётся вступлением.</p>\n\n**Дополнение редактора**';
  org.organization_sections = [
    {
      anchor: 'section-core', legacy_anchor: '14', title: 'Организация: основные сведения', visible: true, kind: 'basic',
      details: [
        { label: 'Полное наименование', value: 'ООО «Тестовая организация»' },
        { label: 'Лицензия', value: 'Тестовая запись в [реестре лицензий](https://example.org/licenses)' },
        { label: 'Телефон центра', value: 'не использовать', phone_source: 'center' },
        { label: 'Телефоны центра и менеджера', value: 'не использовать', phone_source: 'center_and_manager' },
      ],
      body_html: '<p>Текст основной части с форматированием <strong>без потери</strong>.</p>',
      documents: [{ title: 'Устав организации', url: UNSIGNED_HREF }],
    },
    {
      anchor: 'section-education', legacy_anchor: '15', title: 'Программы обучения', visible: true, kind: 'education',
      programs: [
        { name: 'Одинаковая программа', duration: '72 часа', format: 'Очно-заочная' },
        { name: 'Одинаковая программа', duration: '144 часа', format: 'Дистанционная' },
      ],
      body_html: 'Пояснение к разделу образования.\n\n- [Учебные материалы](/knigi-i-uchebnye-materialy)\n- **Формат обучения**',
    },
    { anchor: 'section-hidden', legacy_anchor: '16', title: 'Скрытый раздел', visible: false, kind: 'content', body_html: '<p>НЕ ПОКАЗЫВАТЬ СКРЫТЫЙ РАЗДЕЛ</p>' },
    { anchor: 'section-staff', legacy_anchor: '3', title: 'Педагогический состав', visible: true, kind: 'pedagogical_staff', body_html: '<p>Пояснение к педагогическому составу.</p>' },
  ];

  const book = pages.find((page) => page.slug === BOOKS)!;
  book.body_text = 'Издательский дом сохраняет вводный текст о книгах.';
  book.seller_name = 'ИП Редовый продавец';
  book.seller_inn = '770000000001';
  book.seller_ogrnip = '320770000000001';
  const cooperation = pages.find((page) => page.slug === COOPERATION)!;
  cooperation.seller_name = book.seller_name;
  cooperation.seller_inn = book.seller_inn;
  cooperation.seller_ogrnip = book.seller_ogrnip;
  if (book.seller_name) {
    cooperation.body_html = migratedCooperationBody(String(cooperation.body_html ?? ''));
  }

  const contacts = pages.find((page) => page.slug === 'kontakty')!;
  contacts.center_phone = '+78005550102';
  contacts.manager_phone = '+78005550304';

  const privacy = pages.find((page) => page.slug === PRIVACY) ?? {
    legacy_id: PRIVACY, legacy_url: `https://ikpk.su/${PRIVACY}`, title: 'Политика конфиденциальности',
    slug: PRIVACY, seo_title: 'Политика конфиденциальности — ИКПК',
    seo_description: 'Политика конфиденциальности ИКПК.', body_html: '', body_text: '',
  };
  if (!pages.includes(privacy)) pages.push(privacy);
  privacy.body_html = `## Редакция из опубликованного снимка\n\n**Обращение о персональных данных**\n\n${validPrivacyText}`;
  privacy.show_privacy_previous_edition = previousPrivacy;
  privacy.privacy_previous_edition = { title: 'Предыдущая редакция политики', url: PREVIOUS_PRIVACY_HREF };

  const managedPdfDir = join(dir, 'managed-pdfs');
  mkdirSync(managedPdfDir);
  snapshot.content.site_documents = [
    { id: 'signed', title: 'Оферта с печатью', purpose: 'payment_offer_signed', url: SIGNED_HREF, aliases: [SIGNED_LEGACY_HREF] },
    { id: 'unsigned', title: 'Оферта без печати', purpose: 'organization_offer_unsigned', url: UNSIGNED_HREF, aliases: [UNSIGNED_LEGACY_HREF] },
    { id: 'privacy-old', title: 'Предыдущая редакция политики', purpose: 'general', url: PREVIOUS_PRIVACY_HREF, aliases: [] },
  ].map((document) => {
    const bytes = Buffer.from(`%PDF-1.7\nSynthetic ${document.id}\n%%EOF`);
    writeFileSync(join(managedPdfDir, document.url.split('/').at(-1)!), bytes);
    return { ...document, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  snapshot.content.managed_legacy_pdf_aliases = [SIGNED_LEGACY_HREF, UNSIGNED_LEGACY_HREF, RETIRED_PRIVACY_HREF];

  const teachers = snapshot.content.types.teachers as Record<string, unknown>[];
  teachers[0].name = 'Видимый тестовый преподаватель';
  teachers[0].slug = 'org-visible-teacher-red';
  teachers[0].trait = 'teacher';
  teachers[0].hidden_from_listings = false;
  teachers[1].name = 'Скрытый тестовый преподаватель';
  teachers[1].slug = 'org-hidden-teacher-red';
  teachers[1].trait = 'teacher';
  teachers[1].hidden_from_listings = true;
  const panelsPath = join(dir, 'collapsible_panels.json');
  const panels = existsSync(panelsPath) ? JSON.parse(readFileSync(panelsPath, 'utf8')) : {};
  panels[`/${ORG}`] = { 'Старый аккордеон': '<p>АРХИВНАЯ ПАНЕЛЬ НЕ ДОЛЖНА ПОДСТАВЛЯТЬСЯ</p>' };
  writeFileSync(panelsPath, `${JSON.stringify(panels)}\n`);
  mutate?.(snapshot as TestSnapshot);
  writeFileSync(path, `${JSON.stringify(snapshot)}\n`);
  return dir;
}

function build(name: string, paymentRole: 'preview' | 'ci', previousPrivacy = true, mutate?: (snapshot: TestSnapshot) => void): string {
  const outDir = join(root(), `dist-${name}`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CONTENT_SNAPSHOT_DIR: snapshotDir(name, previousPrivacy, mutate),
    PAYMENT_ROLE: paymentRole,
  };
  for (const key of ['DEMO_PROFILE', 'DEMO_OUTPUT', 'DEMO_FORMS', 'PAYMENT_ENDPOINT_PROD', 'PAYMENT_ENDPOINT_STAND']) delete env[key];
  execFileSync(ASTRO, ['--config', 'astro.config.mjs', 'build', '--outDir', outDir], {
    cwd: WEB_ROOT, env, stdio: 'pipe', maxBuffer: 8 * 1024 * 1024,
  });
  return outDir;
}

function buildLegacy(name: string, paymentRole: 'preview' | 'ci'): string {
  const outDir = join(root(), `dist-${name}`);
  const env: NodeJS.ProcessEnv = { ...process.env, CONTENT_SNAPSHOT_DIR: PINNED, PAYMENT_ROLE: paymentRole };
  for (const key of ['DEMO_PROFILE', 'DEMO_OUTPUT', 'DEMO_FORMS', 'PAYMENT_ENDPOINT_PROD', 'PAYMENT_ENDPOINT_STAND']) delete env[key];
  execFileSync(ASTRO, ['--config', 'astro.config.mjs', 'build', '--outDir', outDir], {
    cwd: WEB_ROOT, env, stdio: 'pipe', maxBuffer: 8 * 1024 * 1024,
  });
  return outDir;
}

function html(outDir: string, slug: string): string {
  return readFileSync(join(outDir, slug, 'index.html'), 'utf8');
}

describe('публичные страницы из опубликованного снимка редактируемого содержимого', () => {
  let enabled: string;
  let archiveOff: string;
  let paymentDisabled: string;
  let emptySections: string;
  let legacy: string;

  beforeAll(() => {
    enabled = build('enabled', 'preview', true);
    archiveOff = build('privacy-archive-off', 'preview', false);
    paymentDisabled = build('payment-disabled', 'ci', true);
    emptySections = build('empty-sections', 'ci', true, (snapshot) => {
      const pages = snapshot.content.types.static_pages as Record<string, unknown>[];
      pages.find((item) => item.slug === ORG)!.organization_sections = [];
    });
    legacy = buildLegacy('legacy', 'preview');
  }, 120_000);

  it('fails the ordinary build when a managed policy loses the chat disclosure', () => {
    expect(() => build('incomplete-policy', 'ci', true, (snapshot) => {
      const pages = snapshot.content.types.static_pages as Record<string, unknown>[];
      const privacy = pages.find((item) => item.slug === PRIVACY)!;
      privacy.body_html = validPrivacyText.replace(/^1\.1\.4\..*$/m, '1.1.4. Текст текущей редакции.');
    })).toThrow(/сведения о данных и потоке обращений/);
  }, 30_000);

  it('creates safe download names only for same-origin canonical managed PDFs', () => {
    expect(managedPdfDownloadFilename(UNSIGNED_HREF, 'Устав организации.PDF'))
      .toBe('Устав организации.pdf');
    expect(managedPdfDownloadFilename('/terms/old-policy.pdf', 'Архив')).toBeUndefined();
    expect(managedPdfDownloadFilename('https://ikpk.su/documents/site/' + 'a'.repeat(64) + '.pdf', 'Архив')).toBeUndefined();
    expect(managedPdfDownloadFilename(UNSIGNED_HREF, '')).toBe('Документ.pdf');
  });

  it('публикует видимые разделы в заданном порядке', () => {
    const page = html(enabled, ORG);
    const basic = page.indexOf('Организация: основные сведения');
    const education = page.indexOf('Программы обучения');
    const staff = page.indexOf('Педагогический состав');
    expect(basic >= 0 && education > basic && staff > education, 'разделы идут в порядке опубликованной записи').toBe(true);
  });

  it('distinguishes an empty managed section list from the pre-migration page fallback', () => {
    const managedEmpty = html(emptySections, ORG);
    expect(managedEmpty).toContain('Редактируемое вступление: начало.');
    expect(managedEmpty).not.toContain('Педагогический состав');
    const old = html(legacy, ORG);
    expect(old).toContain('В соответствии с требованиями законодательства об образовании');
    expect(old).not.toContain('Редактируемое вступление: начало.');
    expect(html(legacy, 'oplata')).toContain('/documents/publichnaya-oferta-s-pechatyu.pdf');
  });

  it('сохраняет якоря видимых разделов и навигацию', () => {
    const page = html(enabled, ORG);
    expect(page.includes('id="section-core"') && page.includes('id="section-education"') && page.includes('href="#section-core"'), 'секции и навигация используют стабильные якоря').toBe(true);
    expect(page).toContain('id="14"');
    const mapHost = findAll(page, (element) => attr(element, 'data-organization-section-map') !== null)[0];
    expect(JSON.parse(attr(mapHost, 'data-organization-section-map')!)).toEqual({});
  });

  it('публикует весь редактируемый intro и форматированный текст у любого типа раздела без legacy panel injection', () => {
    const page = html(enabled, ORG);
    expect(page).toContain('Редактируемое вступление: полный конец.');
    expect(page).toContain('Текст после подзаголовка тоже остаётся вступлением.');
    expect(page).toContain('Текст основной части с форматированием');
    expect(page).toContain('<strong>без потери</strong>');
    expect(page).toContain('Пояснение к разделу образования.');
    expect(page).toContain('Пояснение к педагогическому составу.');
    expect(page).not.toContain('АРХИВНАЯ ПАНЕЛЬ НЕ ДОЛЖНА ПОДСТАВЛЯТЬСЯ');
  });

  it('публикует форматирование из редактора Strapi во вступлении, разделе и политике', () => {
    const organization = html(enabled, ORG);
    expect(organization).toContain('<strong>Дополнение редактора</strong>');
    expect(organization).toContain('<strong>Формат обучения</strong>');
    expect(findAll(organization, (element) => element.tagName === 'a' && textOf(element) === 'Учебные материалы')
      .some((element) => attr(element, 'href') === '/knigi-i-uchebnye-materialy')).toBe(true);
    const privacy = html(enabled, PRIVACY);
    expect(findAll(privacy, (element) => element.tagName === 'h2' && textOf(element) === 'Редакция из опубликованного снимка')).toHaveLength(1);
    expect(privacy).toContain('<strong>Обращение о персональных данных</strong>');
  });

  it('не выводит скрытую секцию', () => {
    const page = html(enabled, ORG);
    expect(!page.includes('Скрытый раздел') && !page.includes('НЕ ПОКАЗЫВАТЬ СКРЫТЫЙ РАЗДЕЛ'), 'скрытая секция не попадает в HTML').toBe(true);
  });

  it('выводит именованные поля основных сведений', () => {
    const page = html(enabled, ORG);
    expect(page.includes('Полное наименование') && page.includes('ООО «Тестовая организация»'), 'поля основных сведений выведены как данные').toBe(true);
  });

  it('сохраняет обычную ссылку внутри значения строки основных сведений', () => {
    const page = html(enabled, ORG);
    const detail = findAll(page, (element) => element.tagName === 'dd' && textOf(element).includes('Тестовая запись'))[0];
    expect([...walk(detail)].filter((element) => element.tagName === 'a').map((link) => [textOf(link), attr(link, 'href')]))
      .toEqual([['реестре лицензий', 'https://example.org/licenses']]);
  });

  it('keeps managed PDF links for inline viewing and adds adjacent named download actions', () => {
    const organization = html(enabled, ORG);
    const organizationLinks = findAll(organization, (element) => element.tagName === 'a' && attr(element, 'href') === UNSIGNED_HREF);
    expect(organizationLinks.map((link) => [textOf(link), attr(link, 'download')])).toEqual([
      ['Устав организации', null],
      ['Скачать PDF', 'Устав организации.pdf'],
    ]);
    expect(attr(organizationLinks[1], 'aria-label')).toBe('Скачать PDF «Устав организации.pdf»');
    const privacy = html(enabled, PRIVACY);
    const privacyLinks = findAll(privacy, (element) => element.tagName === 'a' && attr(element, 'href') === PREVIOUS_PRIVACY_HREF);
    expect(privacyLinks.map((link) => [textOf(link), attr(link, 'download')])).toEqual([
      ['Предыдущая редакция политики', null],
      ['Скачать PDF', 'Предыдущая редакция политики.pdf'],
    ]);
    expect(attr(privacyLinks[1], 'aria-label')).toBe('Скачать PDF «Предыдущая редакция политики.pdf»');
    expect(findAll(html(archiveOff, PRIVACY), (element) => element.tagName === 'a' && attr(element, 'href') === PREVIOUS_PRIVACY_HREF)).toHaveLength(0);
    const legacyPrivacyLinks = findAll(html(legacy, PRIVACY), (element) => element.tagName === 'a' && attr(element, 'href') === RETIRED_PRIVACY_HREF);
    expect(legacyPrivacyLinks).toHaveLength(1);
    expect(attr(legacyPrivacyLinks[0], 'download')).toBeNull();
    const paymentLinks = findAll(html(enabled, 'oplata'), (element) => element.tagName === 'a' && attr(element, 'href') === SIGNED_HREF);
    expect(paymentLinks).toHaveLength(1);
    expect(attr(paymentLinks[0], 'download')).toBeNull();
  });

  it('sanitizes the download filename and leaves the managed hash href unchanged', () => {
    const outDir = build('unsafe-download-name', 'preview', true, (snapshot) => {
      const pages = snapshot.content.types.static_pages as Record<string, unknown>[];
      const organization = pages.find((item) => item.slug === ORG)!;
      const sections = organization.organization_sections as Array<{ documents?: Array<{ title: string; url: string }> }>;
      sections[0].documents![0].title = ' ../../Устав\\организации\r\nX-Evil: value ";.PDF';
    });
    const links = findAll(html(outDir, ORG), (element) => element.tagName === 'a' && attr(element, 'href') === UNSIGNED_HREF);
    const download = links.find((link) => textOf(link) === 'Скачать PDF');
    expect(download).toBeDefined();
    expect(attr(download!, 'href')).toBe(UNSIGNED_HREF);
    expect(attr(download!, 'download')).toMatch(/^[\p{L}\p{N}\p{M} ._()\-]+\.pdf$/u);
    expect(attr(download!, 'download')).not.toMatch(/[\\/\r\n";:]/u);
    expect(attr(download!, 'download')?.toLowerCase()).toMatch(/\.pdf$/u);
  }, 30_000);

  it('связывает структурные контакты только по явно заданному phone_source', () => {
    const page = html(enabled, ORG);
    const section = findAll(page, (element) => element.tagName === 'section' && attr(element, 'id') === 'section-core')[0];
    const links = [...walk(section)].filter((element) => element.tagName === 'a' && attr(element, 'href')?.startsWith('tel:'));
    expect(links.map((link) => attr(link, 'href'))).toEqual([
      'tel:+78005550102', 'tel:+78005550102', 'tel:+78005550304',
    ]);
    expect(links.map(textOf)).toEqual([TEST_CENTER_PHONE, TEST_CENTER_PHONE, TEST_MANAGER_PHONE]);
    expect(page).not.toContain('не использовать');
  });

  it('сохраняет совпадающие названия программ с отдельными параметрами', () => {
    const page = html(enabled, ORG);
    expect(page.includes('Одинаковая программа') && page.includes('72 часа') && page.includes('144 часа'), 'совпадающие названия сохраняют независимые параметры строк').toBe(true);
  });

  it('выводит форму обучения из типизированных строк', () => {
    const page = html(enabled, ORG);
    expect(page.includes('Очно-заочная') && page.includes('Дистанционная'), 'форма обучения выводится из типизированных строк').toBe(true);
  });

  it('показывает привязанный документ и исключает signed offer из сведений', () => {
    const page = html(enabled, ORG);
    expect(page.indexOf(`href="${UNSIGNED_HREF}"`) > page.indexOf('ООО «Тестовая организация»'), 'ссылка на документ добавляется после содержимого раздела').toBe(true);
    expect(!page.includes(SIGNED_HREF), 'оферта с печатью не входит в обычные ссылки страницы сведений').toBe(true);
  });

  it('исключает скрытого преподавателя из педагогического состава', () => {
    const organization = html(enabled, ORG);
    expect(organization.includes('Видимый тестовый преподаватель') && !organization.includes('Скрытый тестовый преподаватель'), 'педагогический состав фильтрует скрытые карточки').toBe(true);
  });

  it('исключает скрытого преподавателя из списка института', () => {
    const institute = html(enabled, 'institut-klinicheskoy-prikladnoy-kineziologii');
    expect(!institute.includes('Скрытый тестовый преподаватель'), 'каталог института фильтрует скрытые карточки').toBe(true);
  });

  it('сохраняет прямой маршрут скрытой карточки преподавателя', () => {
    expect(html(enabled, 'specialisty/org-hidden-teacher-red').includes('Скрытый тестовый преподаватель'), 'скрытая карточка остаётся доступна по прежнему прямому маршруту').toBe(true);
  });

  it('оставляет канонический маршрут скрытого преподавателя доступным, но убирает его из XML sitemap', () => {
    const pinned = JSON.parse(readFileSync(join(PINNED, 'snapshot.json'), 'utf8'));
    const teacher = pinned.content.types.teachers[1];
    const canonicalPath = `${teacher.institute_legacy_id}/prepodavatel/org-hidden-teacher-red`;
    expect(html(enabled, canonicalPath)).toContain('Скрытый тестовый преподаватель');
    expect(readFileSync(join(enabled, 'sitemap-0.xml'), 'utf8')).not.toContain(`https://ikpk.su/${canonicalPath}`);
  });

  it('показывает структурированные реквизиты продавца на странице книг', () => {
    const page = html(enabled, BOOKS);
    expect(page.includes('ИП Редовый продавец') && page.includes('770000000001') && page.includes('320770000000001'), 'реквизиты продавца взяты из опубликованной записи книг').toBe(true);
  });

  it('показывает те же реквизиты продавца на странице сотрудничества', () => {
    const page = html(enabled, COOPERATION);
    expect(page.includes('ИП Редовый продавец') && page.includes('770000000001') && page.includes('320770000000001'), 'реквизиты продавца совпадают с опубликованной записью книг').toBe(true);
    expect(page).not.toContain('ИП Пилявский Д.С.');
    expect(page).toContain('лицензированном переводе');
  });

  it('публикует актуальный текст политики из CMS, сохраняя обязательные сведения', () => {
    const current = html(enabled, PRIVACY);
    expect(current.includes('Редакция из опубликованного снимка') && current.includes('Битрикс24') && current.includes('57020224') && current.includes('39506315'), 'текст политики и обязательные сведения берутся из публикации').toBe(true);
  });

  it('uses the privacy page record as managed mode and rejects a blank managed body', () => {
    expect(() => build('blank-managed-privacy', 'ci', false, (snapshot) => {
      const pages = snapshot.content.types.static_pages as Record<string, unknown>[];
      pages.find((item) => item.slug === PRIVACY)!.body_html = '';
    })).toThrow();
  });

  it('rejects partial seller fields on the canonical Books record', () => {
    expect(() => build('partial-seller-books', 'ci', true, (snapshot) => {
      const pages = snapshot.content.types.static_pages as Record<string, unknown>[];
      delete pages.find((item) => item.slug === BOOKS)!.seller_ogrnip;
    })).toThrow();
  });

  it('сохраняет ссылку на PDF предыдущей редакции при включённом размещении', () => {
    const current = html(enabled, PRIVACY);
    expect(current.includes(PREVIOUS_PRIVACY_HREF), 'включённая предыдущая редакция доступна ссылкой').toBe(true);
  });

  it('убирает только архивную ссылку при отключённом размещении', () => {
    const hiddenArchive = html(archiveOff, PRIVACY);
    expect(hiddenArchive.includes('Редакция из опубликованного снимка') && !hiddenArchive.includes(PREVIOUS_PRIVACY_HREF), 'отключение архивной ссылки не удаляет действующий текст').toBe(true);
  });

  it('показывает оферту с печатью в активной форме оплаты', () => {
    expect(html(enabled, 'oplata').includes(SIGNED_HREF), 'активная форма оплаты ссылается на оферту с печатью').toBe(true);
  });

  it('не выводит оферту с печатью, когда форма оплаты отключена', () => {
    expect(!html(paymentDisabled, 'oplata').includes(SIGNED_HREF), 'при отключённой форме ссылка отсутствует').toBe(true);
  });

  it('exports exact admitted PDF bytes and aliases and removes replaced legacy files', () => {
    const manifest = JSON.parse(readFileSync(join(enabled, '.ikpk-managed-pdfs.json'), 'utf8'));
    expect(manifest.offerUrl).toBe(SIGNED_HREF);
    const unsigned = readFileSync(join(enabled, UNSIGNED_HREF));
    expect(readFileSync(join(enabled, UNSIGNED_LEGACY_HREF))).toEqual(unsigned);
    expect(manifest.active.find(({ url }: { url: string }) => url === UNSIGNED_HREF)).toEqual({
      url: UNSIGNED_HREF, aliases: [UNSIGNED_LEGACY_HREF], sha256: createHash('sha256').update(unsigned).digest('hex'),
    });
    expect(existsSync(join(enabled, RETIRED_PRIVACY_HREF))).toBe(false);
  });

  it('removes both the managed stamped PDF and its aliases from the payment-disabled artifact', () => {
    const manifest = JSON.parse(readFileSync(join(paymentDisabled, '.ikpk-managed-pdfs.json'), 'utf8'));
    expect(manifest.offerUrl).toBeNull();
    expect(manifest.active.some(({ url }: { url: string }) => url === SIGNED_HREF)).toBe(false);
    expect(existsSync(join(paymentDisabled, SIGNED_HREF))).toBe(false);
    expect(existsSync(join(paymentDisabled, SIGNED_LEGACY_HREF))).toBe(false);
    expect(existsSync(join(paymentDisabled, UNSIGNED_HREF))).toBe(true);
  });

  it('refuses a normal link to a stamped-offer alias outside the payment dialog', () => {
    expect(() => build('ordinary-stamped-alias', 'preview', true, (snapshot) => {
      const pages = snapshot.content.types.static_pages as Record<string, unknown>[];
      pages.find((item) => item.slug === ORG)!.body_html = `[Неверная ссылка](${SIGNED_LEGACY_HREF}#page=1)`;
    })).toThrow(/signed offer.*outside.*payment dialog/i);
  }, 20_000);

  it('refuses a captured PDF with mismatched content hash before publication', () => {
    expect(() => build('invalid-managed-pdf-digest', 'preview', true, (snapshot) => {
      const documents = snapshot.content.site_documents as Array<{ sha256: string }>;
      documents[1].sha256 = 'f'.repeat(64);
    })).toThrow(/managed PDF.*digest/i);
  }, 20_000);

  it('fails a managed enabled build when the signed offer collection is absent', () => {
    expect(() => build('managed-without-offer', 'preview', true, (snapshot) => {
      delete snapshot.content.site_documents;
    })).toThrow();
  });

  it('не использует оферту с печатью на странице сведений', () => {
    expect(!html(paymentDisabled, ORG).includes(SIGNED_HREF), 'страница сведений не ссылается на оферту с печатью').toBe(true);
  });
});

describe('совместимость старого номера раздела и безопасные managed PDF', () => {
  it('refuses disabling payment while a signed offer still has a raw media route', () => {
    const snapshot = snapshotDir('disabled-raw-signed-offer', true, ({ content }) => {
      const documents = content.site_documents as Array<{ url: string; aliases: string[] }>;
      documents.find(({ url }) => url === SIGNED_HREF)!.aliases.push('/uploads/legacy-signed-offer.pdf');
    });
    const dist = join(root(), 'disabled-raw-signed-offer');
    mkdirSync(dist);
    expect(() => publishManagedPdfRelease({
      snapshotPath: join(snapshot, 'snapshot.json'), dist, paymentEnabled: false, siteUrl: new URL('https://ikpk.su'),
    })).toThrow(/signed offer raw upload alias/);
  });

  const canonicalSections = Array.from({ length: 17 }, (_, index) => ({
    anchor: `section-${index + 1}`, legacy_anchor: String(index + 1), visible: true,
  }));

  it('maps all 17 explicit historical IDs and translates only visible query targets', () => {
    const targets = legacySectionTargetMap(canonicalSections);
    expect(targets).toEqual(Object.fromEntries(canonicalSections.map(({ anchor }, index) => [String(index + 1), anchor])));
    expect(translateLegacySectionQuery('/svedeniya-ob-obrazovatelnoy-organizatsii?section=4&source=panel', targets))
      .toEqual({ targetId: 'section-4', href: '/svedeniya-ob-obrazovatelnoy-organizatsii?source=panel#section-4' });
    expect(translateLegacySectionQuery('/svedeniya-ob-obrazovatelnoy-organizatsii?section=4#keep', targets)).toBeNull();
    expect(translateLegacySectionQuery('/svedeniya-ob-obrazovatelnoy-organizatsii?section=18', targets)).toBeNull();
    const hidden = legacySectionTargetMap([{ anchor: 'section-4', legacy_anchor: '4', visible: false }]);
    expect(translateLegacySectionQuery('/svedeniya-ob-obrazovatelnoy-organizatsii?section=4', hidden)).toBeNull();
  });

  it('accepts origin-relative Unicode PDF paths and rejects route ambiguity', () => {
    expect(managedPdfHref('/documents/предыдущая редакция.pdf', 'test')).toBe('/documents/предыдущая редакция.pdf');
    expect(managedPdfHref('/documents/%D0%BF%D1%80%D0%B5%D0%B4.pdf', 'test')).toBe('/documents/%D0%BF%D1%80%D0%B5%D0%B4.pdf');
    for (const unsafe of [
      '//other.example/file.pdf', '/\\\\other.example/file.pdf', '/documents/a.pdf?download=1',
      '/documents/a.pdf#page=2', '/documents/%0aevil.pdf', '/documents/a/../b.pdf', 'https://ikpk.su/file.pdf',
    ]) expect(() => managedPdfHref(unsafe, 'test')).toThrow();
    expect(validateSiteDocumentCollection(undefined)).toBeUndefined();
    expect(validateSiteDocumentCollection([])).toEqual([]);
    expect(() => validateSiteDocumentCollection({})).toThrow();
    expect(() => validateSiteDocumentCollection([{ title: 'Оферта', purpose: 'payment_offer_signed', url: '//other.example/a.pdf' }])).toThrow();
    const docs = validateSiteDocumentCollection([
      { id: 'signed', title: 'Оферта с печатью', purpose: 'payment_offer_signed', url: SIGNED_HREF },
      { id: 'unsigned', title: 'Оферта без печати', purpose: 'organization_offer_unsigned', url: UNSIGNED_HREF },
    ])!;
    expect(selectSiteDocumentHref(docs, 'payment_offer_signed')).toBe(SIGNED_HREF);
    expect(() => selectSiteDocumentHref([...docs, docs[0]], 'payment_offer_signed')).toThrow();
    expect(() => validateSellerRecords([])).not.toThrow();
    expect(validateSellerRecords([])).toBeUndefined();
    expect(validateSellerRecords([{
      seller_name: 'Тестовый продавец', seller_inn: '770000000001', seller_ogrnip: '320770000000001',
    }])).toEqual({ seller_name: 'Тестовый продавец', seller_inn: '770000000001', seller_ogrnip: '320770000000001' });
    expect(() => validateSellerRecords([{ seller_name: 'Тестовый продавец', seller_inn: '770000000001' }])).toThrow();
    expect(() => validateSellerRecords([
      { seller_name: 'Тестовый продавец', seller_inn: '770000000001', seller_ogrnip: '320770000000001' },
      { seller_name: 'Другой продавец', seller_inn: '770000000001', seller_ogrnip: '320770000000001' },
    ])).toThrow();
  });
});
