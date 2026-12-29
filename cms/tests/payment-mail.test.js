import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import app from '../src/index.ts';

const password = 'fake-private-value';
const profile = {
  host: 'smtp.yandex.ru', port: 465, secure: true, auth: 'app-password',
  login: 'no-reply@ikpk.su', from: 'no-reply@ikpk.su',
};
const check = { version: 0, ...profile, password };
const recipient = { version: 0, address: 'info@ikpk.su' };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ikpk-payment-mail-'));
  const env = {
    CMS_MAIL_DIR: dir,
    CMS_MAIL_KEY: randomBytes(32).toString('base64'),
    CMS_MAIL_TOKEN: 'c'.repeat(48), PAYMENTS_MAIL_TOKEN: 'p'.repeat(48),
    CMS_MAIL_CONNECTION_ADMINS: '1,3', CMS_MAIL_RECIPIENT_ADMINS: '2,3',
    CMS_MAIL_RECIPIENTS: 'info@ikpk.su,office@example.invalid',
    PAYMENTS_MAIL_URL: 'https://payments.invalid',
  };
  const old = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (old[key] == null) delete process.env[key];
      else process.env[key] = old[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const calls = [];
  const sim = { checked:'checked', check:'checked', apply:'applied', recipient:'applied', test:'accepted' };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.headers.Authorization, 'Bearer ' + env.PAYMENTS_MAIL_TOKEN);
    assert.equal(opts.redirect, 'error');
    const op = String(url).split('/').at(-1);
    assert.equal(String(url), env.PAYMENTS_MAIL_URL + '/internal/mail/' + op);
    calls.push({ op, ...JSON.parse(opts.body) });
    if (sim[op] === 'throw') throw new Error(password);
    return Response.json({ status: sim[op], detail: password });
  });
  function register() {
    const routes = [];
    const strapi = {
      documents: { use() {} }, customFields: { register() {} },
      plugin: () => ({ controller: () => ({ findAvailable(){}, findExisting(){} }), service: () => ({ generateUIDField(){} }) }),
      db: { lifecycles: { subscribe() {} }, query: () => ({ findOne: async ({where}) => ({
        id: where.id, isActive: true, roles: [{ code: where.id === 4 ? 'strapi-editor' : 'strapi-super-admin' }],
      }) }) },
      admin: { routes: { admin: { routes } } },
      dirs: { static: { public: join(process.cwd(), 'public') } },
      server: { routes: (config) => routes.push(...config) },
    };
    app.register({ strapi });
    return async (op = '', body, id = 3, headers = {}, query = {}) => {
      const internal = op === 'config';
      const path = internal ? '/internal/mail/config' : '/payment-mail' + (op ? '/' + op : '');
      const route = routes.find(r => r.path === path && r.method === (body ? 'POST' : 'GET'));
      assert.ok(route, 'missing route ' + path);
      if (!internal) assert.deepEqual(route.config.policies, ['admin::isAuthenticatedAdmin']);
      const responseHeaders = {};
      const ctx = {
        status: 200, query, state: { user: { id } }, request: { body }, secure: true,
        get: name => headers[name.toLowerCase()] ?? '',
        set: (name, value) => { responseHeaders[name.toLowerCase()] = value; },
      };
      await route.handler(ctx);
      assert.equal(responseHeaders['cache-control'], 'no-store');
      if (!internal || ctx.status !== 200) assert.ok(!JSON.stringify(ctx.body).includes(password));
      return { status: ctx.status, ...ctx.body };
    };
  }
  return { request: register(), register, dir, calls, sim, auth: { authorization: 'Bearer ' + env.CMS_MAIL_TOKEN } };
}

test('Почта закрыта для редактора и разделяет два полномочия супер-администратора', async t => {
  const {request,calls} = setup(t);
  for (const id of [4,5]) assert.equal((await request('', undefined, id)).status,403);
  assert.equal((await request('recipient',recipient,1)).status,403);
  for (const op of ['check','apply','test']) assert.equal((await request(op,check,2)).status,403);
  assert.equal((await request('config')).status,403);
  assert.equal((await request('check', {...check, host: '127.0.0.1'})).status,400);
  assert.equal((await request('check', {...check, secure: false})).status,400);
  for (const address of ['office@example.invalid','info@ikpk.su\n', 'info@ikpk.su,office@example.invalid']) {
    assert.equal((await request('recipient', { ...recipient, address })).status,400);
  }
  assert.equal((await request('recipient', recipient, 3, {}, {address: 'x'})).status,400);
  assert.equal(calls.length,0);
});

test('Проверка сама по себе не активирует SMTP и не отправляет письмо. Пароль остаётся закрытым', async t => {
  const {request,register,auth,calls,dir} = setup(t);
  const draft = await request('check',check);
  assert.equal(draft.result,'checked');
  assert.equal((await request('config',undefined,3,auth)).connection,null);
  assert.equal((await request('apply',{ draftId:draft.draftId, version:0 })).result,'applied');
  assert.equal((await request('apply',{ draftId:draft.draftId, version:0 })).status,409);
  assert.equal((await request('recipient',recipient)).result,'applied');
  assert.equal((await request('recipient',recipient)).status,409);
  assert.deepEqual(calls.map(c => c.op),['check','apply','recipient']);
  assert.deepEqual(calls[0].connection,calls[1].connection);
  const path = join(dir,'settings.json');
  assert.ok(!readFileSync(path,'utf8').includes(password));
  assert.equal(statSync(path).mode & 0o777,0o600);
  const after = register();
  assert.equal((await after()).connection.hasPassword,true);
  const config = await after('config',undefined,3,auth);
  assert.equal(config.connection.password,password);
  assert.equal(config.recipient.address,recipient.address);
  assert.equal((await after('check',{ ...check,version:1,password:'' })).result,'checked');
  assert.equal(calls.at(-1).connection.password,password);
});

test('Тест принимает только подтверждённую пару версий, всегда один раз, даже при потере ответа', async t => {
  const {request,calls,sim} = setup(t);
  const { draftId } = await request('check',check);
  await request('apply',{draftId,version:0});
  await request('recipient',recipient);
  const view = await request();
  const action = {actionId:view.actionId,connectionId:view.connection.id,recipientVersion:view.recipient.version};
  assert.equal((await request('test',{...action, address:'other@example.invalid'})).status,400);
  assert.equal((await request('test',{...action, recipientVersion:2})).status,409);
  sim.test = 'throw';
  assert.equal((await request('test',action)).result,'unknown');
  assert.notEqual((await request('test',action)).status,200);
  assert.equal(calls.filter(c=>c.op === 'test').length,1);
  assert.deepEqual(calls.at(-1),{op:'test',...action});
});
