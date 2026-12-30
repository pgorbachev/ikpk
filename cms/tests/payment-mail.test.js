import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import app from '../src/index.ts';

const password = 'fake-private-value';
const profile = {
  host: 'smtp.yandex.ru',
  port: 465,
  secure: true,
  auth: 'app-password',
  login: 'no-reply@ikpk.su',
  from: 'no-reply@ikpk.su',
};
const check = { version: 0, ...profile, password };
const recipient = { version: 0, address: 'info@ikpk.su' };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ikpk-payment-mail-'));
  const env = {
    CMS_MAIL_DIR: dir,
    CMS_MAIL_KEY: randomBytes(32).toString('base64'),
    CMS_MAIL_TOKEN: 'c'.repeat(48),
    PAYMENTS_MAIL_TOKEN: 'p'.repeat(48),
    CMS_MAIL_RECIPIENTS: 'info@ikpk.su,office@example.invalid',
    PAYMENTS_MAIL_URL: 'https://payments.invalid',
  };
  const old = { ...process.env };
  const legacyKeys = ['CMS_MAIL_CONNECTION_ADMINS', 'CMS_MAIL_RECIPIENT_ADMINS'];
  for (const key of legacyKeys) delete process.env[key];
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of [...Object.keys(env), ...legacyKeys]) {
      if (old[key] == null) delete process.env[key];
      else process.env[key] = old[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const calls = [];
  const sim = { mode: { enabled: false, version: 0, ready: false }, reads: 0, automatic: 'applied', check: 'checked', apply: 'applied', recipient: 'applied', test: 'accepted' };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.headers.Authorization, 'Bearer ' + env.PAYMENTS_MAIL_TOKEN);
    assert.equal(opts.redirect, 'error');
    const op = String(url).split('/').at(-1);
    assert.equal(String(url), env.PAYMENTS_MAIL_URL + '/internal/mail/' + op);
    const body = JSON.parse(opts.body);
    if (op === 'mode') {
      sim.reads++;
      assert.deepEqual(body, {});
      if (!sim.mode) return Response.json({}, { status: 503 });
      return Response.json({ ...sim.mode, detail: password });
    }
    calls.push({ op, ...body });
    if (op === 'automatic') {
      if (body.version !== sim.mode.version || body.enabled === sim.mode.enabled ||
          (body.enabled && !sim.mode.ready)) return Response.json({ status: 'blocked' });
      sim.mode.enabled = body.enabled;
      sim.mode.version++;
    }
    if (sim[op] === 'throw') throw new Error(password);
    return Response.json({ status: sim[op], detail: password });
  });
  const accounts = new Map([1, 3].map(id => [id, { isActive: true, blocked: false, roles: [{ code: 'strapi-super-admin' }] }]));
  function register() {
    const routes = [];
    const strapi = {
      documents: { use() {} },
      customFields: { register() {} },
      plugin: () => ({
        controller: () => ({ findAvailable() {}, findExisting() {} }),
        service: () => ({ generateUIDField() {} }),
      }),
      db: {
        lifecycles: { subscribe() {} },
        query: () => ({
          findOne: async ({ where }) => {
            const account = accounts.get(where.id);
            return account ? { id: where.id, ...account } : null;
          },
        }),
      },
      admin: { routes: { admin: { routes } } },
      dirs: { static: { public: join(process.cwd(), 'public') } },
      server: { routes: config => routes.push(...config) },
    };
    app.register({ strapi });
    return async (op = '', body, id = 3, headers = {}, query = {}) => {
      const internal = op === 'config';
      const path = internal ? '/internal/mail/config' : '/payment-mail' + (op ? '/' + op : '');
      const route = routes.find(r => r.path === path && r.method === (body ? 'POST' : 'GET'));
      assert.ok(route, 'missing route ' + path);
      if (!internal) {
        assert.deepEqual(route.config.policies, ['admin::isAuthenticatedAdmin']);
        assert.deepEqual(route.config.auth?.strategies, ['admin'], 'admin API tokens must not inherit owner access');
      }
      const responseHeaders = {};
      const ctx = {
        status: 200,
        query,
        state: { user: { id } },
        request: { body },
        secure: true,
        get: name => headers[name.toLowerCase()] ?? '',
        set: (name, value) => {
          responseHeaders[name.toLowerCase()] = value;
        },
      };
      await route.handler(ctx);
      assert.equal(responseHeaders['cache-control'], 'no-store');
      if (!internal || ctx.status !== 200) assert.ok(!JSON.stringify(ctx.body).includes(password));
      return { status: ctx.status, ...ctx.body };
    };
  }
  return { request: register(), register, dir, calls, sim, accounts, auth: { authorization: 'Bearer ' + env.CMS_MAIL_TOKEN } };
}

