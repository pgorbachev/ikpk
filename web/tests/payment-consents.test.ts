import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fingerprintOf, TEST_HMAC_CURRENT, TEST_HMAC_CURRENT_VERSION, prodEnv, validPayload } from './helpers/payment-contract';
import { getStatus, jsonOf, postPayments, startPaymentService, type StartedService } from './helpers/payment-service';
import { testRevision, writeTestTerms } from './helpers/terms-fixture';

let root: string;
let terms: string;
let logs: string;
let svc: StartedService;
const now = () => new Date('2026-12-31T21:00:00.123Z');

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ikpk-consents-'));
  terms = join(root, 'terms');
  logs = join(root, 'logs');
  writeTestTerms(terms);
  svc = await startPaymentService({ env: environment(), now });
});

afterEach(async () => {
  await svc.stop();
  rmSync(root, { recursive: true, force: true });
});

const payload = () => ({ ...validPayload(), offer: true as const, termsRevision: testRevision });
const send = async (data: unknown) => jsonOf(await postPayments(svc.url, data));

function expectNoAcceptance() {
  expect(svc.readRecords()).toEqual([]);
  expect(svc.outbound).toEqual([]);
  if (existsSync(logs)) {
    expect(readdirSync(logs, { recursive: true, encoding: 'utf8' }).filter((p) => p.endsWith('.jsonl'))).toEqual([]);
  }
}

describe('POST /payments — допуск до создания попытки', () => {
  const invalid = [undefined, false, null, 'true', 1, [true], { checked: true }];
  for (const field of ['offer', 'consent']) {
    it.each(invalid.map((value) => ({ value })))('отклоняет ' + field + ' = $value', async ({ value }) => {
      expect(await send({ ...payload(), [field]: value })).toEqual({
        status: 422,
        body: { status: 'rejected', errors: [{ field, message: expect.any(String) }] },
      });
      expectNoAcceptance();
    });
  }

  it.each([undefined, null, '', 'old', testRevision + ' ', 1, true, [testRevision], {}].map(
    (termsRevision) => ({ termsRevision }),
  ))('возвращает все ошибки сразу при редакции $termsRevision', async ({ termsRevision }) => {
    const response = await send({ ...payload(), offer: false, consent: undefined, termsRevision });
    expect(response).toEqual({
      status: 422,
      body: {
        status: 'rejected',
        errors: expect.arrayContaining([
          { field: 'offer', message: expect.any(String) },
          { field: 'consent', message: expect.any(String) },
          { field: 'termsRevision', message: 'terms_changed' },
        ]),
      },
    });
    expectNoAcceptance();
  });

  it.each(['manifest.json', 'offer.pdf', 'privacy.txt'])('повреждён %s — 503 без принятия', async (file) => {
    writeFileSync(join(terms, file), 'corrupt');
    expect(await send(payload())).toMatchObject({
      status: 503,
      body: { status: 'rejected', errors: [{ field: 'termsRevision' }] },
    });
    expectNoAcceptance();
  });
});

const environment = () => prodEnv({ PAYMENTS_TERMS_DIR: terms, PAYMENTS_LOG_DIR: logs });
const events = ['payment_form_accepted', 'offer_accepted', 'personal_data_consent_granted'];
const journal = (event: string) => join(logs, event, '2027-01-01.jsonl');

function readEvents(event: string) {
  const file = journal(event);
  expect(existsSync(file), event).toBe(true);
  expect(statSync(file).mode & 0o077).toBe(0);
  return readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as {
    confirmation_id: string;
    revision?: string;
  });
}

function checkEvents(count: number) {
  const rows = events.map(readEvents);
  const ids = rows[0].map((row) => row.confirmation_id);
  expect(ids).toHaveLength(count);
  expect(new Set(ids).size).toBe(count);
  for (const id of ids) {
    expect(id).toMatch(/^IK-[a-zA-Z0-9_-]+$/);
    for (const [i, event] of events.entries()) {
      expect(rows[i]).toHaveLength(count);
      expect(rows[i].find((row) => row.confirmation_id === id)).toEqual({
        confirmation_id: id,
        timestamp: '2027-01-01T00:00:00.123+03:00',
        event,
        ...(i ? { revision: expect.stringMatching(/^.+$/) } : {}),
      });
    }
  }
  return rows;
}

