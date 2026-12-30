import { timingSafeEqual } from 'node:crypto';
import type { Operation, Result } from './store';

function validToken(token: string | undefined): token is string {
  return typeof token === 'string' && /^[!-~]{32,512}$/.test(token) &&
    process.env.CMS_MAIL_TOKEN !== process.env.PAYMENTS_MAIL_TOKEN;
}

export function acceptsService(bearer: string) {
  const token = process.env.CMS_MAIL_TOKEN;
  if (!validToken(token)) return false;
  const expected = Buffer.from('Bearer ' + token);
  const actual = Buffer.from(bearer);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function serviceOrigin() {
  const url = new URL(process.env.PAYMENTS_MAIL_URL ?? '');
  const local = ['127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) throw new Error('invalid mail service');
  return url.origin;
}

export function ready() {
  try {
    return validToken(process.env.PAYMENTS_MAIL_TOKEN) && validToken(process.env.CMS_MAIL_TOKEN) && Boolean(serviceOrigin());
  } catch {
    return false;
  }
}

function post(operation: Operation | 'mode', payload: object) {
  return fetch(serviceOrigin() + '/internal/mail/' + operation, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(operation === 'mode' ? 1500 : 10_000),
    headers: {
      Authorization: 'Bearer ' + process.env.PAYMENTS_MAIL_TOKEN,
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    },
    body: JSON.stringify(payload),
  });
}

export async function readMode() {
  if (!ready()) return null;
  try {
    const response = await post('mode', {});
    if (response.status !== 200) return null;
    const { enabled, version, ready: available } = await response.json() as Record<string, unknown>;
    if (typeof enabled !== 'boolean' || typeof available !== 'boolean' ||
        typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return null;
    return { enabled, version, ready: available };
  } catch {
    return null;
  }
}

// Never propagate SMTP data, exception messages or response text to the admin panel.
export async function callPayments(operation: Operation, payload: object): Promise<Result> {
  if (!ready()) return 'blocked';
  try {
    const response = await post(operation, payload);
    if (response.status !== 200) return 'unknown';
    const { status } = await response.json() as { status?: Result };
    if (status === 'limited' || status === 'error' || status === 'blocked') return status;
    const expected = operation === 'check' ? 'checked' : operation === 'test' ? 'accepted' : 'applied';
    return status === expected ? expected : 'unknown';
  } catch {
    return 'unknown';
  }
}
