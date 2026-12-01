import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { REPO_ROOT, WEB_ROOT } from './helpers/cms-content-publication-contract';

const PINNED = join(REPO_ROOT, 'fixtures', 'content-snapshot');
const ASTRO = join(WEB_ROOT, 'node_modules', '.bin', 'astro');
const ORG = 'svedeniya-ob-obrazovatelnoy-organizatsii';
const PRIVACY = 'politika-konfidencialnosti';
const BOOKS = 'knigi-i-uchebnye-materialy';
const COOPERATION = 'sotrudnichestvo-s-nami';
const SIGNED_HREF = '/documents/org-red-signed-offer.pdf';
const UNSIGNED_HREF = '/documents/org-red-unsigned-offer.pdf';
const PREVIOUS_PRIVACY_HREF = '/documents/org-red-previous-privacy.pdf';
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

function snapshotDir(name: string, previousPrivacy = true): string {
  const dir = join(root(), `snapshot-${name}`);
  cpSync(PINNED, dir, { recursive: true });
  const path = join(dir, 'snapshot.json');
  const snapshot = JSON.parse(readFileSync(path, 'utf8'));
  const pages = snapshot.content.types.static_pages as Record<string, unknown>[];
  const org = pages.find((page) => page.slug === ORG)!;
  org.organization_sections = [
    {
      anchor: 'section-core', title: 'Организация: основные сведения', visible: true, kind: 'basic',
      details: [{ label: 'Полное наименование', value: 'ООО «Тестовая организация»' }],
      documents: [{ title: 'Устав организации', url: UNSIGNED_HREF }],
    },
    {
      anchor: 'section-education', title: 'Программы обучения', visible: true, kind: 'education',
      programs: [
        { name: 'Одинаковая программа', duration: '72 часа', format: 'Очно-заочная' },
        { name: 'Одинаковая программа', duration: '144 часа', format: 'Дистанционная' },
      ],
    },
    { anchor: 'section-hidden', title: 'Скрытый раздел', visible: false, kind: 'content', body_html: '<p>НЕ ПОКАЗЫВАТЬ СКРЫТЫЙ РАЗДЕЛ</p>' },
    { anchor: 'section-staff', title: 'Педагогический состав', visible: true, kind: 'pedagogical_staff' },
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

  const privacy = pages.find((page) => page.slug === PRIVACY) ?? {
    legacy_id: PRIVACY, legacy_url: `https://ikpk.su/${PRIVACY}`, title: 'Политика конфиденциальности',
    slug: PRIVACY, seo_title: 'Политика конфиденциальности — ИКПК',
    seo_description: 'Политика конфиденциальности ИКПК.', body_html: '', body_text: '',
  };
  if (!pages.includes(privacy)) pages.push(privacy);
  privacy.body_html = '<h2>Редакция из опубликованного снимка</h2><p>Чат на сайте передает обращение Администрации сайта через инфраструктуру Битрикс24. В виджете отзывов действует счетчик 57020224, собственный счетчик сайта — 39506315.</p>';
  privacy.show_privacy_previous_edition = previousPrivacy;
  privacy.privacy_previous_edition = { title: 'Предыдущая редакция политики', url: PREVIOUS_PRIVACY_HREF };

  snapshot.content.site_documents = [
    { id: 'signed', title: 'Оферта с печатью', purpose: 'payment_offer_signed', url: SIGNED_HREF },
    { id: 'unsigned', title: 'Оферта без печати', purpose: 'organization_offer_unsigned', url: UNSIGNED_HREF },
    { id: 'privacy-old', title: 'Предыдущая редакция политики', purpose: 'general', url: PREVIOUS_PRIVACY_HREF },
  ];

  const teachers = snapshot.content.types.teachers as Record<string, unknown>[];
  teachers[0].name = 'Видимый тестовый преподаватель';
  teachers[0].slug = 'org-visible-teacher-red';
  teachers[0].trait = 'teacher';
  teachers[0].hidden_from_listings = false;
  teachers[1].name = 'Скрытый тестовый преподаватель';
  teachers[1].slug = 'org-hidden-teacher-red';
  teachers[1].trait = 'teacher';
  teachers[1].hidden_from_listings = true;
  writeFileSync(path, `${JSON.stringify(snapshot)}\n`);
  return dir;
}

function build(name: string, paymentRole: 'preview' | 'ci', previousPrivacy = true): string {
  const outDir = join(root(), `dist-${name}`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CONTENT_SNAPSHOT_DIR: snapshotDir(name, previousPrivacy),
    PAYMENT_ROLE: paymentRole,
  };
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

  beforeAll(() => {
    enabled = build('enabled', 'preview', true);
    archiveOff = build('privacy-archive-off', 'preview', false);
    paymentDisabled = build('payment-disabled', 'ci', true);
  }, 120_000);

  it('публикует видимые разделы в заданном порядке', () => {
    const page = html(enabled, ORG);
    const basic = page.indexOf('Организация: основные сведения');
    const education = page.indexOf('Программы обучения');
    const staff = page.indexOf('Педагогический состав');
    expect(basic >= 0 && education > basic && staff > education, 'разделы идут в порядке опубликованной записи').toBe(true);
  });

  it('сохраняет якоря видимых разделов и навигацию', () => {
    const page = html(enabled, ORG);
    expect(page.includes('id="section-core"') && page.includes('id="section-education"') && page.includes('href="#section-core"'), 'секции и навигация используют стабильные якоря').toBe(true);
  });

  it('не выводит скрытую секцию', () => {
    const page = html(enabled, ORG);
    expect(!page.includes('Скрытый раздел') && !page.includes('НЕ ПОКАЗЫВАТЬ СКРЫТЫЙ РАЗДЕЛ'), 'скрытая секция не попадает в HTML').toBe(true);
  });

  it('выводит именованные поля основных сведений', () => {
    const page = html(enabled, ORG);
    expect(page.includes('Полное наименование') && page.includes('ООО «Тестовая организация»'), 'поля основных сведений выведены как данные').toBe(true);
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

  it('показывает структурированные реквизиты продавца на странице книг', () => {
    const page = html(enabled, BOOKS);
    expect(page.includes('ИП Редовый продавец') && page.includes('770000000001') && page.includes('320770000000001'), 'реквизиты продавца взяты из опубликованной записи книг').toBe(true);
  });

  it('показывает те же реквизиты продавца на странице сотрудничества', () => {
    const page = html(enabled, COOPERATION);
    expect(page.includes('ИП Редовый продавец') && page.includes('770000000001') && page.includes('320770000000001'), 'реквизиты продавца совпадают с опубликованной записью книг').toBe(true);
  });

  it('публикует актуальный текст политики из CMS, сохраняя обязательные сведения', () => {
    const current = html(enabled, PRIVACY);
    expect(current.includes('Редакция из опубликованного снимка') && current.includes('Битрикс24') && current.includes('57020224') && current.includes('39506315'), 'текст политики и обязательные сведения берутся из публикации').toBe(true);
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

  it('не использует оферту с печатью на странице сведений', () => {
    expect(!html(paymentDisabled, ORG).includes(SIGNED_HREF), 'страница сведений не ссылается на оферту с печатью').toBe(true);
  });
});
