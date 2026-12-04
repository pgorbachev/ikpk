// @ts-check
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import { DEMO193_ORIGIN } from './scripts/demo193-profile.mjs';
import { serializeSitemapEntry, omitSitemapIndexLastmod } from './src/lib/sitemap-lastmod-serializer.mjs';
import { teacherPageHref } from './src/lib/teacher-page-href.ts';
import { publishManagedPdfRelease } from './scripts/lib/managed-pdf-release.ts';

const demoOutput = process.env.DEMO_OUTPUT === '1';
const demoProfile = String(process.env.DEMO_PROFILE ?? '').trim();
const demoSite = process.env.DEMO_SITE_URL ?? 'https://194.226.99.10';
const initialProdProfile = process.env.INITIAL_PROD_PROFILE === '1';
const initialProdChatLoader = 'https://cdn-ru.bitrix24.ru/b35315886/crm/site_button/loader_2_siutnh.js';
const staging194StaticMainChat = process.env.CHAT_LOADER_PROFILE === 'staging194-static-main';
const staging194ManagedPdfReceiver = process.env.STAGING194_MANAGED_PDF_RECEIVER;
const registrationLinks = process.env.STAGING194_REGISTRATION_LINKS;
if (staging194ManagedPdfReceiver !== undefined &&
    (staging194ManagedPdfReceiver !== '1' || demoProfile !== 'demo193' ||
     demoSite !== 'https://194.226.99.10' || process.env.DEMO_OUTPUT || initialProdProfile ||
     process.env.PAYMENT_ROLE !== 'ci' || process.env.DEPLOY_MODE !== 'stand' ||
     process.env.DEMO_FORMS !== 'stub' || process.env.CHAT_OFFLINE_MESSAGE !== 'absent')) {
  throw new Error('payment-disabled managed PDF receiver is restricted to the approved staging194 CI build');
}
if (registrationLinks !== undefined &&
    (registrationLinks !== '1' || demoProfile !== 'demo193' || demoSite !== DEMO193_ORIGIN ||
     process.env.DEMO_OUTPUT || initialProdProfile || process.env.PAYMENT_ROLE !== 'ci' ||
     process.env.DEPLOY_MODE !== 'stand' || process.env.DEMO_FORMS !== 'stub' ||
     process.env.CHAT_LOADER_SRC !== 'none' || process.env.CHAT_OFFLINE_MESSAGE !== 'absent' ||
     process.env.CHAT_LOADER_PROFILE || process.env.CHAT_LOADER_FALLBACK || process.env.PAYMENT_ENDPOINT_PROD ||
     process.env.PAYMENT_ENDPOINT_STAND || process.env.PAYMENT_ENDPOINT_DEMO)) {
  throw new Error('staging194 registration links require the isolated demo193 build profile');
}
if (demoProfile && demoProfile !== 'demo193') {
  throw new Error('DEMO_PROFILE must be the approved demo193 profile');
}
if (initialProdProfile && (demoProfile || demoOutput || process.env.DEPLOY_MODE !== 'prod'
    || process.env.PAYMENT_ROLE !== 'prod' || !process.env.PAYMENT_ENDPOINT_PROD
    || process.env.DEMO_FORMS || process.env.CHAT_LOADER_SRC !== initialProdChatLoader
    || process.env.CHAT_OFFLINE_MESSAGE)) {
  throw new Error('initial production profile requires the production origin/payment runtime without demo flags');
}
if (demoProfile === 'demo193') {
  const expectedDemoChatLoader = staging194StaticMainChat ? initialProdChatLoader : 'none';
  if (demoOutput || process.env.DEMO_FORMS !== 'stub' || process.env.PAYMENT_ROLE !== 'ci' ||
      process.env.DEPLOY_MODE !== 'stand' || process.env.CHAT_LOADER_SRC !== expectedDemoChatLoader ||
      (process.env.CHAT_LOADER_PROFILE && !staging194StaticMainChat) ||
      process.env.CHAT_OFFLINE_MESSAGE !== 'absent') {
    throw new Error('demo193 profile has unsafe or conflicting build flags');
  }
}
if (demoOutput || demoProfile === 'demo193') {
  let parsedDemoSite;
  try {
    parsedDemoSite = new URL(demoSite);
  } catch {
    throw new Error('DEMO_SITE_URL must be the approved HTTPS demo origin');
  }
  const approvedDemoOrigin = 'https://194.226.99.10';
  if (parsedDemoSite.origin !== approvedDemoOrigin || parsedDemoSite.pathname !== '/' || parsedDemoSite.search || parsedDemoSite.hash || parsedDemoSite.username || parsedDemoSite.password) {
    throw new Error('DEMO_SITE_URL must be the approved HTTPS demo origin');
  }
}
if (initialProdProfile) {
  let endpoint;
  try { endpoint = new URL(process.env.PAYMENT_ENDPOINT_PROD ?? ''); } catch { throw new Error('PAYMENT_ENDPOINT_PROD must be an absolute HTTPS URL'); }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) {
    throw new Error('PAYMENT_ENDPOINT_PROD must be an absolute HTTPS URL without credentials');
  }
}

