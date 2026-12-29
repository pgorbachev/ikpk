import {
  openSync,
  fsyncSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import type { PaymentRecord } from './app.js';
import { writePrivateAtomic } from './atomic-file.js';
import { moscowTime } from './terms.js';

const events = ['payment_form_accepted', 'offer_accepted', 'personal_data_consent_granted'] as const;

function link(target: string, path: string) {
  try {
    if (readlinkSync(path) !== target) throw Error('unexpected journal link');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    symlinkSync(target, path);
  }
}

// One pointer per Moscow day switches the three files together. Never shrink
// existing history if the payment store came from a partial backup.
function publish(root: string, day: string, records: PaymentRecord[]) {
  const parent = join(root, '.days', day);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const pointer = join(parent, 'current');
  let gap = false;
  const files = events.map((event, index) => {
    const dir = join(root, event);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw Error('journal path');
    link('../.days/' + day + '/current/' + event, join(dir, day + '.jsonl'));
    const path = join(pointer, event);
    const previous = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const lines = new Set(
      records.map((r) =>
        JSON.stringify({
          timestamp: moscowTime(r.createdAt),
          event,
          confirmation_id: r.confirmationId,
          revision: index === 1 ? r.offerRevision : index === 2 ? r.consentRevision : undefined,
        }),
      ),
    );
    const history = new Set(previous.split('\n').filter(Boolean));
    for (const line of history) {
      if (lines.has(line)) continue;
      const row = JSON.parse(line);
      if (
        row.event !== event ||
        !/^IK-[a-f0-9]{32}$/.test(row.confirmation_id) ||
        records.some((r) => r.confirmationId === row.confirmation_id)
      )
        throw Error('journal conflict');
      gap = true;
    }
    const text = [...new Set([...history, ...lines])].join('\n') + '\n';
    return { event, text, changed: previous !== text };
  });
  if (!files.some((f) => f.changed)) return gap;
  const old = existsSync(pointer) ? readlinkSync(pointer) : '';
  const next = mkdtempSync(join(parent, 'set-'));
  for (const { event, text } of files) writePrivateAtomic(join(next, event), text);
  symlinkSync(basename(next), next + '.link');
  renameSync(next + '.link', pointer);
  const fd = openSync(parent, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (/^set-[a-zA-Z0-9]+$/.test(old)) rmSync(join(parent, old), { recursive: true });
  return gap;
}

// Store the intent beside payments.json so that a failed journal volume
// cannot hide an interruption between acceptance and publishing all three files.
export function markLogDay(dir: string, day: string) {
  try {
    writePrivateAtomic(join(dir, day + '.incomplete'), day);
  } catch {
    process.stderr.write('consent_logs_incomplete\n');
  }
}

export function reconcileLogs(
  root: string,
  records: PaymentRecord[],
  now: number,
  onlyDay?: string,
  stateDir = root,
) {
  const days = new Map<string, PaymentRecord[]>();
  for (const r of records) {
    if (!r.confirmationId) continue;
    const day = moscowTime(r.createdAt).slice(0, 10);
    if (onlyDay && day !== onlyDay) continue;
    if (
      !onlyDay &&
      now - Date.parse(day + 'T00:00:00+03:00') > 14 * 86400000 &&
      !existsSync(join(stateDir, day + '.incomplete'))
    )
      continue;
    if (!days.has(day)) days.set(day, []);
    days.get(day)!.push(r);
  }
  for (const [day, group] of days) {
    const marker = join(stateDir, day + '.incomplete');
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      if (publish(root, day, group)) throw Error('journal gap');
      if (existsSync(marker)) unlinkSync(marker);
    } catch {
      try {
        writePrivateAtomic(marker, day);
      } catch {
        /* independent alarm below */
      }
      process.stderr.write('consent_logs_incomplete\n');
    }
  }
}