for (const legacy of [false, true]) {
  test(`Новый супер-администратор с ролью редактора управляет всей почтой ${legacy ? 'при чужих ID' : 'без списков ID'}`, async t => {
    const { request, calls, accounts } = setup(t);
    if (legacy) {
      process.env.CMS_MAIL_CONNECTION_ADMINS = '1';
      process.env.CMS_MAIL_RECIPIENT_ADMINS = '3';
    }
    const id = 987;
    accounts.set(id, { isActive: true, blocked: false, roles: [{ code: 'strapi-editor' }, { code: 'strapi-super-admin' }] });
    const view = await request('', undefined, id);
    assert.equal(view.canConnect, true);
    assert.equal(view.canAddress, true);
    assert.equal(view.connection.version, 0);
    assert.equal(view.recipient.version, 0);
    assert.deepEqual(view.addresses, [recipient.address, 'office@example.invalid']);
    const draft = await request('check', check, id);
    assert.equal(draft.result, 'checked');
    assert.equal((await request('apply', { draftId: draft.draftId, version: 0 }, id)).result, 'applied');
    assert.equal((await request('recipient', recipient, id)).result, 'applied');
    const { actionId, connection, recipient: address } = await request('', undefined, id);
    const action = { actionId, connectionId: connection.id, recipientVersion: address.version };
    assert.equal((await request('test', action, id)).result, 'accepted');
    assert.deepEqual(calls.map(call => call.op), ['check', 'apply', 'recipient', 'test']);
  });
}

test('При утрате доступа даже ID в обоих списках и ранее выданные действия не дают прав на почту', async t => {
  const { request, calls, accounts, sim } = setup(t);
  process.env.CMS_MAIL_CONNECTION_ADMINS = process.env.CMS_MAIL_RECIPIENT_ADMINS = '3';
  const first = await request('check', check);
  assert.equal((await request('apply', { draftId: first.draftId, version: 0 })).result, 'applied');
  assert.equal((await request('recipient', recipient)).result, 'applied');
  const { actionId, connection } = await request();
  const next = { ...check, version: 1 };
  const draft = await request('check', next);
  assert.equal(draft.result, 'checked');
  const before = calls.length;
  const reads = sim.reads;
  const admin = accounts.get(3);
  for (const account of [
    { ...admin, roles: [{ code: 'strapi-editor' }] },
    { ...admin, roles: [{ code: 'content-admin' }] },
    { ...admin, roles: [] },
    { ...admin, blocked: true },
    { ...admin, isActive: false },
    null,
  ]) {
    accounts.set(3, account);
    for (const [op, body] of [
      [''],
      ['automatic', { enabled: false, version: 1 }],
      ['check', next],
      ['apply', { draftId: draft.draftId, version: 1 }],
      ['recipient', { address: 'office@example.invalid', version: 1 }],
      ['test', { actionId, connectionId: connection.id, recipientVersion: 1 }],
    ]) {
      assert.equal((await request(op, body)).status, 403, op || 'GET');
      assert.equal(calls.length, before);
      assert.equal(sim.reads, reads);
    }
  }
});

