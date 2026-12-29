import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { reconcileLogs } from '../../payments/src/consent-logs';
import { removeExpired } from '../../payments/src/mail-expiry';
import { classify, type Smtp } from '../../payments/src/smtp';
import { MailSettings } from '../../payments/src/mail-settings';
import { readTerms, hash } from '../../payments/src/terms';
import { MailQueue } from '../../payments/src/mail-queue';
import type { PaymentRecord } from '../../payments/src/app';
import { readFileSync, readdirSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { prodEnv, validPayload } from './helpers/payment-contract';
import { postPayments, startPaymentService, type StartedService } from './helpers/payment-service';
import { writeTestTerms } from './helpers/terms-fixture';

const token = 'dummy-'.repeat(7);
const connection = {
  host: 'smtp.yandex.ru',
  port: 465,
  secure: true,
  version: 1,
  id: randomUUID(),
  login: 'no-reply@ikpk.su',
  from: 'no-reply@ikpk.su',
  password: 'fake-do-not-print',
};
const recipient = { version: 1, address: 'info@ikpk.su' };
const action = () => ({ connectionId: connection.id, recipientVersion: 1, actionId: randomUUID() });
let service: StartedService;
let time: number;
const smtp = vi.fn<Smtp>(async (_config, message) => (message ? 'accepted' : 'checked'));
beforeEach(async () => {
  time = Date.parse('2026-12-28T13:42:08.347Z');
  smtp.mockClear();
  service = await startPaymentService({
    env: prodEnv({ PAYMENTS_MAIL_TOKEN: token, CMS_MAIL_RECIPIENTS: 'info@ikpk.su,office@example.invalid' }),
    now: () => new Date(time),
    smtp,
  });
});
afterEach(async () => {
  await service.stop();
});
async function admin(op: string, value: unknown, auth = token) {
  const res = await fetch(service.url + '/internal/mail/' + op, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + auth,
      'content-type': 'application/json',
    },
    body: JSON.stringify(value),
  });
  const result = await res.json();
  expect(JSON.stringify(result)).not.toContain(connection.password);
  return result.status;
}
async function configure() {
  expect(await admin('check', { connection })).toBe('checked');
  expect(await admin('apply', { connection })).toBe('applied');
  expect(await admin('recipient', { recipient })).toBe('applied');
}
function data() {
  const termsRevision = writeTestTerms(join(service.dataDir, 'terms'), { mailEnabled: true });
  return validPayload({
    termsRevision,
    patronymic: 'Иванович',
    seminar: 'Название\nBcc: other@example.invalid',
    amount: 12500,
  });
}
it('проверяет авторизацию без отправки, тестирует только применённую пару', async () => {
  expect(await admin('check', { connection }, 'wrong')).not.toBe('checked');
  expect(await admin('apply', { connection })).not.toBe('applied');
  for (const patch of [{ host: '127.0.0.1' }, { secure: false }, { login: 'other@example.invalid' }]) {
    expect(await admin('check', { connection: { ...connection, ...patch } })).not.toBe('checked');
  }
  expect(smtp).not.toHaveBeenCalled();
  await configure();
  expect(smtp).toHaveBeenCalledTimes(1);
  expect(smtp.mock.calls[0][1]).toBeUndefined();
  expect(await admin('test', { ...action(), address: 'other@example.invalid' })).not.toBe('accepted');
  const body = action();
  expect(await admin('test', body)).toBe('accepted');
  expect(await admin('test', body)).not.toBe('accepted');
  expect(smtp).toHaveBeenCalledTimes(2);
  expect(smtp.mock.calls[1][1]).toMatchObject({ to: recipient.address, text: 'Это тестовое письмо с сайта ИКПК' });
  expect(service.readRecords()).toEqual([]);
  expect(service.outbound).toEqual([]);
});
it('связывает письмо с тремя журналами при отказе ЮKassa, не заносит отчество в платежи', async () => {
  await configure();
  service.yookassa.setCreateHandler(() => ({ status: 503, body: {} }));
  const body = data();
  expect((await postPayments(service.url, body)).status).toBe(502);
  await vi.waitFor(() => expect(smtp).toHaveBeenCalledTimes(2));
  const mail = smtp.mock.calls[1][1] as { text: string; subject: string; attachments: unknown[] };
  const row = JSON.parse(
    readFileSync(join(service.dataDir, 'consent-logs', 'offer_accepted', '2026-12-28.jsonl'), 'utf8'),
  );
  expect(mail.subject).toContain(row.confirmation_id);
  for (const value of [
    'Петров Иван Иванович',
    body.email,
    'Название',
    '01.09.2026',
    '12 500',
    '16:42:08.347',
    row.confirmation_id,
  ]) {
    expect(mail.text).toContain(value);
  }
  expect(mail.text).not.toContain('\nBcc:');
  expect(mail.text).not.toContain(body.phone);
  expect(mail.attachments).toHaveLength(2);
  expect(JSON.stringify(service.yookassa.creates)).not.toContain('Иванович');
  expect(JSON.stringify(service.readRecords())).not.toContain('Иванович');
  await postPayments(service.url, { ...body, patronymic: 'Другое' });
  expect(smtp).toHaveBeenCalledTimes(2);
});
it('без подключения и после истечения доверия не копит письма и не закрывает оплату', async () => {
  const body = data();
  expect((await postPayments(service.url, body)).status).toBe(201);
  await configure();
  expect((await postPayments(service.url, body)).status).toBe(200);
  time += 60000;
  expect((await postPayments(service.url, { ...data(), amount: 2 })).status).toBe(201);
  expect(smtp).toHaveBeenCalledTimes(1);
  expect(readdirSync(service.dataDir, { recursive: true }).some((p) => String(p).endsWith('.job'))).toBe(false);
});

