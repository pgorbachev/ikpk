import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateAtomic } from './atomic-file.js';
import { HOST, SENDER, smtpTransport, type Connection, type Letter, type Outcome, type Smtp } from './smtp.js';

type Recipient = { address: string; version: number };
type Stamp = {
  automatic?: { version: number; period: string | null };
  connection?: { version: number; id: string; tag: string };
  recipient?: Recipient;
  paused?: boolean;
  recipientConflict?: boolean;
  recipientFloor?: number;
  connectionFloor?: number;
  lastTest?: { at: number; id: string };
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const validVersion = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;
const exact = (obj: object, fields: string[]) => Object.keys(obj).every((k) => fields.includes(k));
export const alertOperator = (code: string) => process.stderr.write('payment_mail_' + code + '\n');

function validConnection(value: unknown): value is Connection {
  const c = value as Connection & { auth?: string };
  return (
    c?.host === HOST &&
    c.port === 465 &&
    c.secure === true &&
    c.login === SENDER &&
    c.from === SENDER &&
    validVersion(c.version) &&
    typeof c.id === 'string' &&
    uuid.test(c.id) &&
    typeof c.password === 'string' &&
    c.password.length > 0 &&
    c.password.length <= 1024 &&
    (!('auth' in c) || c.auth === 'app-password') &&
    exact(c, ['host', 'port', 'secure', 'login', 'from', 'version', 'id', 'password', 'auth'])
  );
}

export class MailSettings {
  private state: Stamp = {};
  private connection?: Connection;
  private until = 0;
  private recipientUntil = 0;
  private draft?: { tag: string; until: number };
  private readonly path: string;
  private readonly smtp: Smtp;
  private readonly allowed: string[];
  private hits: number[] = [];
  private polling = false;
  private broken = false;
  private busy = false;
  private afterTransfer?: () => void;

  constructor(
    private env: NodeJS.ProcessEnv,
    dir: string,
    private now: () => number,
    smtp?: Smtp,
  ) {
    this.path = join(dir, 'mail-control.json');
    this.allowed = (env.CMS_MAIL_RECIPIENTS ?? 'info@ikpk.su').split(',').map((s) => s.trim());
    this.smtp =
      smtp ??
      (env.PAYMENT_MODE === 'prod' ? smtpTransport : async (_c, message) => (message ? 'accepted' : 'checked'));
    try {
      if (existsSync(this.path)) {
        this.state = JSON.parse(readFileSync(this.path, 'utf8'));
        if (
          !this.state ||
          typeof this.state !== 'object' ||
          Array.isArray(this.state) ||
          (this.state.automatic !== undefined &&
            (!validVersion(this.state.automatic.version) ||
              (this.state.automatic.period !== null &&
                (typeof this.state.automatic.period !== 'string' || !uuid.test(this.state.automatic.period))))) ||
          (this.state.connection && !validVersion(this.state.connection.version)) ||
          (this.state.recipient && !this.validRecipient(this.state.recipient))
        )
          throw Error();
      }
    } catch {
      this.state = {};
      this.broken = true;
      alertOperator('invalid_control');
    }
  }

  authorized(header?: string) {
    const key = this.env.PAYMENTS_MAIL_TOKEN;
    if (!key || key.length < 32 || key === this.env.CMS_MAIL_TOKEN || this.env.PAYMENT_MODE === 'demo')
      return false;
    const token = Buffer.from('Bearer ' + key);
    const supplied = Buffer.from(header ?? '');
    return token.length === supplied.length && timingSafeEqual(token, supplied);
  }
  private validRecipient(value: unknown): value is Recipient {
    const r = value as Recipient;
    return (
      validVersion(r?.version) &&
      typeof r.address === 'string' &&
      exact(r, ['address', 'version']) &&
      /^[\w.+-]+@[a-z\d.-]+\.[a-z]+$/i.test(r.address) &&
      this.allowed.includes(r.address)
    );
  }
  private tag(c: Connection) {
    return createHmac('sha256', this.env.PAYMENTS_MAIL_TOKEN!)
      .update(JSON.stringify([c.version, c.id, c.host, c.port, c.secure, c.from, c.login, c.password]))
      .digest('hex');
  }
  private save(change: Stamp) {
    const state = { ...this.state, ...change };
    try {
      writePrivateAtomic(this.path, JSON.stringify(state));
      this.state = state;
    } catch (e) {
      this.broken = true;
      alertOperator('control_failed');
      throw e;
    }
  }
  get status() {
    if (this.broken) return 'error';
    if (this.state.recipientConflict) return 'recipient_conflict';
    if (this.now() >= this.until) this.connection = undefined;
    if (this.state.paused) return 'paused';
    if (!this.state.recipient || !this.state.connection) return 'unconfigured';
    if (!this.connection || this.now() >= Math.min(this.until, this.recipientUntil)) return 'expired';
    return 'ready';
  }
  get recipient() {
    return this.status === 'ready' ? this.state.recipient : undefined;
  }
  get period() {
    // Unknown is not a cancellation. Keep pending jobs until recovery or expiry.
    return this.broken ? undefined : this.state.automatic?.period ?? null;
  }

  get mode() {
    if (this.broken) return;
    return { enabled: !!this.period, version: this.state.automatic?.version ?? 0 };
  }

  // This synchronous commit shares the payment admission event loop. Turning
  // off must not wait for a busy or unavailable SMTP connection.
  changeMode(body: Record<string, unknown>, hasMailEdition: boolean) {
    const current = this.mode;
    if (!current || !body || typeof body !== 'object' || Array.isArray(body) ||
        typeof body.enabled !== 'boolean' || body.enabled === current.enabled ||
        body.version !== current.version || !Number.isSafeInteger(current.version + 1)) return 'blocked';
    if (body.enabled) {
      const dest = this.recipient;
      if (!hasMailEdition || !dest || this.busy || this.afterTransfer ||
          !exact(body, ['enabled', 'version', 'connectionId', 'recipientVersion', 'recipientAddress']) ||
          body.recipientAddress !== dest.address ||
          body.connectionId !== this.connection?.id || body.recipientVersion !== dest.version) return 'blocked';
    } else if (!exact(body, ['enabled', 'version'])) return 'blocked';
    this.save({ automatic: { version: current.version + 1, period: body.enabled ? randomUUID() : null } });
    return 'applied';
  }

  get currentVersion() {
    return this.state.recipient?.version;
  }

  async poll() {
    const { CMS_MAIL_URL: origin, CMS_MAIL_TOKEN: token, PAYMENTS_MAIL_TOKEN: key } = this.env;
    if (
      !origin ||
      !token ||
      !key ||
      key.length < 32 ||
      token.length < 32 ||
      key === token ||
      this.broken ||
      this.polling ||
      this.env.PAYMENT_MODE === 'demo'
    )
      return;
    this.polling = true;
    const stamp = this.state;
    try {
      const url = new URL('/internal/mail/config', origin);
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) throw Error();
      const response = await fetch(url, {
        headers: {
          Authorization: 'Bearer ' + token,
          'x-mail-status': this.status,
          'x-connection-id': stamp.connection?.id ?? '',
          'x-connection-version': String(Math.max(stamp.connection?.version ?? 0, stamp.connectionFloor ?? 0)),
          // Only the applied version may acknowledge a pending change. The
          // high-water mark is for allocating a new version after recovery.
          'x-recipient-version': String(stamp.recipient?.version ?? 0),
          'x-recipient-floor': String(stamp.recipientFloor ?? 0),
          'x-recipient-address': stamp.recipient?.address ?? '',
        },
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw Error();
      const { connection: c, recipient: r } = (await response.json()) as {
        connection: unknown;
        recipient: unknown;
      };
      if (stamp.connection !== this.state.connection || stamp.recipient !== this.state.recipient) return;
      if (stamp.connection || c) {
        if (validConnection(c) && this.tag(c) === stamp.connection?.tag) {
          this.connection = c;
          this.until = this.now() + 60000;
        } else {
          this.until = 0;
          this.connection = undefined;
          const floor = Math.max(this.state.connectionFloor ?? 0, validConnection(c) ? c.version : 0);
          if (!this.state.paused || floor !== this.state.connectionFloor)
            this.save({ paused: true, connectionFloor: floor });
          alertOperator('connection_mismatch');
        }
      }
      if (stamp.recipient || r) {
        if (
          this.validRecipient(r) &&
          stamp.recipient?.version === r.version &&
          stamp.recipient.address === r.address
        )
          this.recipientUntil = this.now() + 60000;
        else {
          this.recipientUntil = 0;
          const floor = Math.max(this.state.recipientFloor ?? 0, this.validRecipient(r) ? r.version : 0);
          if (!this.state.recipientConflict || floor !== this.state.recipientFloor)
            this.save({ recipientConflict: true, recipientFloor: floor });
          alertOperator('recipient_mismatch');
        }
      }
    } catch {
      alertOperator('config_unavailable');
    } finally {
      this.polling = false;
    }
  }

  private limit() {
    const t = this.now();
    this.hits = this.hits.filter((at) => at > t - 60000);
    if (this.hits.length >= 30) return false;
    this.hits.push(t);
    return true;
  }
  private async invoke(c: Connection, mail?: Letter): Promise<Outcome> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.smtp(c, mail),
        new Promise<Outcome>((resolve) => {
          timer = setTimeout(() => resolve(mail ? 'unknown' : 'error'), 10000);
        }),
      ]);
    } catch {
      return mail ? 'unknown' : 'error';
    } finally {
      clearTimeout(timer);
    }
  }
  async send(version: number, message: Letter, markStarted: () => void): Promise<Outcome | 'waiting'> {
    const r = this.recipient;
    if (
      this.busy ||
      this.afterTransfer ||
      !this.connection ||
      !r ||
      r.version !== version ||
      r.address !== message.to ||
      !this.limit()
    )
      return 'waiting';
    this.busy = true;
    try {
      markStarted();
      const outcome = await this.invoke(this.connection, message);
      if (outcome === 'pause') {
        this.save({ paused: true });
        alertOperator('paused');
      }
      return outcome;
    } finally {
      this.busy = false;
      this.releaseTransfer();
    }
  }

  private releaseTransfer() {
    this.afterTransfer?.();
  }

  async admin(op: string, body: Record<string, unknown>) {
    if (this.afterTransfer) return 'blocked';
    if (this.busy && (op === 'recipient' || op === 'apply')) {
      await new Promise<void>((resolve) => {
        this.afterTransfer = resolve;
      });
      this.afterTransfer = undefined;
    }
    if (this.broken || this.busy || !body || typeof body !== 'object') return 'blocked';
    const { connection: c, recipient: r } = body;
    if (op === 'test' && exact(body, ['connectionId', 'recipientVersion', 'actionId'])) {
      const dest = this.recipient;
      const id = body.actionId;
      if (
        !dest ||
        typeof id !== 'string' ||
        !uuid.test(id) ||
        id === this.state.lastTest?.id ||
        body.connectionId !== this.connection?.id ||
        body.recipientVersion !== dest.version
      )
        return 'blocked';
      if (this.state.lastTest && this.now() - this.state.lastTest.at < 60000) return 'limited';
      const result = await this.send(
        dest.version,
        {
          to: dest.address,
          subject: 'ИКПК. Проверка отправки почты',
          text: 'Это тестовое письмо с сайта ИКПК',
        },
        () => this.save({ lastTest: { id, at: this.now() } }),
      );
      return ['accepted', 'unknown'].includes(result) ? result : 'error';
    }
    if (op === 'recipient' && exact(body, ['recipient', 'recover']) && this.validRecipient(r)) {
      const prev = this.state.recipient;
      if (!this.state.recipientConflict && prev?.version === r.version && prev.address === r.address)
        return 'applied';
      if (this.state.recipientConflict ? body.recover !== true : body.recover !== undefined) return 'blocked';
      const floor = Math.max(prev?.version ?? 0, this.state.recipientFloor ?? 0);
      if ((!prev && !floor && r.address !== 'info@ikpk.su') || r.version !== floor + 1) return 'blocked';
      this.save({ recipient: r, recipientConflict: false, recipientFloor: undefined });
      this.recipientUntil = this.now() + 60000;
      return 'applied';
    }
    if (!exact(body, ['connection']) || !validConnection(c)) return 'blocked';
    const tag = this.tag(c);
    if (op === 'apply' && this.state.connection?.tag === tag && !this.state.paused) return 'applied';
    if (
      c.version !== Math.max(this.state.connection?.version ?? 0, this.state.connectionFloor ?? 0) + 1 ||
      c.id === this.state.connection?.id
    )
      return 'blocked';
    if (op === 'check') {
      if (!this.limit()) return 'limited';
      this.busy = true;
      this.draft = undefined;
      try {
        if ((await this.invoke(c)) !== 'checked') return 'error';
        this.draft = { tag, until: this.now() + 600000 };
        return 'checked';
      } finally {
        this.busy = false;
        this.releaseTransfer();
      }
    }
    if (op === 'apply' && this.draft?.tag === tag && this.now() < this.draft.until) {
      this.save({ connection: { id: c.id, version: c.version, tag }, paused: false, connectionFloor: undefined });
      this.connection = c;
      this.until = this.now() + 60000;
      this.draft = undefined;
      return 'applied';
    }
    return 'blocked';
  }
}
