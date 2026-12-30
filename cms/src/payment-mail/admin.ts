import { randomUUID } from 'node:crypto';
import { openMailStore, PROFILE, type Audit, type Connection, type Operation, type Result, type Settings } from './store';
import { acceptsService, callPayments, readMode, ready } from './transport';

type Context = {
  status: number;
  body: unknown;
  secure: boolean;
  req?: { socket?: { remoteAddress?: string } };
  get(name: string): string;
  set(name: string, value: string): void;
  query?: object;
  state: { user?: { id?: number } };
  request: { body?: Record<string, unknown> };
};

const firstAddress = 'info@ikpk.su';
const statusValues = new Set(['ready', 'unconfigured', 'expired', 'paused', 'error', 'recipient_conflict']);
const list = (value?: string) => value?.split(',').map(item => item.trim()).filter(Boolean) ?? [];
const allowed = (address: unknown): address is string =>
  typeof address === 'string' && address.length <= 254 &&
  /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(address) &&
  list(process.env.CMS_MAIL_RECIPIENTS).includes(address);
const only = (body: object, fields: string[]) => Object.keys(body).every(key => fields.includes(key));

function reject(ctx: Context, status: number) {
  ctx.status = status;
  ctx.body = { result: 'error' };
}

function local(ctx: Context) {
  return ['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(ctx.req?.socket?.remoteAddress ?? '');
}

function tls(ctx: Context) {
  return ctx.secure || (local(ctx) && ctx.get('x-forwarded-proto') === 'https');
}

function audit(state: Settings, actor: number, operation: Operation, result: Result, extra: Partial<Audit> = {}) {
  state.audit.push({
    actor, operation, result, time: new Date().toISOString(),
    connectionVersion: state.connection?.version ?? 0,
    recipientVersion: state.recipient?.version ?? 0,
    ...extra,
  });
}

function setConnection(state: Settings) {
  const { connection, actor } = state.applying;
  const previousVersion = state.connection?.version ?? 0;
  state.connection = connection;
  delete state.applying;
  audit(state, actor, 'apply', 'applied', {
    previousVersion, fields: previousVersion ? ['password'] : [...Object.keys(PROFILE), 'auth', 'password'],
  });
}

function setRecipient(state: Settings) {
  const { recipient, actor } = state.confirming;
  const previous = state.recipient;
  state.recipient = recipient;
  delete state.confirming;
  audit(state, actor, 'recipient', 'applied', {
    fields: ['address'], previousAddress: previous?.address, previousVersion: previous?.version ?? 0,
    address: recipient.address,
  });
}

function checkedProfile(body: Record<string, unknown>) {
  return only(body, [...Object.keys(PROFILE), 'version', 'auth', 'password']) &&
    Object.entries(PROFILE).every(([key, value]) => body[key] === value) &&
    body.auth === 'app-password' && typeof body.password === 'string' && /^[!-~]{0,256}$/.test(body.password);
}

const mailAction = 'admin::payment-mail.manage';

function canManageMail(account?: { isActive: boolean; blocked?: boolean; roles?: { code: string }[] }) {
  return account?.isActive && !account.blocked && account.roles?.some(role => role.code === 'strapi-super-admin');
}

export function registerPaymentMail(strapi) {
  const routes = strapi.admin?.routes?.admin?.routes;
  if (!Array.isArray(routes) || !strapi.server?.routes) return;
  // The settings menu consumes the current session's permissions. Do not persist a
  // separate grant or change the administrator's ability for any other route.
  const permissions = routes.find(route => route.method === 'GET' && route.path === '/users/me/permissions');
  if (permissions) {
    const middlewares = permissions.config.middlewares ??= [];
    middlewares.push(async (ctx, next) => {
      await next();
      if (ctx.state.auth?.strategy?.name === 'admin' && canManageMail(ctx.state.user) &&
          Array.isArray(ctx.body?.data)) {
        ctx.body.data.push({ action: mailAction, subject: null, conditions: [], properties: {} });
      }
    });
  }
  const drafts = new Map<number, { connection: Connection; until: number }>();
  const actions = new Map<number, { actionId: string; connectionId: string; recipientVersion: number; until: number }>();
  let lastPoll = 0;
  let serviceRecipientVersion = 0;
  let serviceConnectionVersion = 0;
  let mailStatus = 'unconfigured';
  const open = () => openMailStore(strapi.dirs.static.public);

  // The service bearer is separate from all administrator credentials. No content API route.
  strapi.server.routes([{
    method: 'GET', path: '/internal/mail/config', config: { auth: false },
    handler: async (ctx: Context) => {
      ctx.set('Cache-Control', 'no-store');
      if (!(tls(ctx) || (local(ctx) && !ctx.get('x-forwarded-proto'))) ||
          !acceptsService(ctx.get('authorization')) || Object.keys(ctx.query ?? {}).length) return reject(ctx, 403);
      try {
        const store = open();
        let state = store.load();
        const matchesConnection = (s: Settings) => !!s.applying && s.applying.connection.id === ctx.get('x-connection-id');
        const matchesRecipient = (s: Settings) => !!s.confirming &&
          String(s.confirming.recipient.version) === ctx.get('x-recipient-version') &&
          s.confirming.recipient.address === ctx.get('x-recipient-address');
        // A lost acknowledgement must not cause another version increment.
        if (matchesConnection(state) || matchesRecipient(state)) {
          state = await store.change(async current => {
            if (matchesConnection(current)) setConnection(current);
            if (matchesRecipient(current)) setRecipient(current);
            store.save(current);
            return current;
          });
        }
        const status = ctx.get('x-mail-status');
        lastPoll = Date.now();
        serviceConnectionVersion = Number(ctx.get('x-connection-version') || '0');
        serviceRecipientVersion = Math.max(
          Number(ctx.get('x-recipient-version') || '0'), Number(ctx.get('x-recipient-floor') || '0'),
        );
        mailStatus = statusValues.has(status) ? status : 'error';
        ctx.body = { connection: state.connection, recipient: allowed(state.recipient?.address) ? state.recipient : null };
      } catch {
        reject(ctx, 503);
      }
    },
  }]);

  function route(operation?: Operation) {
    routes.push({
      method: operation ? 'POST' : 'GET',
      path: '/payment-mail' + (operation ? '/' + operation : ''),
      // Only an interactive admin session may manage mail, never an API token of its owner.
      config: { auth: { strategies: ['admin'], scope: [mailAction] }, policies: ['admin::isAuthenticatedAdmin'] },
      handler: async (ctx: Context) => {
        ctx.set('Cache-Control', 'no-store');
        const actor = ctx.state.user?.id;
        if (!actor || !tls(ctx)) return reject(ctx, 403);
        const account = await strapi.db.query('admin::user').findOne({ where: { id: actor }, populate: ['roles'] });
        // Re-read membership even for an open session with a previously checked draft.
        if (!canManageMail(account)) return reject(ctx, 403);
        if (Object.keys(ctx.query ?? {}).length) return reject(ctx, 400);

        try {
          const store = open();
          if (!operation) {
            const state = store.load();
            const { connection, recipient } = state;
            const canTest = !!connection && !!recipient && allowed(recipient.address) &&
              !state.applying && !state.confirming && ready();
            const actionId = canTest ? randomUUID() : null;
            if (actionId) actions.set(actor, {
              actionId, connectionId: connection.id, recipientVersion: recipient.version, until: Date.now() + 600_000,
            });
            ctx.body = {
              canConnect: true, canAddress: true, ready: ready(), actionId, automatic: await readMode(),
              status: lastPoll && Date.now() - lastPoll < 60_000 ? mailStatus : connection ? 'expired' : 'unconfigured',
              connection: {
                ...PROFILE, auth: 'app-password', id: connection?.id, version: connection?.version ?? 0,
                hasPassword: !!connection, pending: state.applying?.connection.id,
              },
              recipient: { address: recipient?.address ?? firstAddress, version: recipient?.version ?? 0,
                pending: state.confirming?.recipient.address },
              addresses: list(process.env.CMS_MAIL_RECIPIENTS).filter(allowed),
              history: state.audit.slice(-10).reverse(),
            };
            return;
          }
          if (!ready()) return reject(ctx, 503);
          const body = ctx.request.body;
          if (!body || typeof body !== 'object' || Array.isArray(body)) return reject(ctx, 400);
          await store.change(async state => {
            const version = state.connection?.version ?? 0;
            const addressVersion = state.recipient?.version ?? 0;
            const nextConnection = Math.max(version, serviceConnectionVersion) + 1;
            let result: Result;
            if (operation === 'automatic') {
              const { enabled, version: modeVersion, connectionId, recipientVersion } = body;
              if (typeof enabled !== 'boolean' || typeof modeVersion !== 'number' ||
                  !Number.isSafeInteger(modeVersion) || modeVersion < 0) return reject(ctx, 400);
              if (enabled) {
                if (!only(body, ['enabled', 'version', 'acknowledged', 'connectionId', 'recipientVersion', 'recipientAddress']) ||
                    body.acknowledged !== true) return reject(ctx, 400);
                if (!state.connection || !allowed(state.recipient?.address) || state.applying || state.confirming ||
                    body.recipientAddress !== state.recipient?.address ||
                    connectionId !== state.connection.id || recipientVersion !== addressVersion) return reject(ctx, 409);
              } else if (!only(body, ['enabled', 'version'])) return reject(ctx, 400);

              // Payments owns the version and checks it atomically with the change, also during an SMTP outage.
              const change = { enabled, previousVersion: modeVersion };
              audit(state, actor, operation, 'pending', change);
              store.save(state);
              result = await callPayments('automatic', {
                enabled, version: modeVersion, ...(enabled ? { connectionId, recipientVersion, recipientAddress: state.recipient.address } : {}),
              });
              audit(state, actor, operation, result, change);
              if (result === 'blocked') reject(ctx, 409);
              else ctx.body = { result };
            } else if (operation === 'check') {
              if (!checkedProfile(body)) return reject(ctx, 400);
              if (body.version !== version || state.applying) return reject(ctx, 409);
              if (!Number.isSafeInteger(nextConnection) || (serviceConnectionVersion > version && !body.password)) {
                return reject(ctx, 400);
              }
              const password = body.password as string || state.connection?.password;
              if (!password) return reject(ctx, 400);
              const connection = { ...PROFILE, password, id: randomUUID(), version: nextConnection };
              drafts.delete(actor);
              result = await callPayments('check', { connection });
              if (result === 'checked') {
                const draft = { connection, until: Date.now() + 600_000 };
                drafts.set(actor, draft);
                setTimeout(() => { if (drafts.get(actor) === draft) drafts.delete(actor); }, 600_000).unref();
              }
              audit(state, actor, operation, result, { connectionVersion: connection.version });
              ctx.body = { result, draftId: result === 'checked' ? connection.id : undefined };
            } else if (operation === 'apply') {
              if (!only(body, ['version', 'draftId'])) return reject(ctx, 400);
              if (body.version !== version) return reject(ctx, 409);
              const draft = drafts.get(actor);
              const pending = state.applying;
              const retry = pending && pending.connection.id === body.draftId;
              if (pending && !retry) return reject(ctx, 409);
              if (!retry && (!draft || draft.until <= Date.now() || draft.connection.id !== body.draftId ||
                  draft.connection.version !== nextConnection)) return reject(ctx, 409);
              const connection = retry ? pending.connection : draft.connection;
              drafts.delete(actor);
              state.applying = { connection, actor };
              audit(state, actor, operation, 'pending', { connectionVersion: connection.version });
              store.save(state);
              result = await callPayments('apply', { connection });
              // An identical committed version can be acknowledged even after the
              // initial check expired. A lost request may require a new check.
              if (retry && result === 'blocked') {
                const checked = await callPayments('check', { connection });
                audit(state, actor, 'check', checked, { connectionVersion: connection.version });
                result = checked === 'checked' ? await callPayments('apply', { connection }) : checked;
              }
              if (result === 'applied') setConnection(state);
              else {
                if (result !== 'unknown') delete state.applying;
                audit(state, actor, operation, result, { connectionVersion: connection.version });
              }
              ctx.body = { result };
            } else if (operation === 'recipient') {
              const address = body.address;
              const conflict = mailStatus === 'recipient_conflict' && Date.now() - lastPoll < 60_000;
              if (!only(body, ['version', 'address', 'recover']) || !allowed(address) ||
                  (!addressVersion && address !== firstAddress)) return reject(ctx, 400);
              if (body.version !== addressVersion || (address === state.recipient?.address && !conflict) ||
                  (conflict ? body.recover !== true : body.recover !== undefined) ||
                  (state.confirming && state.confirming.recipient.address !== address)) return reject(ctx, 409);
              const next = conflict ? Math.max(addressVersion, serviceRecipientVersion) + 1 : addressVersion + 1;
              if (!Number.isSafeInteger(next)) return reject(ctx, 409);
              const recipient = { version: next, address };
              state.confirming = { recipient, actor };
              audit(state, actor, operation, 'pending', { recipientVersion: recipient.version, address });
              store.save(state);
              result = await callPayments('recipient', { recipient, ...(conflict ? {recover:true} : {}) });
              if (result === 'applied') {
                setRecipient(state);
                if (conflict) mailStatus = 'expired';
              } else {
                if (result !== 'unknown') delete state.confirming;
                audit(state, actor, operation, result, { recipientVersion: recipient.version, address });
              }
              ctx.body = { result };
            } else {
              if (!only(body, ['actionId', 'connectionId', 'recipientVersion'])) return reject(ctx, 400);
              const action = actions.get(actor);
              if (!action || Date.now() >= action.until || !allowed(state.recipient?.address) ||
                  state.applying || state.confirming || action.actionId !== body.actionId ||
                  action.connectionId !== body.connectionId || action.connectionId !== state.connection?.id ||
                  action.recipientVersion !== body.recipientVersion || action.recipientVersion !== addressVersion) return reject(ctx, 409);
              if (state.lastTest && Date.now() - state.lastTest < 60_000) return reject(ctx, 429);
              actions.delete(actor);
              state.lastTest = Date.now();
              audit(state, actor, operation, 'pending');
              store.save(state);
              result = await callPayments('test', body);
              audit(state, actor, operation, result);
              ctx.body = { result };
            }
            store.save(state);
          });
        } catch {
          reject(ctx, 503);
        }
      },
    });
  }
  route();
  for (const op of ['check', 'apply', 'recipient', 'test', 'automatic'] as const) route(op);
}