describe('Журналы оплаты без SMTP', () => {
  it('параллельные POST и повтор с новой редакцией оставляют одну исходную тройку без ПД', async () => {
    const data = { ...payload(), patronymic: 'Тестович', recipient: 'extra@example.org' };
    const results = await Promise.all([send(data), send(data)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(svc.yookassa.creates).toHaveLength(1);
    expect(svc.outbound.every((call) => call.url.startsWith(svc.yookassa.url))).toBe(true);
    expect(JSON.stringify(svc.yookassa.creates)).not.toContain(data.patronymic);
    const rows = checkEvents(1);
    expect(rows[1][0].revision).not.toEqual(rows[2][0].revision);
    const stored = JSON.stringify(svc.readRecords());
    expect(stored).toContain(rows[0][0].confirmation_id);
    for (const value of [data.firstName, data.lastName, data.email, data.phone, data.seminar, data.patronymic, data.recipient]) {
      expect(stored).not.toContain(value);
      expect(JSON.stringify(rows)).not.toContain(value);
    }
    const termsRevision = writeTestTerms(terms, { offerText: 'Изменённая оферта' });
    expect((await send(data)).status).toBe(422);
    expect((await send({ ...data, termsRevision })).status).toBe(200);
    expect((await getStatus(svc.url, data.requestId)).status).toBe(200);
    expect(checkEvents(1)).toEqual(rows);
    expect(svc.yookassa.creates).toHaveLength(1);
  });

  it('новый номер при той же миллисекунде, меняется только редакция конкретной отметки', async () => {
    expect((await send(payload())).status).toBe(201);
    const termsRevision = writeTestTerms(terms, { offerText: 'Новый текст' });
    expect((await send({ ...payload(), amount: 111, termsRevision })).status).toBe(201);
    const [, offers, consents] = checkEvents(2);
    expect(offers[0].revision).not.toEqual(offers[1].revision);
    expect(consents[0].revision).toEqual(consents[1].revision);
  });

  it('отказ оператора и перезапуск на следующий день восстанавливают пропуск без повторного платежа', async () => {
    svc.yookassa.setCreateHandler(() => ({ status: 500, body: {} }));
    const data = payload();
    expect((await send(data)).status).toBe(502);
    const rows = checkEvents(1);
    const seedRecords = svc.readRecords();
    await svc.stop();
    rmSync(journal('offer_accepted'));
    svc = await startPaymentService({
      env: environment(), seedRecords, now: () => new Date('2027-01-02T00:00:00Z'),
    });
    expect(checkEvents(1)).toEqual(rows);
    expect(svc.outbound).toEqual([]);
  });

  it('недоступная публикация блокирует только POST', async () => {
    const data = payload();
    expect((await send(data)).status).toBe(201);
    rmSync(join(terms, 'manifest.json'));
    expect((await send(data)).status).toBe(503);
    expect((await getStatus(svc.url, data.requestId)).status).toBe(200);
    checkEvents(1);
  });

  it('токен привязан к редакции и не расходуется при ошибке отметки', async () => {
    const first = payload();
    expect((await send(first)).status).toBe(201);
    svc.writeRecords(svc.readRecords().map((r) => ({ ...r, status: 'succeeded', confirmedAt: r.createdAt })));
    const second = { ...first, requestId: randomUUID() };
    const ask = await send(second);
    expect(ask.status).toBe(409);
    const token = (ask.body as { confirmationToken: string }).confirmationToken;
    const termsRevision = writeTestTerms(terms, { offerText: 'Другие условия' });
    const updated = { ...second, termsRevision, duplicateConfirmationToken: token };
    const again = await send(updated);
    expect(again).toMatchObject({ status: 409, body: { status: 'duplicate_confirmation_required' } });
    const current = (again.body as { confirmationToken: string }).confirmationToken;
    expect(current).toEqual(expect.any(String));
    expect(current).not.toBe(token);
    const confirmed = { ...updated, duplicateConfirmationToken: current };
    expect((await send({ ...confirmed, offer: false })).status).toBe(422);
    expect(svc.yookassa.creates).toHaveLength(1);
    checkEvents(1);
    expect((await send(confirmed)).status).toBe(201);
    checkEvents(2);
  });
});

describe('Ограничения первичной отправки', () => {
  it.each([
    { website: 'bot' }, { amount: 0 }, { email: 'a@example.org,b@example.org' },
    { email: 'a@example.org\n' }, { email: 'a'.repeat(250) + '@example.org' },
    { extra: 'x'.repeat(16384) },
  ])('не принимает некорректный запрос #%#', async (changes) => {
    expect([400, 413, 422]).toContain((await send({ ...payload(), ...changes })).status);
    expectNoAcceptance();
  });

  it('прежний email допустим только при продолжении прежнего ID без добавления согласий', async () => {
    const data = { ...payload(), email: 'a'.repeat(250) + '@example.org' };
    const record = {
      requestId: data.requestId, yookassaPaymentId: 'legacy', status: 'pending',
      createdAt: now().toISOString(), keyVersion: TEST_HMAC_CURRENT_VERSION,
      fingerprint: fingerprintOf(data, TEST_HMAC_CURRENT),
    };
    svc.writeRecords([record]);
    expect((await send({ ...data, offer: undefined })).status).toBe(422);
    expect(svc.outbound).toEqual([]);
    expect((await send(data)).status).toBe(200);
    expect([400, 422]).toContain((await send({ ...data, requestId: randomUUID() })).status);
    expect(svc.readRecords()).toEqual([record]);
    expect(svc.yookassa.creates).toHaveLength(0);
    for (const event of events) expect(existsSync(journal(event))).toBe(false);
  });
});