test('Внутренняя конфигурация закрыта без токена, некорректные данные отклоняются до вызова payments', async t => {
  const { request, calls } = setup(t);
  assert.equal((await request('config')).status, 403);
  assert.equal((await request('check', { ...check, host: '127.0.0.1' })).status, 400);
  assert.equal((await request('check', { ...check, secure: false })).status, 400);
  for (const address of ['office@example.invalid', 'info@ikpk.su\n', 'info@ikpk.su,office@example.invalid']) {
    assert.equal((await request('recipient', { ...recipient, address })).status, 400);
  }
  assert.equal((await request('recipient', recipient, 3, {}, { address: 'x' })).status, 400);
  assert.equal(calls.length, 0);
});

test('Проверка сама по себе не активирует SMTP и не отправляет письмо. Пароль остаётся закрытым', async t => {
  const { request, register, auth, calls, dir } = setup(t);
  const draft = await request('check', check);
  assert.equal(draft.result, 'checked');
  assert.equal((await request('config', undefined, 3, auth)).connection, null);
  assert.equal((await request('apply', { draftId: draft.draftId, version: 0 })).result, 'applied');
  assert.equal((await request('apply', { draftId: draft.draftId, version: 0 })).status, 409);
  assert.equal((await request('recipient', recipient)).result, 'applied');
  assert.equal((await request('recipient', recipient)).status, 409);
  assert.deepEqual(
    calls.map(c => c.op),
    ['check', 'apply', 'recipient'],
  );
  assert.deepEqual(calls[0].connection, calls[1].connection);
  const path = join(dir, 'settings.json');
  assert.ok(!readFileSync(path, 'utf8').includes(password));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const after = register();
  const restored = await after();
  assert.equal(restored.connection.hasPassword, true);
  assert.deepEqual(
    restored.history.find(event => event.operation === 'recipient' && event.result === 'applied'),
    {
      actor: 3,
      operation: 'recipient',
      result: 'applied',
      time: restored.history[0].time,
      connectionVersion: 1,
      recipientVersion: 1,
      previousVersion: 0,
      fields: ['address'],
      address: recipient.address,
    },
  );
  const config = await after('config', undefined, 3, auth);
  assert.equal(config.connection.password, password);
  assert.equal(config.recipient.address, recipient.address);
  assert.equal((await after('check', { ...check, version: 1, password: '' })).result, 'checked');
  assert.equal(calls.at(-1).connection.password, password);
});

test('Тест принимает только подтверждённую пару версий, всегда один раз, даже при потере ответа', async t => {
  const { request, calls, sim } = setup(t);
  const { draftId } = await request('check', check);
  await request('apply', { draftId, version: 0 });
  await request('recipient', recipient);
  const view = await request();
  const action = {
    actionId: view.actionId,
    connectionId: view.connection.id,
    recipientVersion: view.recipient.version,
  };
  assert.equal((await request('test', { ...action, address: 'other@example.invalid' })).status, 400);
  assert.equal((await request('test', { ...action, recipientVersion: 2 })).status, 409);
  sim.test = 'throw';
  assert.equal((await request('test', action)).result, 'unknown');
  assert.notEqual((await request('test', action)).status, 200);
  assert.equal(calls.filter(c => c.op === 'test').length, 1);
  assert.deepEqual(calls.at(-1), { op: 'test', ...action });
});

test('Потерянный ответ подтверждается при опросе только для той же пары версии и адреса', async t => {
  const { request, register, sim, calls, auth } = setup(t);
  sim.apply = sim.recipient = 'throw';
  const { draftId } = await request('check', check);
  assert.equal((await request('apply', { draftId, version: 0 })).result, 'unknown');
  assert.equal((await request('recipient', recipient)).result, 'unknown');
  const after = register();
  assert.equal((await after()).connection.pending, draftId);
  const old = await after('config', undefined, 3, {
    ...auth,
    'x-recipient-version': '1',
    'x-recipient-address': 'office@example.invalid',
  });
  assert.equal(old.recipient, null);
  assert.equal(old.connection, null);
  const confirmed = await after('config', undefined, 3, {
    ...auth,
    'x-recipient-version': '1',
    'x-recipient-address': recipient.address,
    'x-connection-id': draftId,
    'x-mail-status': 'ready',
  });
  assert.equal(confirmed.connection.id, draftId);
  assert.deepEqual(confirmed.recipient, { ...recipient, version: 1 });
  assert.equal((await after()).status, 'ready');
  assert.equal(calls.length, 3);
});

