import { test, expect, type Page } from '@playwright/test';
import { installThirdPartyGuard } from './helpers/third-party-guard';
let fixture: { url: string; programPath: string; detailPaths: string[] };
test.beforeAll(() => {
  if (!process.env.IKPK_OCCURRENCE_TIME_FIXTURE) throw new Error('Controlled fixture was not built');
  fixture = JSON.parse(process.env.IKPK_OCCURRENCE_TIME_FIXTURE);
});
test.beforeEach(async ({ page }) => { await installThirdPartyGuard(page); });
async function open(page: Page, path: string, now: string) {
  await page.clock.install({ time: new Date(now) });
  await page.clock.pauseAt(new Date(now));
  expect((await page.goto(`${fixture.url}${path}`))?.status()).toBe(200);
}
const card = (page: Page, id: number) => page.locator('[data-schedule-item]').filter({ hasText: `Сеанс ${id}` });

test('local first day stays in November and expires at its +14 boundary without reload', async ({ page }) => {
  await open(page, '/raspisanie-i-tseny', '2026-10-31T10:29:59Z');
  const month = page.locator('[data-schedule-filter="month"]');
  await month.selectOption('2026-11');
  await expect(card(page, 71005)).toBeVisible();
  await expect(card(page, 71005)).toContainText('Начало в 00:30');
  await page.clock.runFor(1_000);
  await expect(card(page, 71005)).toBeHidden();
  await expect(card(page, 71001)).toBeVisible();
});

for (const [id, before, label] of [
  [71001, '2026-11-01T13:59:59Z', 'Начало в 19:00'],
  [71002, '2026-11-01T15:59:59Z', 'Начало в 19:00 МСК'],
  [71003, '2026-11-01T04:59:59Z', null],
  [71004, '2026-11-01T15:59:59Z', null],
] as const) {
  test(`schedule occurrence ${id} expires at its own boundary, blank time stays blank`, async ({ page }) => {
    await open(page, '/raspisanie-i-tseny', before);
    await expect(card(page, id)).toBeVisible();
    if (label) await expect(card(page, id)).toContainText(label);
    else await expect(card(page, id)).not.toContainText('Начало в');
    await page.clock.runFor(1_000);
    await expect(card(page, id)).toBeHidden();
  });
}

test('seminar panel uses its own clock and reconciles on focus', async ({ page }) => {
  await open(page, fixture.detailPaths[0], '2026-11-01T13:59:59Z');
  const offer = page.locator('[data-seminar-schedule-card]').filter({ hasText: 'Сеанс 71001' });
  await expect(offer).toBeVisible();
  await expect(offer).toContainText('Начало в 19:00');
  await page.clock.setSystemTime(new Date('2026-11-01T14:00:00Z'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(offer).toBeHidden();
});


test('legacy offline city inference survives program-page client projection', async ({ page }) => {
  await open(page, fixture.programPath, '2026-11-01T04:59:59Z');
  const card = page.locator('[data-testid="course-group-seminar-card"]').filter({ hasText: 'Наследуемая зона города' });
  const date = card.locator('[data-start-nearest]');
  await expect(date).toBeVisible();
  await page.clock.runFor(1_000);
  await expect(date).toBeHidden();
});