const webRoot = dirname(fileURLToPath(import.meta.url));
const snapshotPath = [process.env.CONTENT_SNAPSHOT_DIR, join(webRoot, '.snapshot'), join(webRoot, '..', 'fixtures', 'content-snapshot')]
  .map((directory) => directory && join(directory, 'snapshot.json'))
  .find((file) => file && existsSync(file));
/** @type {{hidden_from_listings?: boolean, slug?: string, institute_legacy_id?: string}[]} */
const teachers = snapshotPath ? JSON.parse(readFileSync(snapshotPath, 'utf8')).content?.types?.teachers ?? [] : [];
const hiddenCanonicalTeacherPaths = new Set(teachers
  .filter((teacher) => teacher.hidden_from_listings === true)
  .map(teacherPageHref)
  .filter((path) => path !== null));
/** @param {string} page */
const isHiddenCanonicalTeacher = (page) => {
  try { return hiddenCanonicalTeacherPaths.has(new URL(page).pathname.replace(/\/$/, '') || '/'); }
  catch { return false; }
};

// Сборка без оплаты (роль `ci`, в том числе обычный `npm run build`) форму не
// рисует, и ссылки на экземпляр с печатью в ней нет. Файл при этом копируется
// из public/ в вывод и остаётся недостижимым — гейт «PDF без ссылки» это
// краснит. На стенде и в preview форма есть, файл остаётся.
/** @param {{ dir: URL }} options */
function preparePdfRelease(options) {
  const role = String(process.env.PAYMENT_ROLE ?? '').trim();
  const paymentEnabled = role !== '' && role !== 'ci';
  const dist = fileURLToPath(options.dir);
  if (!snapshotPath) throw new Error('PDF release requires a content snapshot');
  if (publishManagedPdfRelease({ snapshotPath, dist, paymentEnabled, siteUrl: new URL(demoProfile || demoOutput ? demoSite : 'https://ikpk.su') })) return;
  if (!paymentEnabled) rmSync(join(dist, 'documents', 'publichnaya-oferta-s-pechatyu.pdf'), { force: true });
}

function preparePdfReleaseIntegration() {
  return {
    name: 'prepare-pdf-release',
    hooks: {
      'astro:build:done': preparePdfRelease,
    },
  };
}

/** @returns {import('astro').AstroIntegration} */
function seminarBuildClock() {
  let buildNow = '';
  return {
    name: 'seminar-build-clock',
    hooks: {
      'astro:build:start': () => {
        const clock = new Date(process.env.SEMINAR_BUILD_NOW || Date.now());
        if (!Number.isFinite(clock.getTime())) throw new Error('Invalid SEMINAR_BUILD_NOW');
        buildNow = clock.toISOString();
        process.env.SEMINAR_BUILD_NOW = buildNow;
      },
      'astro:build:done': ({ dir }) => {
        writeFileSync(new URL('.ikpk-seminar-build-clock', dir), `${buildNow}\n`);
      },
    },
  };
}
/**
 * Детальные плоские страницы каталогов (`/instituty/<slug>` и парные под
 * programmy/seminary/specialisty) — noindex-дубли иерархических страниц (см.
 * `web/src/pages/instituty/[slug].astro`), а не отдельный индексируемый
 * контент. Сам каталог-список (`/instituty` без сегмента) под это правило не
 * попадает: он не noindex.
 *
 * Интеграция sitemap строит карту по маршрутам сборки и не читает мета-тег
 * `noindex` со страницы — без этого фильтра плоские noindex-адреса всё равно
 * оказались бы в карте.
 */