it('отвечает только по текущему комплекту после переключения публикации', async ({ onTestFinished }) => {
  await service.stop();
  const root = service.dataDir;
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(root, { recursive: true });
  const release = join(root, 'releases', 'r1');
  mkdirSync(join(release, 'oplata'), { recursive: true });
  symlinkSync(release, join(root, 'current'));
  const revision = writeTestTerms(join(root, '.payment-terms', 'r1'));
  const page = join(release, 'oplata', 'index.html');
  writeFileSync(page, '<form data-terms-revision="' + revision + '">');
  const policy = join(release, 'politika-konfidencialnosti');
  mkdirSync(policy);
  writeFileSync(join(policy, 'index.html'), 'policy');
  const pages = hash(hash(readFileSync(page)) + hash('policy'));
  writeFileSync(join(root, '.payment-terms', 'r1', 'pages.sha256'), pages);
  service = await startPaymentService({ env: prodEnv({ PAYMENTS_WEB_ROOT: root, PAYMENTS_TERMS_DIR: '' }) });
  const offer = join(release, 'documents/publichnaya-oferta-s-pechatyu.pdf');
  mkdirSync(join(release, 'documents'));
  writeFileSync(offer, readFileSync(join(root, '.payment-terms', 'r1', 'offer.pdf')));
  const fd = openSync(join(root, '.payment-terms'), 'r');
  try {
    expect(
      spawnSync('python3', ['-c', 'import fcntl; fcntl.flock(3,fcntl.LOCK_EX)'], {
        stdio: ['ignore', 'ignore', 'pipe', fd],
      }).status,
    ).toBe(0);
    expect((await postPayments(service.url, validPayload())).status).toBe(503);
  } finally {
    closeSync(fd);
  }
  writeFileSync(join(policy, 'index.html'), 'other');
  expect((await postPayments(service.url, validPayload())).status).toBe(503);
  writeFileSync(join(policy, 'index.html'), 'policy');
  rmSync(offer);
  expect((await postPayments(service.url, validPayload())).status).toBe(503);
  writeFileSync(offer, '%PDF-1.4 changed');
  expect((await postPayments(service.url, validPayload())).status).toBe(503);
  writeFileSync(offer, readFileSync(join(root, '.payment-terms', 'r1', 'offer.pdf')));
  expect((await postPayments(service.url, validPayload())).status).toBe(201);
  writeFileSync(page, '<form data-terms-revision="old">');
  expect((await postPayments(service.url, validPayload({ amount: 2 }))).status).toBe(503);
  expect(service.yookassa.creates).toHaveLength(1);
});

