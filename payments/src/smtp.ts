import { lookup } from 'node:dns/promises';
import { createTransport } from 'nodemailer';

export type Connection = {
  host: string;
  port: number;
  secure: boolean;
  login: string;
  from: string;
  password: string;
  version: number;
  id: string;
};
export type Letter = {
  to: string;
  subject: string;
  text: string;
  attachments?: { filename: string; content: Buffer; contentType: string }[];
};
export type Outcome = 'checked' | 'accepted' | 'pause' | 'temporary' | 'unknown' | 'error';
export type Smtp = (connection: Connection, message?: Letter) => Promise<Outcome>;
export const SENDER = 'no-reply@ikpk.su';
export const HOST = 'smtp.yandex.ru';

function publicAddress(ip: string) {
  const [a, b] = ip.split('.').map(Number);
  return (
    a !== 0 &&
    a !== 10 &&
    a !== 127 &&
    a < 224 &&
    !(a === 100 && b >= 64 && b < 128) &&
    !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b < 32) &&
    !(a === 192 && (b === 168 || b === 0)) &&
    !(a === 198 && (b === 18 || b === 19))
  );
}

export function classify(error: unknown): Outcome {
  const e = error as { code?: string; responseCode?: number; command?: string };
  if (e?.code === 'EAUTH' || /^(AUTH|MAIL FROM)/i.test(e?.command ?? '')) return 'pause';
  if (e?.responseCode && e.responseCode >= 500) return 'error';
  // Nodemailer also tags mid-transfer socket errors as CONN. Only retry
  // explicit transient replies or failures known to precede transmission.
  if ((e?.responseCode && e.responseCode >= 400) || e?.code === 'ECONNECTION' || e?.code === 'EDNS') return 'temporary';
  // A socket failure after DATA might mean the server already accepted the message.
  return 'unknown';
}

export const smtpTransport: Smtp = async (config, message) => {
  const signal = AbortSignal.timeout(10000);
  let ip: string;
  try {
    ip = (await lookup(HOST, { family: 4 })).address;
  } catch {
    return 'temporary';
  }
  if (signal.aborted || !publicAddress(ip)) return 'pause';
  const client = createTransport({
    host: ip,
    port: 465,
    secure: true,
    servername: HOST,
    forceAuth: true,
    auth: { user: SENDER, pass: config.password },
    tls: { servername: HOST, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 10000,
  });
  try {
    if (!message) {
      await client.verify();
      return 'checked';
    }
    const result = await client.sendMail({ ...message, from: SENDER, signal });
    return result.accepted.length === 1 ? 'accepted' : 'error';
  } catch (e) {
    return classify(e);
  } finally {
    client.close();
  }
};
