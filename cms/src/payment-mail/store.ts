import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { withPublicationLock, writeJsonAtomic } from '../seminar-management/site-refresh-operation.js';

export const PROFILE = {
  host: 'smtp.yandex.ru', port: 465, secure: true,
  login: 'no-reply@ikpk.su', from: 'no-reply@ikpk.su',
} as const;
export type Connection = typeof PROFILE & { id: string; version: number; password: string };
export type Recipient = { address: string; version: number };
export type Operation = 'check' | 'apply' | 'recipient' | 'test' | 'automatic';
export type Result = 'checked' | 'applied' | 'blocked' | 'accepted' | 'limited' | 'error' | 'unknown' | 'pending';
export type Audit = {
  actor: number;
  operation: Operation;
  result: Result;
  time: string;
  connectionVersion: number;
  recipientVersion: number;
  fields?: string[];
  previousAddress?: string;
  address?: string;
  previousVersion?: number;
  enabled?: boolean;
};

export type Settings = {
  connection: Connection | null;
  recipient: Recipient | null;
  applying?: { connection: Connection; actor: number };
  confirming?: { recipient: Recipient; actor: number };
  audit: Audit[];
  lastTest?: number;
};

// Keep this out of Strapi's content API, data transfer, exports and static snapshots.
// Only the sealed settings and their audit share an atomic commit on the CMS host.
export function openMailStore(publicDir: string) {
  const directory = process.env.CMS_MAIL_DIR;
  const encoded = process.env.CMS_MAIL_KEY;
  if (!directory || !isAbsolute(directory) || !encoded) throw new Error('mail disabled');
  const key = Buffer.from(encoded, 'base64');
  const dir = realpathSync(directory);
  const local = statSync(dir);
  const distance = relative(realpathSync(publicDir), dir);
  if (key.length !== 32 || key.toString('base64') !== encoded ||
      !local.isDirectory() || (local.mode & 0o077) !== 0 || local.uid !== process.getuid?.() ||
      !(distance === '..' || distance.startsWith('../'))) throw new Error('mail unavailable');
  const file = join(dir, 'settings.json');
  const lock = join(dir, 'settings.lock');

  function load(): Settings {
    let source: string;
    try {
      source = readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { connection: null, recipient: null, audit: [] };
    }
    const { iv, tag, data } = JSON.parse(source);
    const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'), { authTagLength: 16 });
    cipher.setAuthTag(Buffer.from(tag, 'base64'));
    return JSON.parse(Buffer.concat([cipher.update(Buffer.from(data, 'base64')), cipher.final()]).toString());
  }

  function save(state: Settings) {
    const cutoff = new Date();
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
    const since = cutoff.toISOString();
    state.audit = state.audit.filter(entry => entry.time >= since);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()]);
    writeJsonAtomic(file, { iv: iv.toString('base64'), data: data.toString('base64'), tag: cipher.getAuthTag().toString('base64') });
  }

  function change<T>(fn: (state: Settings) => Promise<T>) {
    closeSync(openSync(lock, 'a', 0o600));
    return withPublicationLock(lock, () => fn(load())) as Promise<T>;
  }
  return { load, save, change };
}