test('Отказ проверки, конкурирующая версия, повреждение хранилища и запрет внешнего HTTP', async t => {
  const { request, sim, calls, auth } = setup(t);
  const first = await request('check', check, 1);
  const second = await request('check', { ...check, password: 'next-value' });
  assert.equal((await request('apply', { draftId: second.draftId, version: 0 })).result, 'applied');
  assert.equal((await request('apply', { draftId: first.draftId, version: 0 }, 1)).status, 409);
  sim.check = 'error';
  assert.equal((await request('check', { ...check, version: 1 })).result, 'error');
  assert.equal((await request('config', undefined, 3, auth)).connection.id, second.draftId);
  process.env.PAYMENTS_MAIL_URL = 'http://example.invalid';
  assert.equal((await request('check', { ...check, version: 1 })).status, 503);
  assert.equal(calls.length, 4);
  process.env.CMS_MAIL_KEY = randomBytes(32).toString('base64');
  assert.equal((await request('config', undefined, 3, auth)).status, 503);
});

test('Один тест на подтверждённую пару, отложенная активация недействительного адреса запрещена', async t => {
  const { request, calls } = setup(t);
  const { draftId } = await request('check', check);
  await request('apply', { draftId, version: 0 });
  await request('recipient', recipient);
  const testAction = async () => {
    const { actionId, connection, recipient } = await request();
    return { actionId, connectionId: connection.id, recipientVersion: recipient.version };
  };
  const action = await testAction();
  assert.equal((await request('test', action, 1)).status, 409);
  assert.equal((await request('test', action)).result, 'accepted');
  assert.equal((await request('test', await testAction())).status, 429);
  const stale = await testAction();
  await request('recipient', { version: 1, address: 'office@example.invalid' });
  assert.equal((await request('test', stale)).status, 409);
  assert.equal(calls.filter(entry => entry.op === 'test').length, 1);
});

test('Нет настройки — нет внешнего запроса. Потеря ответа не даёт подменить ожидающий черновик', async t => {
  const { request, sim, calls, register } = setup(t);
  sim.apply = 'throw';
  const { draftId } = await request('check', check);
  const retry = { draftId, version: 0 };
  assert.equal((await request('apply', retry)).result, 'unknown');
  assert.equal((await request('check', { ...check, password: 'other' })).status, 409);
  sim.apply = 'applied';
  assert.equal((await register()('apply', retry)).result, 'applied');
  delete process.env.PAYMENTS_MAIL_TOKEN;
  assert.equal((await request('check', check)).status, 503);
  assert.equal((await request()).ready, false);
  assert.deepEqual(
    calls.map(c => c.op),
    ['check', 'apply', 'apply'],
  );
});

test('После отката к прежнему адресу оператор вручную подтверждает новую версию того же ящика', async t => {
  const {request, auth, calls} = setup(t);
  assert.equal((await request('recipient',recipient)).result,'applied');
  const same = {...recipient,version:1};
  assert.equal((await request('recipient',same)).status,409);
  await request('config',undefined,3,{...auth,'x-mail-status':'recipient_conflict','x-recipient-version':'1','x-recipient-floor':'2'});
  assert.equal((await request()).status,'recipient_conflict');
  assert.equal((await request('recipient',same)).status,409);
  assert.equal((await request('recipient',{...same,recover:true})).result,'applied');
  assert.equal(calls.at(-1).recipient.version,3);
  assert.equal(calls.at(-1).recover,true);
  assert.equal((await request()).recipient.version,3);
  assert.equal((await request('recipient',{...same,version:3,recover:true})).status,409);
});

