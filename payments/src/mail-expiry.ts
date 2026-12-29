import { readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

// A minute timer runs independently of the sender. Start removal a little
// early so that even a final SMTP timeout fits inside the 24-hour ceiling.
export const expiry = 24 * 3600000 - 120000;
export function removeExpired(dir: string, now: number) {
  let failed = false;
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const file of files) {
    if (!/^(?:IK-[a-f0-9]{32}\.job|\.IK-[a-f0-9]{32}\.job\.[a-f0-9]+\.tmp)$/.test(file)) continue;
    const path = join(dir, file);
    try {
      let at = statSync(path).mtimeMs;
      try {
        const created = Date.parse(JSON.parse(readFileSync(path, 'utf8')).createdAt);
        if (Number.isFinite(created)) at = Math.min(at, created);
      } catch {
        /* an incomplete atomic write still expires */
      }
      if (at + expiry <= now) {
        unlinkSync(path);
        process.stderr.write('payment_mail_expired\n');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed = true;
    }
  }
  if (failed) throw Error('payment_mail_cleanup_failed');
}
