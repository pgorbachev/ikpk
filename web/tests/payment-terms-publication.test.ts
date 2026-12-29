import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const offerText = 'Принимаю условия публичной оферты на оказание платных образовательных услуг.';
const consentText = 'Согласен на обработку персональных данных для приёма и обработки платежа за обучение, включая передачу необходимых данных ЮKassa. ИКПК бессрочно хранит записи о подтверждениях в журналах сайта.';
const offerUrl = '/documents/publichnaya-oferta-s-pechatyu.pdf';
const privacyUrl = '/politika-konfidencialnosti';
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const pdf = '%PDF-synthetic';
const policy = '<article class="section legal"><h1>Политика</h1><p>Условия <b>передачи</b></p><ol><li>Сайт <a href="/abc">ИКПК</a></li></ol></article>';
function fixture() {
  const root = mkdtempSync(join(process.cwd(), '.astro/payment-publication-'));
  temporary.push(root);
  const dist = join(root, 'dist');
  const target = join(root, 'private');
  for (const page of ['oplata', 'politika-konfidencialnosti', 'documents']) mkdirSync(join(dist, page), { recursive: true });
  const html = join(dist, 'oplata/index.html');
  const privacy = join(dist, privacyUrl, 'index.html');
  writeFileSync(join(dist, offerUrl), pdf);
  writeFileSync(join(root, 'snapshot.json'), '{"content":{}}');
  writeFileSync(privacy, '<nav>Меню</nav>' + policy);
  writeFileSync(html, `<div id="payment-dialog-root" data-terms-revision="__IKPK_TERMS_REVISION__">
    <label for="payment-offer"><span>${offerText} <a href="${offerUrl}">Публичная оферта</a></span></label>
    <label for="payment-consent"><span>${consentText} <a href="${privacyUrl}">Политика конфиденциальности</a></span></label></div>`);
  const build = (env = {}) => execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import config from './astro.config.mjs';
    import { pathToFileURL } from 'node:url';
    const hook = config.integrations.find(x => x.name === 'prepare-pdf-release');
    await hook.hooks['astro:build:done']({dir: pathToFileURL(process.env.TEST_DIR + '/')});
  `], { env: { ...process.env, WEB_PAYMENT_CONFIRMATION_MAIL: '0', PAYMENT_ROLE: 'stand', CONTENT_SNAPSHOT_DIR: root,
    TEST_DIR: dist, PAYMENTS_TERMS_DIR: target, ...env }, stdio: 'pipe' });
  return { dist, target, html, privacy, build };
}

it('связывает HTML, PDF с печатью и текст текущей политики с одной приватной редакцией', () => {
  const { dist, target, html, build } = fixture();
  build();
  expect(existsSync(join(target, 'manifest.json'))).toBe(true);
  expect(readFileSync(join(target, 'offer.pdf'), 'utf8')).toBe(pdf);
  const text = readFileSync(join(target, 'privacy.txt'), 'utf8');
  expect(text).toContain('Политика');
  expect(text).toContain('Условия передачи');
  expect(text).toContain('ИКПК');
  expect(text).toContain('/abc');
  expect(text).not.toContain('Меню');
  const manifest = readFileSync(join(target, 'manifest.json'), 'utf8');
  expect(manifest).toBe(JSON.stringify({ mailEnabled: false, offerText, consentText, offerLabel: 'Публичная оферта',
    privacyLabel: 'Политика конфиденциальности', offerUrl, privacyUrl, offerSha256: sha(pdf), privacySha256: sha(text) }));
  expect(readFileSync(html, 'utf8')).toContain(`data-terms-revision="${sha(manifest)}"`);
  for (const file of ['manifest.json', 'offer.pdf', 'privacy.txt']) expect(existsSync(join(dist, file))).toBe(false);
});
