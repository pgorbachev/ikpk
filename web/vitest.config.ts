import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const webRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(webRoot, '..');

export default defineConfig({
  server: {
    fs: { allow: [webRoot, repoRoot] },
  },
  test: {
    setupFiles: ['tests/helpers/ensure-tsx-root.ts'],
    testTimeout: 20_000,
    include: ['tests/**/*.test.ts'],
    exclude: [
      // Astro Container tests use the dedicated render config.
      'tests/home-people.render.test.ts',
      'tests/demo193-profile.render.test.ts',
      // Live publication assertions need the captured snapshot and completed artifact.
      'tests/publication/snapshot.test.ts',
      'tests/publication/build.test.ts',
      'tests/publication/destination.test.ts',
      'tests/publication/payment-absence.test.ts',
      'tests/publication/payment-readiness.test.ts',
      'tests/publication/payment-preflight.test.ts',
      // dist-зависимые тесты — только в vitest.build.config.ts (после сборки)
      'tests/article-catalog.test.ts',
      'tests/perf-a11y.test.ts',
      'tests/parity-compare.test.ts',
      'tests/media-migration.test.ts',
      'tests/content-quality.test.ts',
      'tests/seo-package.test.ts',
      'tests/payment-characterization.test.ts',
      'tests/payment-form-dist.test.ts',
      'tests/payment-role-dist.test.ts',
      'tests/site-copy.test.ts',
      'tests/social-accounts-ci-dist.test.ts',
      // Предмет — вывод сборки РОЛИ `stand`, конфигурация vitest.stand.config.ts
      // (запускается через npm run test:stand, который его сначала собирает).
      'tests/social-accounts-stand-dist.test.ts',
      // Предмет — вывод ДЕМО-сборки, конфигурация vitest.demo.config.ts
      // (запускается через npm run test:demo, который его сначала собирает).
      'tests/demo-output.test.ts',
      'tests/demo-prototypes.test.ts',
      'tests/demo-payment-form.test.ts',
      'tests/preview-role-dist.test.ts',
      'tests/social-accounts-preview-dist.test.ts',
      'tests/rich-content-canary.demo.test.ts',
      'tests/rich-content-hazard.demo.test.ts',
      'tests/schedule-month-dist.test.ts',
      'tests/rich-content-canary.build.test.ts',
      'tests/rich-content-hazard.build.test.ts',
      'tests/rich-content-migration.build.test.ts',
      'tests/organization-content-snapshot.build.test.ts',
      // Предмет — собранное дерево и снимок, которым оно собрано (change
      // cms-content-publication). Без сборки проверять нечего, поэтому файл живёт
      // в наборе vitest.build.config.ts, как остальные *.build.test.ts.
      'tests/cms-article-catalog-snapshot.build.test.ts',
      // Предмет — собранное дерево и манифест производных (спека cms-media-pipeline):
      // без сборки проверять нечего.
      'tests/cms-media-derivatives.build.test.ts',
      // Внешние виджеты: у каждого файла свой предмет — боевой вывод и демо-вывод, —
      // поэтому оба живут в специализированных конфигурациях, а не здесь.
      'tests/external-widgets-dist.test.ts',
      'tests/external-widgets-demo.test.ts',
      // Пробные сборки состояний конфигурации чата: предмет — каталоги вне репозитория,
      // но вызывать `astro build` можно только ПОСЛЕ обычной сборки (производные картинок
      // пробная сборка не пересобирает), поэтому файл идёт конфигурацией test:build.
      'tests/external-widgets-config-probe.test.ts',
      // Документ о персональных данных: предмет — СОБРАННАЯ страница, а не файл в
      // репозитории. До 2026-09-05 предметом был PDF в `public/terms`, и файл жил здесь;
      // после переезда документа на страницу он читает `dist` и в обычном прогоне падал бы
      // на «в сборке нет страницы» — то есть по причине, не имеющей к предмету отношения.
      'tests/external-widgets-privacy-doc.test.ts',
      'tests/seminar-dates.build.test.ts',
      'tests/seminar-dates.fixture-build.test.ts',
      'tests/article-list-controls.build.test.ts',
      // Предмет — собранный вывод: каталожные страницы и плоские адреса записей
      // (change cms-content-authoring-and-migration).
      'tests/cms-catalog-pages.build.test.ts',
      'tests/article-page-date.build.test.ts',
      // Предмет — собранные страницы книг и предложений (vitest.build.config.ts).
      'tests/books-offers.build.test.ts',
      // Проверяет собранную страницу книги на переданном snapshot fixture.
      'tests/book-seller-snapshot.build.test.ts',
      // Рендер компонента через Astro Container API — отдельная конфигурация
      // (vitest.render.config.ts), потому что `.astro` требует vite-плагина Astro.
      'tests/schedule-filters.render.test.ts',
      'tests/teacher-links.render.test.ts',
      'tests/seminar-price.render.test.ts',
      'tests/seminar-event-schema.render.test.ts',
      'tests/seminar-documents.render.test.ts',
      'tests/seminar-snapshot-occurrence.render.test.ts',
      'tests/seminar-duration-migration.render.test.ts',
      'tests/seminar-registration.render.test.ts',
      'tests/safe-href.render.test.ts',
      'tests/rich-content-render.test.ts',
      'tests/seminar-snapshot-fields.render.test.ts',
      'tests/footer-snapshot-clock.render.test.ts',
      'tests/maintenance-notice.render.test.ts',
      'tests/article-body-render.render.test.ts',
      // Private migration evidence uses Astro and separately supplied source data.
      // Keep it in vitest.migration.config.ts, not the ordinary unit transform.
      'tests/seminar-real-migration.migration.test.ts',
      'tests/seminar-separate-fields.migration.test.ts',
      // Одноразовые Docker-контейнеры провижининга. Запускаются последовательно
      // отдельным обязательным шагом workflow Tests, чтобы не смешивать их очистку
      // с параллельным набором; конфиг задаёт bounded срок и артефакты диагностики.
      'tests/trial-environment.test.ts',
      'tests/server-provisioning-container.test.ts',
      'tests/server-provisioning-verify.test.ts',
    ],
  },
});
