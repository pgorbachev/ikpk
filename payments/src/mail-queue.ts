import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { PaymentRecord } from './app.js';
import { writePrivateAtomic } from './atomic-file.js';
import { alertOperator, MailSettings } from './mail-settings.js';
import { expiry } from './mail-expiry.js';
import { hash, evidenceRevisions, moscowTime, readTerms, type Terms } from './terms.js';
import type { Letter } from './smtp.js';

const DAY = 86400000;
const MAX_JOBS = 1000;
const MAX_BYTES = 16 * 1024 * 1024;
type Fields = {
  firstName: string;
  lastName: string;
  email: string;
  seminar: string;
  amount: number;
  startDate: string | null;
  patronymic: string;
};
type Job = {
  period: string;
  fields: Fields;
  id: string;
  createdAt: string;
  addressHash: string;
  version: number;
  revision: string;
  started: boolean;
  attempts: number;
  next: number;
};

function line(value: string) {
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, ' ').trim();
}

function letter(to: string, job: Job, terms: Terms): Letter {
  const { fields: f, id } = job;
  const m = terms.manifest;
  const [day, time] = moscowTime(job.createdAt).split('T');
  return {
    to,
    subject: 'ИКПК. Подтверждения из формы оплаты ' + id,
    text: [
      'Номер подтверждения — ' + id,
      'Форма принята ' + day.split('-').reverse().join('.') + ' в ' + time.slice(0, 12) + ' МСК (UTC+03:00)',
      '',
      'ФИО — ' + [f.lastName, f.firstName, f.patronymic].map(line).filter(Boolean).join(' '),
      'Email — ' + line(f.email),
      'Семинар — «' + line(f.seminar) + '»',
      'Дата начала — ' + (f.startDate ? f.startDate.split('-').reverse().join('.') : 'не указана'),
      'Сумма из формы — ' + f.amount.toLocaleString('ru-RU').replaceAll('\u00a0', ' ') + ' ₽',
      '',
      'В форме отмечены оба пункта.',
      '1. «' + m.offerText + '» Оферта с печатью, редакция ' + m.offerSha256 + ', приложена в PDF.',
      '2. «' + m.consentText + '» Текст политики, редакция ' + m.privacySha256 + ', приложен в TXT.',
      '',
      'Запись фиксирует отправку формы. Личность и прочтение документов не проверялись. Статус оплаты проверяется отдельно.',
    ].join('\n'),
    attachments: [
      { filename: 'Публичная оферта.pdf', content: terms.offer, contentType: 'application/pdf' },
      {
        filename: 'Политика конфиденциальности.txt',
        content: terms.privacy,
        contentType: 'text/plain; charset=utf-8',
      },
    ],
  };
}

function retain(dir: string, terms: Terms) {
  const folder = join(dir, terms.revision);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const [file, bytes] of [
    ['offer.pdf', terms.offer],
    ['privacy.txt', terms.privacy],
    ['manifest.json', Buffer.from(JSON.stringify(terms.manifest))],
  ] as const) {
    const path = join(folder, file);
    if (!existsSync(path)) writeFileSync(path, bytes, { flag: 'wx', mode: 0o600, flush: true });
  }
  if (readTerms(folder).revision !== terms.revision) throw Error('bundle mismatch');
}

export class MailQueue {
  private timer?: NodeJS.Timeout;
  private running = false;
  private rerun = false;
  private closed = false;
  private root: string;
  constructor(
    dir: string,
    private settings: MailSettings,
    private now: () => number,
    private records: () => PaymentRecord[],
  ) {
    this.root = join(dir, 'confirmation-queue');
  }
  start() {
    this.closed = false;
    try {
      // Only a missing outcome is reported. A payment contains no mail fields
      // and can never be used to reconstruct or resubmit a lost job.
      const files = new Set(existsSync(this.root) ? readdirSync(this.root) : []);
      for (const r of this.records()) {
        if (
          r.mailExpected &&
          Date.parse(r.createdAt) + 14 * DAY > this.now() &&
          !files.has(r.confirmationId + '.job') &&
          !files.has(r.confirmationId + '.result')
        ) {
          alertOperator('missing');
        }
      }
    } catch {
      alertOperator('queue_failed');
    }
    void this.settings.poll().then(() => this.run());
    void this.run();
    this.timer = setInterval(() => {
      void this.settings.poll();
      void this.run();
    }, 30000);
    this.timer.unref();
  }
  stop() {
    this.closed = true;
    clearInterval(this.timer);
  }

  enqueue(record: PaymentRecord, terms: Terms, f: Fields) {
    const period = this.settings.period;
    if (!period || !terms.manifest.mailEnabled || !terms.manifest.mailConsentText) return;
    const dest = this.settings.recipient;
    if (!dest) {
      alertOperator('skipped');
      return;
    }
    const job: Job = {
      period,
      fields: f,
      id: record.confirmationId!,
      version: dest.version,
      addressHash: hash(dest.address),
      createdAt: record.createdAt,
      revision: terms.revision,
      next: 0,
      attempts: 0,
      started: false,
    };
    setImmediate(() => {
      if (this.closed) {
        alertOperator('skipped');
        return;
      }
      try {
        mkdirSync(this.root, { recursive: true, mode: 0o700 });
        if (this.settings.period !== undefined && job.period !== this.settings.period) {
          this.outcome(job, 'cancelled');
          return;
        }
        const jobs = readdirSync(this.root).filter((n) => n.endsWith('.job'));
        const json = JSON.stringify(job);
        const fs = statfsSync(this.root);
        if (
          jobs.length >= MAX_JOBS ||
          fs.bavail * fs.bsize < 2 * MAX_BYTES ||
          jobs.reduce((sum, n) => sum + statSync(join(this.root, n)).size, Buffer.byteLength(json)) > MAX_BYTES
        )
          throw Error('queue full');
        retain(this.root, terms);
        writePrivateAtomic(join(this.root, job.id + '.job'), json);
        void this.run();
      } catch {
        alertOperator('enqueue_failed');
      }
    });
  }