it.each(['AUTH PLAIN', 'MAIL FROM'])(
  'приостанавливает всю очередь при %s, после замены пароля отправляет исходный снимок',
  async (command) => {
    await configure();
    expect(classify({ command, responseCode: 535 })).toBe('pause');
    smtp.mockResolvedValueOnce('pause');
    const body = data();
    expect((await postPayments(service.url, body)).status).toBe(201);
    await vi.waitFor(() => expect(smtp).toHaveBeenCalledTimes(2));
    expect((await postPayments(service.url, { ...data(), amount: 4 })).status).toBe(201);
    expect(smtp).toHaveBeenCalledTimes(2);
    writeTestTerms(join(service.dataDir, 'terms'), { offerText: 'Другая редакция' });
    const replacement = { ...connection, version: 2, id: randomUUID(), password: 'replaced' };
    expect(await admin('check', { connection: replacement })).toBe('checked');
    expect(await admin('apply', { connection: replacement })).toBe('applied');
    await vi.waitFor(() => expect(smtp).toHaveBeenCalledTimes(4));
    expect(smtp.mock.calls[3][1]).toEqual(smtp.mock.calls[1][1]);
    expect(smtp.mock.calls[3][0]).toEqual(replacement);
  },
);

it('не отправляет старому или новому получателю при смене адреса', async () => {
  await configure();
  smtp.mockResolvedValueOnce('temporary');
  expect((await postPayments(service.url, data())).status).toBe(201);
  await vi.waitFor(() => expect(smtp).toHaveBeenCalledTimes(2));
  expect(await admin('recipient', { recipient: { version: 2, address: 'office@example.invalid' } })).toBe(
    'applied',
  );
  expect(smtp).toHaveBeenCalledTimes(2);
  expect(readdirSync(join(service.dataDir, 'confirmation-queue')).some((n) => n.endsWith('.job'))).toBe(false);
  expect(await admin('recipient', { recipient })).toBe('blocked');
});

it('отбрасывает неопределённое письмо без автоматического повтора, платёж работает при сбое очереди', async () => {
  await configure();
  smtp.mockResolvedValueOnce('unknown');
  const body = data();
  expect((await postPayments(service.url, body)).status).toBe(201);
  await vi.waitFor(() => expect(smtp).toHaveBeenCalledTimes(2));
  const queue = join(service.dataDir, 'confirmation-queue');
  expect(readdirSync(queue).some((n) => n.endsWith('.job'))).toBe(false);
  expect((await postPayments(service.url, body)).status).toBe(200);
  expect(smtp).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 1000; i++) writeFileSync(join(queue, 'full' + i + '.job'), '{}');
  expect((await postPayments(service.url, { ...data(), amount: 5 })).status).toBe(201);
  expect(smtp).toHaveBeenCalledTimes(2);
});

it('восстанавливает очередь после рестарта только с доверенной конфигурацией и удаляет данные по исходному сроку', async () => {
  const env = prodEnv({
    PAYMENTS_MAIL_TOKEN: token,
    CMS_MAIL_TOKEN: 'other'.repeat(10),
    CMS_MAIL_URL: 'https://cms.invalid',
  });
  const dir = service.dataDir;
  const clock = () => time;
  const transport = vi.fn(async () => 'temporary' as const);
  const control = new MailSettings(env, dir, clock, async (_c, m) => (m ? 'temporary' : 'checked'));
  await control.admin('check', { connection });
  await control.admin('apply', { connection });
  await control.admin('recipient', { recipient });
  const body = data();
  await postPayments(service.url, body);
  const records = () => service.readRecords() as PaymentRecord[];
  const jobDir = join(dir, 'confirmation-queue');
  const queue = new MailQueue(dir, control, clock, records);
  const { firstName, lastName, seminar, email, amount, startDate } = body;
  queue.enqueue(records()[0], readTerms(join(dir, 'terms')), {
    firstName,
    lastName,
    seminar,
    email,
    amount,
    startDate,
    patronymic: 'Иванович',
  });
  await vi.waitFor(() => expect(readdirSync(jobDir).some((n) => n.endsWith('.job'))).toBe(true));
  const restart = new MailSettings(env, dir, clock, transport);
  expect(restart.recipient).toBeUndefined();
  const again = new MailQueue(dir, restart, clock, records);
  const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ connection, recipient }));
  try {
    await restart.poll();
    expect(restart.recipient).toEqual(recipient);
    time += 30000;
    mock.mockRejectedValueOnce(Error('unavailable'));
    await restart.poll();
    expect(restart.recipient).toEqual(recipient);
    time += 30000;
    expect(restart.recipient).toBeUndefined();
    await again.run();
    expect(transport).not.toHaveBeenCalled();
    mock.mockResolvedValueOnce(Response.json({ connection, recipient }));
    await restart.poll();
    await again.run();
    expect(transport).toHaveBeenCalledTimes(1);
    time += 86400000;
    await again.run();
    expect(readdirSync(jobDir).some((n) => n.endsWith('.job'))).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1);
  } finally {
    mock.mockRestore();
  }
});

