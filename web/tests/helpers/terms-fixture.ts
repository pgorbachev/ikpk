import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const offer = '%PDF-1.4\ntest offer\n%%EOF';
const privacy = 'Тестовая политика конфиденциальности. https://ikpk.su/';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const manifest = {
  mailEnabled: false,
  offerText: 'Принимаю условия публичной оферты на оказание платных образовательных услуг.',
  consentText: 'Согласен на обработку персональных данных для приёма и обработки платежа за обучение, включая передачу необходимых данных ЮKassa. ИКПК бессрочно хранит записи о подтверждениях в журналах сайта',
  offerLabel: 'Публичная оферта',
  privacyLabel: 'Политика конфиденциальности',
  offerUrl: '/documents/publichnaya-oferta-s-pechatyu.pdf',
  privacyUrl: '/politika-konfidencialnosti',
  offerSha256: hash(offer),
  privacySha256: hash(privacy),
};

export const testRevision = hash(JSON.stringify(manifest));

export function writeTestTerms(dir: string, changes: Partial<typeof manifest> & { mailConsentText?: string } = {}): string {
  const serialized = JSON.stringify({ ...manifest, ...changes });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'offer.pdf'), offer);
  writeFileSync(join(dir, 'privacy.txt'), privacy);
  writeFileSync(join(dir, 'manifest.json'), serialized);
  return hash(serialized);
}