  private finish(path: string, job: Job, result: string) {
    // Deletion precedes best-effort outcome history. A crash with started=true
    // must never turn an ambiguous SMTP transfer into a second delivery.
    unlinkSync(path);
    this.outcome(job, result);
  }

  private outcome(job: Job, result: string) {
    if (result !== 'accepted' && result !== 'cancelled') alertOperator(result);
    writePrivateAtomic(
      join(this.root, job.id + '.result'),
      JSON.stringify({
        id: job.id,
        at: this.now(),
        result,
      }),
    );
  }

  async run() {
    if (this.closed || !existsSync(this.root)) return;
    if (this.running) {
      // A job or a cancellation can arrive while a previous directory
      // snapshot is waiting for SMTP. Sweep again as soon as it settles.
      this.rerun = true;
      return;
    }
    this.rerun = false;
    this.running = true;
    let missingControl = false;
    try {
      let current: Map<string | undefined, PaymentRecord> | undefined;
      for (const file of readdirSync(this.root)) {
        if (this.closed) return;
        const path = join(this.root, file);
        try {
          if (file.endsWith('.tmp')) {
            unlinkSync(path);
            continue;
          }
          if (file.endsWith('.result')) {
            if (JSON.parse(readFileSync(path, 'utf8')).at + 14 * DAY <= this.now()) unlinkSync(path);
            continue;
          }
          if (!/^IK-[a-f0-9]{32}\.job$/.test(file)) continue;
          const job: Job = JSON.parse(readFileSync(path, 'utf8'));
          if (job.id + '.job' !== file || !/^[a-f0-9]{64}$/.test(job.revision)) throw Error('invalid job');
          const done = (reason: string) => this.finish(path, job, reason);
          if (job.started) {
            done('unknown');
            continue;
          }
          if (this.settings.period !== undefined && (!job.period || job.period !== this.settings.period)) {
            done('cancelled');
            continue;
          }
          if (Date.parse(job.createdAt) + expiry <= this.now()) {
            done('expired');
            continue;
          }
          if (this.settings.period === undefined) {
            if (!missingControl) alertOperator('control_missing');
            missingControl = true;
            continue;
          }
          current ??= new Map(this.records().map((r) => [r.confirmationId, r]));
          const record = current.get(job.id);
          if (!record || record.createdAt !== job.createdAt) {
            done('unconfirmed');
            continue;
          }
          if (this.settings.currentVersion && job.version !== this.settings.currentVersion) {
            done('recipient_changed');
            continue;
          }
          const dest = this.settings.recipient;
          if (!dest || job.next > this.now()) continue;
          if (hash(dest.address) !== job.addressHash) {
            done('recipient_changed');
            continue;
          }
          const terms = readTerms(join(this.root, job.revision));
          const revisions = evidenceRevisions(terms.manifest);
          if (
            !terms.manifest.mailEnabled ||
            terms.revision !== job.revision ||
            record.offerRevision !== revisions.offerRevision ||
            record.consentRevision !== revisions.consentRevision
          ) {
            done('invalid_bundle');
            continue;
          }
          const message = letter(dest.address, job, terms);
          const save = () => writePrivateAtomic(path, JSON.stringify(job));
          const result = await this.settings.send(job.version, message, () => {
            job.started = true;
            save();
          });
          if (result === 'waiting' || result === 'temporary' || result === 'pause') {
            if (this.settings.period !== undefined && job.period !== this.settings.period) {
              done('cancelled');
              continue;
            }
            if (result === 'waiting') continue;
          }
          if (Date.parse(job.createdAt) + expiry <= this.now() && result !== 'accepted') {
            done('expired');
            continue;
          }
          if (result === 'temporary' || result === 'pause') {
            job.started = false;
            if (result === 'temporary') {
              job.next = this.now() + ([1, 5, 30][job.attempts++] ?? 120) * 60000;
              alertOperator('delayed');
            }
            save();
          } else done(result);
        } catch {
          alertOperator('job_failed');
        }
      }
      const remaining = readdirSync(this.root);
      const used = new Set(
        remaining
          .filter((n) => n.endsWith('.job'))
          .map((n) => JSON.parse(readFileSync(join(this.root, n), 'utf8')).revision),
      );
      for (const n of remaining) {
        if (/^[0-9a-f]{64}$/.test(n) && !used.has(n)) rmSync(join(this.root, n), { recursive: true });
      }
    } catch {
      alertOperator('queue_failed');
    } finally {
      this.running = false;
      if (this.rerun) void this.run();
    }
  }
}