it('сверяет сохранённое письмо с тремя журналами через шесть лет без платёжной записи', async () => {
  await configure();
  const body = { ...data(), patronymic: '', startDate: null, seminar: 'Пример' };
  expect((await postPayments(service.url, body)).status).toBe(201);
  await vi.waitFor(() => expect(smtp).toHaveBeenCalledTimes(2));
  const mail = smtp.mock.calls[1][1]!;
  expect(mail.text).toContain('ФИО — Петров Иван\n');
  expect(mail.text).toContain('Дата начала — не указана');
  const root = join(service.dataDir, 'consent-logs');
  time = Date.parse('2032-12-29T00:00:00Z');
  reconcileLogs(root, [], time);
  for (const event of ['payment_form_accepted', 'offer_accepted', 'personal_data_consent_granted']) {
    const row = JSON.parse(readFileSync(join(root, event, '2026-12-28.jsonl'), 'utf8'));
    expect(mail.subject).toContain(row.confirmation_id);
    expect(row.timestamp).toBe('2026-12-28T16:42:08.347+03:00');
    expect(mail.text).toContain('16:42:08.347');
  }
  expect(mail.attachments?.map((a) => a.contentType)).toEqual(['application/pdf', 'text/plain; charset=utf-8']);
  for (const [i, name] of ['offer.pdf', 'privacy.txt'].entries()) {
    expect(mail.attachments![i].content).toEqual(readFileSync(join(service.dataDir, 'terms', name)));
  }
});
it('независимая очистка охватывает незавершённую запись и задание, но не удаляет журналы', () => {
  const dir = service.dataDir;
  const name = 'IK-' + 'a'.repeat(32) + '.job';
  for (const file of [name, '.' + name + '.aaaa.tmp', 'journal'])
    writeFileSync(join(dir, file), JSON.stringify({ createdAt: new Date(time) }));
  removeExpired(dir, time + 3600000);
  expect(readdirSync(dir)).toContain(name);
  removeExpired(dir, time + 86400000);
  expect(readdirSync(dir).filter((file) => file.includes(name))).toHaveLength(0);
  expect(readdirSync(dir)).toContain('journal');
});

it('смена получателя ждёт начатую передачу и блокирует следующие письма старой версии', async () => {
  const send = Promise.withResolvers<'accepted'>();
  const settings = new MailSettings(
    prodEnv({ PAYMENTS_MAIL_TOKEN: token, CMS_MAIL_RECIPIENTS: 'info@ikpk.su,office@example.invalid' }),
    service.dataDir,
    () => time,
    async (_c, m) => (m ? send.promise : 'checked'),
  );
  await settings.admin('check', { connection });
  await settings.admin('apply', { connection });
  await settings.admin('recipient', { recipient });
  const message = { to: recipient.address, subject: 'subject', text: 'demo' };
  const first = settings.send(1, message, () => {});
  const swap = settings.admin('recipient', { recipient: { version: 2, address: 'office@example.invalid' } });
  expect(await settings.send(1, message, () => {})).toBe('waiting');
  send.resolve('accepted');
  expect(await first).toBe('accepted');
  expect(await swap).toBe('applied');
  expect(settings.recipient?.version).toBe(2);
});

it('не повторяет передачу после разрыва сокета с неясным исходом', () => {
  expect(classify({ code: 'ECONNECTION', command: 'CONN' })).toBe('unknown');
  expect(classify({ code: 'ESOCKET', command: 'CONN' })).toBe('unknown');
  expect(classify({ command: 'DATA', responseCode: 451 })).toBe('temporary');
});