/** @param {string} page */
const isNoindexFlatDetail = (page) => /\/(instituty|programmy|seminary|specialisty)\/[^/]+\/?$/.test(page);

export default defineConfig({
  site: demoProfile === 'demo193' || demoOutput ? demoSite : 'https://ikpk.su',
  integrations: [
    seminarBuildClock(),
    preparePdfReleaseIntegration(),
    sitemap({
      // Вне карты сайта:
      // - /preview/* — noindex-черновики вариантов;
      // - /demo-zayavka — заглушка форм демо-стенда, существует только в сборке с
      //   DEMO_FORMS и помечена noindex. Приглашать краулера на noindex-страницу
      //   значит тратить его бюджет и подавать противоречивые сигналы.
      //
      // Иерархические подстраницы институтов (`/<институт>/<программа>` и
      // глубже) сюда НЕ добавлены, хотя у записей уже есть плоские адреса
      // (`/instituty/…`, `/programmy/…`, `/seminary/…`, `/specialisty/…`,
      // change `cms-content-authoring-and-migration`, D9): те плоские адреса
      // сегодня noindex-дубли (см. `web/src/pages/instituty/[slug].astro` и
      // парные файлы) — у них нет канонической замены до переключения
      // источника сборки (`cms-content-publication`). Убрать иерархический
      // адрес из карты раньше появления замены значило бы снять сигнал
      // sitemap с единственного индексируемого адреса записи без всякой
      // выгоды. Фильтр по институтам вернётся сюда, когда плоские адреса
      // перестанут быть noindex.
      filter: (page) =>
        !page.includes('/sitemap') &&
        !page.includes('/preview/') &&
        !page.includes('/demo-zayavka') &&
        !page.includes('/rich-content-canary') &&
        !isHiddenCanonicalTeacher(page) &&
        !isNoindexFlatDetail(page),
      serialize: (item) => serializeSitemapEntry(item),
    }),
    omitSitemapIndexLastmod(),
  ],
  // Astro's own cache defaults to node_modules/.astro, read-only on production
  // refresh. Since 7.4 `astro sync` writes its `vite-sync/` deps there, ignoring
  // vite.cacheDir. Keep it in the writable workspace (TD-78).
  cacheDir: join(webRoot, '.astro', 'cache'),
  output: 'static',
  // Старый сайт адресует страницы без завершающего слэша (ikpk.su/kontakty).
  // Раскладку файлов оставляем каталогами: nginx отдаёт /kontakty напрямую из
  // /kontakty/index.html, если в try_files поставить $uri/index.html ПЕРЕД
  // $uri/ — иначе он редиректит на вариант со слэшем и смысл теряется.
  trailingSlash: 'never',
  vite: {
    // `node_modules` can point at an immutable shared dependency release. Keep
    // Vite's prebundle cache in the writable workspace instead of following it.
    cacheDir: join(webRoot, '.astro', 'vite-cache'),
    build: {
      // Vite 8 минифицирует CSS через lightningcss, который по умолчанию
      // переписывает медиазапросы в range-синтаксис: (max-width:640px) →
      // (width<=640px). Он требует Safari 16.4+ / Chrome 104+ / Firefox 63+,
      // то есть на старых iOS (iPhone 6s/7 доживают на iOS 15) ВСЕ брейкпоинты
      // молча перестают применяться и телефон получает десктопную вёрстку.
      // Playwright-compat это не ловит: у него всегда свежий WebKit независимо
      // от имени профиля устройства. Поэтому явно фиксируем целевые браузеры.
      cssTarget: ['chrome90', 'edge90', 'firefox90', 'safari14'],
    },
  },
});
