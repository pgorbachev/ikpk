import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../..');
const require = createRequire(import.meta.url);
const { chromium } = createRequire(join(root, '../web/package.json'))('playwright');

test(
  'Почта в админке Strapi проверяет настройки и отправляет тест только по отдельному запросу',
  { timeout: 360_000 },
  async t => {
    const temp = mkdtempSync(join(tmpdir(), 'ikpk-mail-admin-'));
    const calls = [];
    const mode = { enabled: false, version: 0, ready: false };
    const stub = createServer((req, res) => {
      req.resume();
      const op = req.url.split('/').at(-1);
      if (op === 'mode') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(mode));
        return;
      }
      if (op === 'recipient') mode.ready = true;
      if (op === 'automatic') {
        mode.enabled = !mode.enabled;
        mode.version++;
      }
      calls.push(op);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: op === 'check' ? 'checked' : op === 'test' ? 'accepted' : 'applied' }));
    });
    let app, browser;
    t.after(async () => {
      await browser?.close();
      await app?.destroy();
      stub.close();
      rmSync(temp, { recursive: true, force: true });
    });
    await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
    if (!process.env.E2E_REUSE_ADMIN_BUILD)
      execFileSync(join(root, 'node_modules/.bin/strapi'), ['build'], {
        cwd: root,
        stdio: 'inherit',
        env: { ...process.env, NODE_ENV: 'production', STRAPI_TELEMETRY_DISABLED: 'true' },
      });
    Object.assign(process.env, {
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: '0',
      STRAPI_TELEMETRY_DISABLED: 'true',
      APP_KEYS: 'test-a,test-b',
      ADMIN_JWT_SECRET: 'mail-admin',
      JWT_SECRET: 'mail-jwt',
      API_TOKEN_SALT: 'mail-api',
      TRANSFER_TOKEN_SALT: 'mail-transfer',
      ENCRYPTION_KEY: 'mail-encryption',
      DATABASE_CLIENT: 'sqlite',
      DATABASE_FILENAME: join(temp, 'db.sqlite'),
      CMS_MAIL_DIR: temp,
      CMS_MAIL_KEY: randomBytes(32).toString('base64'),
      CMS_MAIL_TOKEN: 'c'.repeat(48),
      PAYMENTS_MAIL_TOKEN: 'p'.repeat(48),
      CMS_MAIL_RECIPIENTS: 'info@ikpk.su',
      PAYMENTS_MAIL_URL: 'http://127.0.0.1:' + stub.address().port,
    });
    for (const key of [
      'CMS_MAIL_CONNECTION_ADMINS',
      'CMS_MAIL_RECIPIENT_ADMINS',
      'CONTENT_ADMIN_EMAIL',
      'CONTENT_ADMIN_PASSWORD',
      'CMS_TOKEN',
      'IKPK_ENABLE_CAPTURE_TOKEN_BOOTSTRAP',
    ])
      delete process.env[key];
    mkdirSync(join(root, 'public/uploads'), { recursive: true });
    app = require('@strapi/strapi').createStrapi({ appDir: root, distDir: join(root, 'dist') });
    await app.load();
    app.config.set('admin.autoOpen', false);
    await app.listen();
    const base = 'http://127.0.0.1:' + app.server.httpServer.address().port;
    const role = await app.service('admin::role').findOne({ code: 'strapi-super-admin' });
    const email = 'mail-admin@example.invalid';
    const password = 'Mail-test-only-password-2035';
    const account = await app
      .service('admin::user')
      .create({
        email,
        password,
        firstname: 'Test',
        lastname: 'Mail',
        isActive: true,
        preferedLanguage: 'ru',
        roles: [role.id],
      });
    browser = await chromium.launch();
    const page = await browser.newPage({ locale: 'ru-RU', extraHTTPHeaders: { 'x-forwarded-proto': 'https' } });
    page.setDefaultTimeout(15_000);
    await page.route('**/*', route =>
      route
        .request()
        .url()
        .startsWith(base + '/')
        ? route.continue()
        : route.abort(),
    );
    await page.goto(base + '/admin/auth/login');
    await page.locator('input[name="email"]').fill(email);
    await page.locator('input[name="password"]').fill(password);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL(/\/admin(?!\/auth)/);
    await page.goto(base + '/admin/settings/payment-mail');
    const button = name => page.getByRole('button', { name, exact: true });
    await page.getByRole('link', { name: 'Почта', exact: true }).waitFor();
    for (const field of ['host', 'port', 'login', 'password']) {
      assert.ok(await page.locator('input[name="' + field + '"]').isEditable(), field);
    }
    const enable = button('Включить автоматическую отправку');
    await page.getByText('Автоматическая отправка выключена', { exact: true }).waitFor();
    assert.equal(await enable.isDisabled(), true);
    assert.equal(await page.locator('input[name="host"]').inputValue(), 'smtp.yandex.ru');
    assert.equal(await page.locator('input[name="port"]').inputValue(), '465');
    assert.equal(await page.locator('input[name="login"]').inputValue(), 'no-reply@ikpk.su');
    assert.equal(await page.locator('input[name="password"]').inputValue(), '');
    await page.locator('input[name="password"]').fill('temporary-app-password');
    await button('Проверить подключение').click();
    await page.getByText('Проверено.', { exact: false }).waitFor();
    assert.equal(await button('Отправить тестовое письмо').isDisabled(), true);
    assert.deepEqual(calls, ['check']);
    await button('Применить').click();
    await button('Подтвердить получателя').click();
    await button('Отправить тестовое письмо').click();
    await page.getByText('Принято SMTP.', { exact: false }).waitFor();
    assert.deepEqual(calls, ['check', 'apply', 'recipient', 'test']);
    assert.equal(await enable.isDisabled(), true);
    await page.getByRole('checkbox', { name: /Согласованы/ }).check();
    await enable.click();
    await page.getByText('Автоматическая отправка включена', { exact: true }).waitFor();
    await page.getByText(/Ожидающие письма будут отменены/).waitFor();
    mode.ready = false;
    await button('Обновить состояние').click();
    await button('Выключить автоматическую отправку').click();
    await page.getByText('Автоматическая отправка выключена', { exact: true }).waitFor();
    assert.deepEqual(calls.slice(4), ['automatic', 'automatic']);
    await page.locator('input[name="password"]').fill('second-test-password');
    assert.equal(await button('Отправить тестовое письмо').isDisabled(), true);
    const unauthorized = await page.request.get(base + '/internal/mail/config');
    assert.equal(unauthorized.status(), 403);
    const config = await page.request.get(base + '/internal/mail/config', {
      headers: { authorization: 'Bearer ' + process.env.CMS_MAIL_TOKEN },
    });
    assert.equal(config.status(), 200);
    assert.equal(config.headers()['cache-control'], 'no-store');
    assert.equal((await config.json()).recipient.address, 'info@ikpk.su');

    // Reading roles must not expose the mail menu or allow editing in an already open tab.
    const reader = await app.service('admin::role').create({ code: 'role-reader', name: 'Role reader' });
    await app.db.query('admin::permission').create({ data: {
      action: 'admin::roles.read', subject: null, properties: {}, conditions: [], role: reader.id,
    } });
    await app.db.query('admin::user').update({ where: { id: account.id }, data: { roles: [reader.id] } });
    const denied = page.waitForResponse(r => r.url() === base + '/admin/payment-mail/check');
    await button('Проверить подключение').click();
    assert.equal((await denied).status(), 403);
    await page.getByText('Нет доступа к настройкам почты. Обновите состояние.').waitFor();
    assert.equal(await page.locator('input[name="password"]').count(), 0);
    assert.deepEqual(calls, ['check', 'apply', 'recipient', 'test', 'automatic', 'automatic']);
    await page.goto(base + '/admin/settings/roles');
    await page.locator('a[href="/admin/settings/roles"]').waitFor();
    const mail = page.getByRole('link', { name: 'Почта', exact: true });
    assert.equal(await mail.count(), 0);

    await app.db.query('admin::user').update({ where: { id: account.id }, data: { roles: [reader.id, role.id] } });
    await page.reload();
    await mail.click();
    assert.ok(await page.locator('input[name="password"]').isEditable());

    await app.db.query('admin::user').update({ where: { id: account.id }, data: { blocked: true } });
    await page.goto(base + '/admin/settings/roles');
    await page.locator('a[href="/admin/settings/roles"]').waitFor();
    assert.equal(await mail.count(), 0);
    assert.deepEqual(calls, ['check', 'apply', 'recipient', 'test', 'automatic', 'automatic']);
  },
);
