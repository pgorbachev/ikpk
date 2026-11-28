import { isBeforeStart } from '../src/lib/schedule-window';
import { attr, findAll, textOf, walk } from './helpers/dom';
import { CITY_PHONE } from './helpers/expected-site-phones';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildSeminarDatesFixture } from './helpers/seminar-dates-fixture';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const ORIGINAL = 'https://ikpk.su';
const DIST = join(import.meta.dirname, '..', 'dist');
const REMOTE_PARITY_ENABLED = process.env.PARITY_REMOTE === '1' || process.env.PARITY_REMOTE_STRICT === '1';
const STRICT_REMOTE_PARITY = process.env.PARITY_REMOTE_STRICT === '1';
const REMOTE_FETCH_TIMEOUT_MS = 10000;

const KEY_PAGES = [
  '/',
  '/institut-klinicheskoy-prikladnoy-kineziologii',
  '/institut-apledzhera',
  '/institut-barralya',
  '/raspisanie-i-tseny',
  '/statyi',
  '/video',
  '/kontakty',
  '/oplata',
  '/sotrudnichestvo-s-nami',
  '/svedeniya-ob-obrazovatelnoy-organizatsii',
  '/aktsii-i-skidki',
] as const;

const EXPECTED_NAV_TARGETS = [
  '/',
  '/aktsii-i-skidki',
  '/institut-klinicheskoy-prikladnoy-kineziologii',
  '/institut-apledzhera',
  '/institut-barralya',
  '/raspisanie-i-tseny',
  '/oplata',
  '/statyi',
  '/video',
  '/svedeniya-ob-obrazovatelnoy-organizatsii',
  '/sotrudnichestvo-s-nami',
  '/kontakty',
];

const ARTICLE_PATH = '/statyi/ispolzovanie-meridianov-pri-kraniosakralnoj-terapii';
const SEMINAR_PATH = '/institut-klinicheskoy-prikladnoy-kineziologii/prikladnaya-kineziologiya/osnovy-manualnogo-myshechnogo-testirovaniya';

type PageSnapshot = {
  status: number;
  html: string;
};

const remoteCache = new Map<string, Promise<PageSnapshot>>();
const localCache = new Map<string, PageSnapshot>();
let remoteOriginReachable = false;

