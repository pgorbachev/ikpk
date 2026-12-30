import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishPaymentTerms } from '../scripts/lib/payment-terms-release';
import { getPaymentTerms } from '../src/lib/payment-terms';

const temporary: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const offerText = 'Принимаю условия публичной оферты на оказание платных образовательных услуг.';
const consentText = 'Согласен на обработку персональных данных для приёма и обработки платежа за обучение, включая передачу необходимых данных ЮKassa. ИКПК бессрочно хранит записи о подтверждениях в журналах сайта';
const offerUrl = '/documents/publichnaya-oferta-s-pechatyu.pdf';
const privacyUrl = '/politika-konfidencialnosti';
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const pdf = '%PDF-synthetic';
const policy = '<article class="section legal"><h1>Политика</h1><p>Условия <b>передачи</b></p><ol><li>Сайт <a href="/abc">ИКПК</a></li></ol></article>';
function fixture() {
  mkdirSync(join(process.cwd(), '.astro'), { recursive: true });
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
  vi.stubEnv('WEB_PAYMENT_CONFIRMATION_MAIL', '0');
  vi.stubEnv('PAYMENTS_TERMS_DIR', target);
  return { root, dist, target, html, privacy, build, publish: () => publishPaymentTerms(root, dist) };
}

it('связывает HTML, PDF с печатью и текст текущей политики с одной приватной редакцией', () => {
  const { dist, target, html, privacy, build } = fixture();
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
  expect(manifest).toBe(JSON.stringify({ mailEnabled: false, offerText, consentText, mailConsentText: getPaymentTerms().mailConsentText, offerLabel: 'Публичная оферта',
    privacyLabel: 'Политика конфиденциальности', offerUrl, privacyUrl, offerSha256: sha(pdf), privacySha256: sha(text) }));
  expect(readFileSync(html, 'utf8')).toContain(`data-terms-revision="${sha(manifest)}"`);
  expect(readFileSync(join(target, 'pages.sha256'), 'utf8'))
    .toBe(sha(sha(readFileSync(html, 'utf8')) + sha(readFileSync(privacy, 'utf8'))));
  for (const file of ['manifest.json', 'offer.pdf', 'privacy.txt', 'pages.sha256']) expect(existsSync(join(dist, file))).toBe(false);
});

it('флаг сборки не включает отправку, обе редакции используют подписанный PDF из опубликованного снимка и исключают снятую редакцию', () => {
  const { dist, target, html, privacy, publish } = fixture();
  vi.stubEnv('WEB_PAYMENT_CONFIRMATION_MAIL', '1');
  const url = '/documents/site/' + 'a'.repeat(64) + '.pdf';
  const terms = getPaymentTerms(url);
  expect(terms.mailEnabled).toBe(false);
  expect(terms.consentText).toBe(consentText);
  expect(terms.mailConsentText).toContain('адресом электронной почты');
  expect(terms.mailConsentText).toContain('до 24 часов');
  mkdirSync(join(dist, 'documents/site'));
  writeFileSync(join(dist, url), pdf + '-new');
  writeFileSync(join(dist, '.ikpk-managed-pdfs.json'), JSON.stringify({ offerUrl: url }));
  writeFileSync(html, readFileSync(html, 'utf8').replace(offerUrl, url));
  writeFileSync(privacy, policy.replace('</article>',
    '<p class="legal-meta"><a href="/withdrawn.pdf">Старая</a></p><p hidden>Скрыто</p></article>'));
  publish();
  expect(statSync(target).mode & 0o777).toBe(0o700);
  expect(statSync(join(target, 'manifest.json')).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(target, 'offer.pdf'), 'utf8')).toBe(pdf + '-new');
  expect(readFileSync(join(target, 'privacy.txt'), 'utf8')).toBe('Политика\nУсловия передачи\n1. Сайт ИКПК (/abc)\n');
  expect(JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8'))).toMatchObject({
    offerUrl: url, mailEnabled: false, offerSha256: sha(pdf + '-new'), consentText, mailConsentText: terms.mailConsentText,
  });
});

it.each([
  [offerText, 'Другая редакция'],
  [privacyUrl, 'https://other.invalid'],
  [offerUrl, '/missing.pdf'],
  ['__IKPK_TERMS_REVISION__', 'stale'],
])('не разрешает подмену содержимого или ссылки %s', (before, after) => {
  const { html, publish, target } = fixture();
  writeFileSync(html, readFileSync(html, 'utf8').replace(before, after));
  expect(publish).toThrow(/Payment text or link mismatch|payment terms revision/);
  expect(existsSync(target)).toBe(false);
});

it('не допускает пустой политики, некорректного PDF и подмены вложений ссылками', () => {
  const { dist, target, publish, privacy } = fixture();
  writeFileSync(privacy, '<article class="legal"><h1>Заголовок</h1></article>');
  expect(publish).toThrow(/Empty payment privacy/);
  writeFileSync(privacy, policy);
  writeFileSync(join(dist, offerUrl), 'not pdf');
  expect(publish).toThrow(/Invalid signed offer/);
  rmSync(join(dist, offerUrl));
  symlinkSync(privacy, join(dist, offerUrl));
  expect(publish).toThrow(/Unsafe payment input/);
  expect(existsSync(target)).toBe(false);
});

it('закрывает прямую публикацию и выход через ссылку в общедоступный каталог', () => {
  const { dist, root, publish } = fixture();
  mkdirSync(join(root, 'public'));
  symlinkSync(dist, join(root, 'alias'));
  for (const dir of [dist, join(root, 'public'), join(root, 'alias')]) {
    vi.stubEnv('PAYMENTS_TERMS_DIR', join(dir, 'private'));
    expect(publish).toThrow(/outside public output/);
    expect(existsSync(join(dir, 'private'))).toBe(false);
  }
});

it.each(['demo', 'stand', 'demo193'])('закрывает запись в ещё не собранный профиль %s и через ссылку на его вывод', profile => {
  const { root, publish } = fixture();
  const output = join(root, `dist-${profile}`);
  vi.stubEnv('PAYMENTS_TERMS_DIR', join(output, 'private'));
  expect(publish).toThrow(/outside public output/);
  expect(existsSync(output)).toBe(false);
  mkdirSync(output);
  const alias = join(root, 'alias');
  symlinkSync(output, alias);
  vi.stubEnv('PAYMENTS_TERMS_DIR', join(alias, 'private'));
  expect(publish).toThrow(/outside public output/);
  expect(existsSync(join(output, 'private'))).toBe(false);
});

it('при смене текста политики привязывает другую ревизию, предыдущий выпуск не изменяется', () => {
  const first = fixture();
  first.publish();
  const previous = readFileSync(first.html, 'utf8');
  const next = fixture();
  writeFileSync(next.privacy, policy.replace('/abc', '/xyz'));
  next.publish();
  expect(previous).not.toEqual(readFileSync(next.html, 'utf8'));
  expect(readFileSync(first.html, 'utf8')).toEqual(previous);
});
