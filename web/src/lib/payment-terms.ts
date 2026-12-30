import { PUBLIC_OFFER_STAMPED_HREF } from './public-offer.ts';

const processing = 'Согласен на обработку персональных данных для приёма и обработки платежа за обучение, включая передачу необходимых данных ЮKassa.';
const journalOnly = 'ИКПК бессрочно хранит записи о подтверждениях в журналах сайта';
const withMail = 'Согласен, чтобы сайт мог отправить ИКПК через почтовый сервис подтверждение с моей фамилией, именем, отчеством (при наличии), адресом электронной почты, названием и датой начала семинара (если указана) и суммой из формы. ИКПК бессрочно хранит полученное письмо с вложениями и записи о подтверждениях в журналах сайта. Сайт хранит данные в очереди отправки до 24 часов. Почтовый сервис хранит временные копии при отправке до 24 часов.';

// Политика и управляемый PDF становятся окончательными только после рендера.
// Приватный комплект и фактическую ревизию выпускает astro:build:done.
export const revisionMarker = '__IKPK_TERMS_REVISION__';

export function getPaymentTerms(offerUrl: string = PUBLIC_OFFER_STAMPED_HREF) {
  // Меняется только при публикации согласованной редакции, независимо от состояния SMTP.
  const mailEnabled = process.env.WEB_PAYMENT_CONFIRMATION_MAIL === '1';
  return {
    mailEnabled,
    offerText: 'Принимаю условия публичной оферты на оказание платных образовательных услуг.',
    consentText: processing + ' ' + (mailEnabled ? withMail : journalOnly),
    offerLabel: 'Публичная оферта',
    privacyLabel: 'Политика конфиденциальности',
    offerUrl,
    privacyUrl: '/politika-konfidencialnosti',
    termsRevision: revisionMarker,
  };
}