test('После отката настроек SMTP новая версия выше подтверждённой в payments', async t => {
  const { request, auth, calls } = setup(t);
  const draft = await request('check', check);
  await request('apply', { draftId: draft.draftId, version: 0 });
  await request('config', undefined, 3, { ...auth, 'x-mail-status': 'paused', 'x-connection-version': '3' });
  assert.equal((await request('check', { ...check, version: 1, password: '' })).status, 400);
  const current = await request('check', { ...check, version: 1, password: 'new-test-only' });
  assert.equal(calls.at(-1).connection.version, 4);
  assert.equal((await request('apply', { draftId: current.draftId, version: 1 })).result, 'applied');
});

test('Автоматическая отправка требует согласования и актуальной пары, отключение доступно при сбое SMTP', async t => {
  const { request, register, calls, sim } = setup(t);
  const initial = await request();
  assert.deepEqual(initial.automatic, { enabled: false, version: 0, ready: false });
  assert.equal(initial.connection.login, profile.login);
  assert.equal(initial.connection.hasPassword, false);
  assert.equal(initial.recipient.address, recipient.address);
  const enable = { enabled: true, version: 0, acknowledged: true, connectionId: 'stale', recipientVersion: 1, recipientAddress: recipient.address };
  assert.equal((await request('automatic', enable)).status, 409);
  const { draftId } = await request('check', check);
  await request('apply', { draftId, version: 0 });
  await request('recipient', recipient);
  assert.equal((await request('automatic', enable)).status, 409);
  enable.connectionId = draftId;
  assert.equal((await request('automatic', { ...enable, recipientAddress: 'other@example.invalid' })).status, 409);
  assert.equal((await request('automatic', { ...enable, recipientVersion: 2 })).status, 409);
  for (const invalid of [
    { ...enable, acknowledged: false }, { ...enable, version: '0' }, { ...enable, version: -1 },
    { ...enable, password }, { ...enable, enabled: 'true' }, { enabled: false, version: 1, recipientVersion: 1 },
  ]) assert.equal((await request('automatic', invalid)).status, 400);
  assert.deepEqual(calls.map(c => c.op), ['check', 'apply', 'recipient']);
  assert.equal((await request('automatic', enable)).status, 409);
  sim.mode.ready = true;
  assert.equal((await request('automatic', enable)).result, 'applied');
  assert.deepEqual(calls.at(-1), {
    op: 'automatic', enabled: true, version: 0, connectionId: draftId, recipientVersion: 1, recipientAddress: recipient.address,
  });
  const restored = await register()();
  assert.deepEqual(restored.automatic, { enabled: true, version: 1, ready: true });
  assert.equal(restored.history[0].actor, 3);
  assert.equal(restored.history[0].operation, 'automatic');
  assert.equal(restored.history[0].enabled, true);
  assert.equal(restored.history[0].result, 'applied');
  assert.equal((await request('automatic', { enabled: false, version: 0 })).status, 409);
  sim.mode.ready = false;
  assert.equal((await request('automatic', { enabled: false, version: 1 })).result, 'applied');
  assert.deepEqual(calls.at(-1), { op: 'automatic', enabled: false, version: 1 });
  assert.deepEqual((await request()).automatic, { enabled: false, version: 2, ready: false });
  assert.equal((await request()).history[0].enabled, false);
  assert.equal((await request('automatic', enable)).status, 409);
  assert.equal(calls.filter(c => c.op === 'test').length, 0);
});

test('Нет ответа о режиме — настройки доступны, потерянный ответ сверяется с payments', async t => {
  const { request, sim } = setup(t);
  for (const mode of [null, { enabled: 'no', version: 0, ready: true }, { enabled: false, version: -1, ready: true }]) {
    sim.mode = mode;
    const view = await request();
    assert.equal(view.automatic, null);
    assert.equal(view.connection.host, profile.host);
    assert.equal(view.ready, true);
  }
  sim.mode = { enabled: true, version: 1, ready: false };
  sim.automatic = 'throw';
  assert.equal((await request('automatic', { enabled: false, version: 1 })).result, 'unknown');
  const view = await request();
  assert.deepEqual(view.automatic, { enabled: false, version: 2, ready: false });
  assert.equal(view.history[0].result, 'unknown');
});