it('сохраняет строки дня после восстановления старой копии и добавляет новые с сигналом о расхождении', async () => {
  const root = join(service.dataDir, 'consent-logs');
  await postPayments(service.url, validPayload());
  service.writeRecords([]);
  await postPayments(service.url, validPayload({ amount: 2 }));
  const lines = readFileSync(join(root, 'offer_accepted', '2026-12-28.jsonl'), 'utf8')
    .trim()
    .split('\n');
  expect(lines).toHaveLength(2);
  expect(readdirSync(service.dataDir)).toContain('2026-12-28.incomplete');
});

it('после подмены адреса в CMS требуется ручная сверка и новая версия даже после рестарта', async () => {
  await configure();
  const env = prodEnv({
    PAYMENTS_MAIL_TOKEN: token,
    CMS_MAIL_TOKEN: 'other'.repeat(10),
    CMS_MAIL_URL: 'https://cms.invalid',
  });
  const control = () => new MailSettings(env, service.dataDir, () => time, smtp);
  const poll = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      Response.json({ connection, recipient: { ...recipient, address: 'other@example.invalid' } }),
    );
  try {
    await control().poll();
    const restarted = control();
    poll.mockResolvedValueOnce(Response.json({ connection, recipient }));
    await restarted.poll();
    expect(restarted.recipient).toBeUndefined();
    expect(await restarted.admin('recipient', { recipient: { ...recipient, version: 2 } })).toBe('blocked');
    poll.mockResolvedValueOnce(Response.json({ connection, recipient: { ...recipient, version: 3 } }));
    await restarted.poll();
    poll.mockResolvedValueOnce(Response.json({ connection, recipient: { ...recipient, version: 2 } }));
    await restarted.poll();
    expect(poll.mock.calls.at(-1)?.[1]?.headers).toMatchObject({
      'x-recipient-version': '1',
      'x-recipient-floor': '3',
    });
    expect(await restarted.admin('recipient', { recipient: { ...recipient, version: 4 }, recover: true })).toBe(
      'applied',
    );
    expect(restarted.recipient?.version).toBe(4);
  } finally {
    poll.mockRestore();
  }
});

it('при исчезновении задания и результата сообщает о пропуске и не создаёт письмо заново', async () => {
  await configure();
  await postPayments(service.url, data());
  await vi.waitFor(() => expect(smtp).toHaveBeenCalledTimes(2));
  rmSync(join(service.dataDir, 'confirmation-queue'), { recursive: true });
  const settings = new MailSettings(prodEnv({ PAYMENTS_MAIL_TOKEN: token }), service.dataDir, () => time, smtp);
  const queue = new MailQueue(
    service.dataDir,
    settings,
    () => time,
    () => service.readRecords() as PaymentRecord[],
  );
  const log = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    queue.start();
    expect(log).toHaveBeenCalledWith('payment_mail_missing\n');
    expect(smtp).toHaveBeenCalledTimes(2);
  } finally {
    queue.stop();
    log.mockRestore();
  }
});

it('при настроенном SMTP редакция без почты не ставит задание до или после тестового письма', async () => {
  await configure();
  const body = validPayload();
  expect((await postPayments(service.url, body)).status).toBe(201);
  expect(await admin('test', action())).toBe('accepted');
  const termsRevision = writeTestTerms(join(service.dataDir, 'terms'), { mailEnabled: true });
  expect((await postPayments(service.url, { ...body, termsRevision })).status).toBe(200);
  expect(smtp).toHaveBeenCalledTimes(2);
  expect(smtp.mock.calls[1][1]?.attachments).toBeUndefined();
  expect(readdirSync(service.dataDir)).not.toContain('confirmation-queue');
  expect(service.readRecords()).toHaveLength(1);
});

it('восстанавливает незавершённый день после долгого простоя, если источник сохранился', async () => {
  await postPayments(service.url, validPayload());
  const state = service.dataDir;
  const logs = join(state, 'consent-logs');
  rmSync(logs, { recursive: true });
  writeFileSync(join(state, '2026-12-28.incomplete'), '2026-12-28');
  reconcileLogs(logs, service.readRecords() as PaymentRecord[], time + 30 * 86400000, undefined, state);
  expect(readdirSync(state)).not.toContain('2026-12-28.incomplete');
  expect(readdirSync(join(logs, 'offer_accepted'))).toEqual(['2026-12-28.jsonl']);
});