function localFileForPath(path: string): string {
  if (path === '/') return join(DIST, 'index.html');
  return join(DIST, path.replace(/^\//, ''), 'index.html');
}

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTag(html: string, tag: string): string {
  const match = html.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return match ? stripTags(match[1]) : '';
}

function extractMeta(html: string, attr: 'name' | 'property', value: string): string {
  const regex = new RegExp(
    `<meta[^>]*${attr}=["']${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*content=["']([^"']+)["'][^>]*>`,
    'i',
  );
  const match = html.match(regex);
  return match?.[1] ?? '';
}

function extractCanonical(html: string): string {
  const match = html.match(/<link[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["'][^>]*>/i);
  return match?.[1] ?? '';
}

function extractInternalLinks(html: string): string[] {
  const matches = [...html.matchAll(/href=["'](\/[^"'#?]*)["']/g)];
  return [...new Set(matches.map((match) => match[1].replace(/\/$/, '') || '/'))];
}

function hasLegacyHashClass(html: string): boolean {
  return /class=["'][^"']*__[A-Za-z0-9_-]+/i.test(html);
}

async function fetchRemote(path: string): Promise<PageSnapshot> {
  let snapshot = remoteCache.get(path);
  if (!snapshot) {
    snapshot = (async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), REMOTE_FETCH_TIMEOUT_MS);

      try {
        const response = await fetch(ORIGINAL + path, { signal: controller.signal });
        return {
          status: response.status,
          html: response.ok ? await response.text() : '',
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          throw new Error(
            `Timed out fetching ${ORIGINAL}${path} after ${REMOTE_FETCH_TIMEOUT_MS}ms.`,
            { cause: error },
          );
        }

        if (error instanceof Error) {
          throw new Error(`Failed to fetch ${ORIGINAL}${path}: ${error.message}`, {
            cause: error,
          });
        }

        throw new Error(`Failed to fetch ${ORIGINAL}${path}.`, { cause: error });
      } finally {
        clearTimeout(timeout);
      }
    })();

    remoteCache.set(path, snapshot);
  }
  return snapshot;
}

function readLocal(path: string): PageSnapshot {
  const existing = localCache.get(path);
  if (existing) return existing;

  const file = localFileForPath(path);
  const snapshot = existsSync(file)
    ? { status: 200, html: readFileSync(file, 'utf-8') }
    : { status: 404, html: '' };

  localCache.set(path, snapshot);
  return snapshot;
}

beforeAll(() => {
  if (!existsSync(DIST)) {
    throw new Error('dist/ not found — run "npm run build" first, or use "npm run test:build".');
  }
});

beforeAll(async () => {
  if (!REMOTE_PARITY_ENABLED) {
    return;
  }

  try {
    const remote = await fetchRemote('/');
    remoteOriginReachable = remote.status < 400;
  } catch {
    remoteOriginReachable = false;
    if (STRICT_REMOTE_PARITY) {
      throw new Error(`Remote parity source ${ORIGINAL} is not reachable.`);
    }
  }
});

describe('Parity audit against original site', () => {
  it('all key pages exist locally', () => {
    for (const path of KEY_PAGES) {
      expect(readLocal(path).status, `Local ${path} status`).toBe(200);
    }
  });

  it('all key pages exist on original when remote parity is available', async () => {
    if (!REMOTE_PARITY_ENABLED || !remoteOriginReachable) {
      return;
    }

    const checks = await Promise.all(KEY_PAGES.map(async (path) => ({
      path,
      remote: await fetchRemote(path),
    })));

    for (const check of checks) {
      expect(check.remote.status, `Original ${check.path} status`).toBeLessThan(400);
    }
  });

  it('key pages keep title, h1 and meta description', () => {
    for (const path of KEY_PAGES) {
      const html = readLocal(path).html;
      expect(extractTag(html, 'title').length, `${path} title`).toBeGreaterThan(0);
      expect(extractTag(html, 'h1').length, `${path} h1`).toBeGreaterThan(0);
      expect(extractMeta(html, 'name', 'description').length, `${path} meta description`).toBeGreaterThan(0);
    }
  });

  it('homepage keeps expected navigation targets', () => {
    const links = extractInternalLinks(readLocal('/').html);
    for (const target of EXPECTED_NAV_TARGETS) {
      expect(links, `Missing nav target ${target}`).toContain(target);
    }
  });

  it('homepage footer keeps contacts and social links', () => {
    const html = readLocal('/').html;
    expect(html).toContain(CITY_PHONE);
    expect(html).toContain('info@ikpk.su');
    // Ужесточено change social-accounts, задача 2.10: «хоть что-нибудь из четырёх
    // хостов» оставалось зелёным после снятия трёх сетей. Проверяем все четыре
    // принятых адреса, а не дизъюнкцию хостов.
    expect(html).toContain('https://vk.com/clubikpk');
    expect(html).toContain('https://www.youtube.com/user/TheKinesiology');
    expect(html).toContain('https://t.me/ikpk_spb');
    expect(html).toContain('https://rutube.ru/channel/30422569/');
  });

  it('homepage keeps canonical, OG, JSON-LD and analytics markers', () => {
    const html = readLocal('/').html;
    expect(extractCanonical(html)).toContain('ikpk.su');
    expect(extractMeta(html, 'property', 'og:title').length).toBeGreaterThan(0);
    expect(html).toContain('application/ld+json');
    expect(html).toContain('EducationalOrganization');
    expect(html).toContain('39506315');
    expect(html).toContain('mc.yandex.ru/metrika');
  });

  it('homepage keeps mandatory content sections', () => {
    const text = stripTags(readLocal('/').html);
    expect(text).toContain('Наши преимущества');
    expect(text).toContain('Наш подход к обучению');
    expect(text).toContain('Наши программы');
    expect(text).toContain('Подпишитесь на наши новости');
    // Текст карточки заменён владельцем 2026-09-06 на предложенный заказчиком (вход
    // docs/client-input-2026-09-04.md); институты остаются те же, формулировка про
    // «единственного представителя» больше не проверяется этим тестом.
    expect(text).toContain('Института Барраля (Франция) и Института Апледжера (США)');
  });

  it('article page keeps rich content and Article JSON-LD', () => {
    const html = readLocal(ARTICLE_PATH).html;
    expect(/class="[^"]*\brich-content\b/i.test(html)).toBe(true);
    expect(/<(h2|h3|ul|ol|strong|em|a )/i.test(html)).toBe(true);
    expect(html).toContain('"@type":"Article"');
  });

  // Название и первые два утверждения переформулированы 23.08.2026: расписание
  // переехало в боковую колонку (D3), поэтому «inline schedule» и «сайдбара нет»
  // читались бы как замысел, которому продукт противоречит. Предмет этих двух
  // проверок и раньше был другой — не «нет сайдбара», а «нет РАЗМЕТКИ СТАРОГО САЙТА»:
  // `seminar-sidebar` и `sidebar-price` — классы живого ikpk.su, и совпадение по имени
  // класса ничего не говорит о том, есть ли у нас боковая колонка. Теперь это
  // написано, а не подразумевается.
  it('seminar page keeps schedule block and rich content, without legacy markup', () => {
    const html = readLocal(SEMINAR_PATH).html;
    expect(html).not.toContain('seminar-sidebar');
    expect(html).not.toContain('sidebar-price');
    expect(html).toContain('data-testid="seminar-schedule"');
    expect(html).toContain('Расписание');
    expect(html).toContain('Показать все');
    expect(html).toContain('seminar-content');
  });

  it('controlled seminar schedule matches its source, build clock and occurrence format', async () => {
    const fixture = buildSeminarDatesFixture({ onlineOccurrenceIds: [25] });
    try {
      vi.stubEnv('CONTENT_SNAPSHOT_DIR', fixture.snapshotDir);
      vi.resetModules();
      const { getSeminars, getScheduleEntries, scheduleBelongsToSeminar, getPages } = await import('../src/lib/data');
      const { siteContactPhones } = await import('../src/lib/site-contact-phones');
      const contactPhones = siteContactPhones(getPages());
      const seminars = getSeminars(fixture.pages.group.legacy_id);
      const entries = getScheduleEntries();
      let online = 0;
      let inPerson = 0;
      let emptyPages = 0;
      for (const page of [fixture.pages.planned, fixture.pages.empty]) {
        const seminar = seminars.find((item) => item.slug === page.slug);
        expect(seminar).toBeTruthy();
        const route = join(fixture.pages.institute.slug, fixture.pages.group.slug, page.slug, 'index.html');
        const html = readFileSync(join(fixture.outDir, route), 'utf8');
        const upcoming = entries.filter((entry) => scheduleBelongsToSeminar(entry, seminar!)
          && entry.status === 'active' && isBeforeStart(entry, fixture.buildNow));
        const cards = findAll(html, (el) => attr(el, 'data-seminar-schedule-card') !== null);
        expect(cards.map((card) => attr(card, 'data-start-at')).sort())
          .toEqual(upcoming.map((entry) => entry.startAt).sort());
        const empty = findAll(html, (el) => attr(el, 'data-testid') === 'seminar-schedule-empty'
          && attr(el, 'hidden') === null);
        if (upcoming.length) {
          expect(empty).toHaveLength(0);
          for (const card of cards) {
            const entry = upcoming.find((item) => item.startAt === attr(card, 'data-start-at'))!;
            const label = entry.city?.name === 'Онлайн' ? 'Записаться на вебинар' : 'Записаться на семинар';
            const actions = [...walk(card)].filter((el) => attr(el, 'class')?.split(/\s+/).includes('seminar-register-link'));
            expect(actions).toHaveLength(1);
            expect(textOf(actions[0])).toBe(label);
            if (entry.city?.name === 'Онлайн') online++; else inPerson++;
          }
        } else {
          emptyPages++;
          expect(empty).toHaveLength(1);
          expect(textOf(empty[0])).toContain('Даты пока не назначены');
          const phones = [...walk(empty[0])].map((el) => attr(el, 'href'));
          expect(phones).toContain(contactPhones.center.href);
          expect(phones).toContain(contactPhones.manager.href);
        }
      }
      expect(online).toBeGreaterThan(0);
      expect(inPerson).toBeGreaterThan(0);
      expect(emptyPages).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
      fixture.close();
    }
  }, 150_000);

  it('static pages keep contact blocks and details sections', () => {
    const contacts = readLocal('/kontakty').html;
    const svedeniya = readLocal('/svedeniya-ob-obrazovatelnoy-organizatsii').html;
    const cooperation = readLocal('/sotrudnichestvo-s-nami').html;

    expect(contacts).toContain('contact-shell');
    expect(contacts).toContain('info@ikpk.su');
    expect(svedeniya).toContain('<details');
    expect(cooperation).toContain('cta');
  });

  it('key local pages do not render legacy CSS hash classes', () => {
    for (const path of ['/', '/statyi', '/kontakty', '/oplata', '/svedeniya-ob-obrazovatelnoy-organizatsii', '/sotrudnichestvo-s-nami']) {
      expect(hasLegacyHashClass(readLocal(path).html), `Legacy hash classes on ${path}`).toBe(false);
    }
    expect(hasLegacyHashClass(readLocal(ARTICLE_PATH).html), 'Legacy hash classes on article').toBe(false);
    expect(hasLegacyHashClass(readLocal(SEMINAR_PATH).html), 'Legacy hash classes on seminar').toBe(false);
  });

  // Проверка равенства h1 главной снята намеренно: редизайн главной (PR #22/#23,
  // 2026-07-20, вариант D) изменил заголовок ("Обучение прикладной кинезиологии…"
  // вместо legacy "Институт клинической прикладной кинез…") — расхождение больше не
  // паритет, а принятое решение, и держать здесь ослабленную проверку смысла не имеет.

  // Снято при переходе nightly parity-remote на закреплённый снимок (cms-content-publication, 5.2c):
  // локальный h1 из фикстуры больше не связан источником с живым ikpk.su — сравнение стало бы
  // случайным. Структурные проверки паритета выше остаются.
  it.skip('original and local contacts page keep the same primary heading', async () => {
    if (!REMOTE_PARITY_ENABLED || !remoteOriginReachable) {
      return;
    }

    const remote = await fetchRemote('/kontakty');
    const local = readLocal('/kontakty');
    expect(extractTag(local.html, 'h1')).toBe(extractTag(remote.html, 'h1'));
  });
});
