import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prodEnv, validPayload } from './helpers/payment-contract';
import { jsonOf, postPayments, startPaymentService, type StartedService } from './helpers/payment-service';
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
  svc = await startPaymentService({
    env: prodEnv({ PAYMENTS_TERMS_DIR: terms, PAYMENTS_LOG_DIR: logs }),
    now,
  });
});

afterEach(async () => {
  await svc.stop();
  rmSync(root, { recursive: true, force: true });
});

const payload = () => ({ ...validPayload(), offer: true, termsRevision: testRevision });
const send = async (data: unknown) => jsonOf(await postPayments(svc.url, data));

function expectNoAcceptance() {
  expect(svc.readRecords()).toEqual([]);
  expect(svc.outbound).toEqual([]);
  if (existsSync(logs)) {
    expect(readdirSync(logs, { recursive: true }).filter((p) => p.endsWith('.jsonl'))).toEqual([]);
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
