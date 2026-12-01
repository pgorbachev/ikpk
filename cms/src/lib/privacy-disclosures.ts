export function privacyDisclosureError(bodyText: string): string | null {
  const text = bodyText.replace(/\s+/g, ' ');
  if (text.replace(/\s/g, '').length < 2000 || !/персональн/i.test(text)) return 'Добавьте полный текст действующей политики и сведения о персональных данных.';
  const section = (startMarker: string, endMarkers: string[]) => {
    const start = text.toLocaleLowerCase('ru').indexOf(startMarker);
    const ends = endMarkers.map((marker) => text.toLocaleLowerCase('ru').indexOf(marker, start + startMarker.length)).filter((index) => index > start);
    const end = ends.length ? Math.min(...ends) : -1;
    return start >= 0 ? text.slice(start, end > start ? end : undefined).toLocaleLowerCase('ru') : '';
  };
  const chat = section('1.1.4.', ['1.2.']);
  const foreignCounter = section('1.4.2.', ['1.4.3.', '1.4.4.']);
  const ownCounter = section('1.4.4.', ['1.4.5.']);
  const chatData = /(?:^|[^а-яё])имя(?:$|[^а-яё])/i.test(chat) && /телефон|способ связи/i.test(chat) && /текст обращени/i.test(chat);
  const chatRecipients = /битрикс|bitrix/i.test(chat)
    && /(?:переписк|обращени|данн)[\s\S]{0,240}(?:через|по канал|поступ|переда)[\s\S]{0,180}(?:инфраструктур|оператор|платформ)/i.test(chat)
    && /(?:инфраструктур|оператор|платформ)[\s\S]{0,240}(?:администрац|владельц сайта)/i.test(chat);
  const chatTiming = /(?:загрузчик|платформ|чат)[\s\S]{0,160}(?:при открытии страницы|при загрузке страницы)/i.test(chat)
    && /браузер[\s\S]{0,180}(?:платформ|чат)[\s\S]{0,120}до (?:действия|взаимодействия) пользователя/i.test(chat)
    && (/(?:до отправки первого сообщени[яе])[\s\S]{0,120}согласие[\s\S]{0,100}виджет/i.test(chat)
      || /согласие[\s\S]{0,120}до отправки первого сообщени[яе][\s\S]{0,100}виджет/i.test(chat));
  const foreignCounterDisclosure = foreignCounter.includes('57020224')
    && /метрик/i.test(foreignCounter) && /виджет/i.test(foreignCounter) && /отзыв/i.test(foreignCounter)
    && /(?:получател|обработ|обрабат|переда|поступа)[\s\S]{0,100}яндекс/i.test(foreignCounter)
    && /не (?:счётчик|счетчик)[\s\S]{0,100}(?:администрац|сайт)/i.test(foreignCounter);
  const ownCounterDisclosure = ownCounter.includes('39506315') && /метрик/i.test(ownCounter)
    && /администрац/i.test(ownCounter) && /получател[ья][\s\S]{0,100}яндекс/i.test(ownCounter);
  if (!chatData || !chatRecipients || !chatTiming || !foreignCounterDisclosure || !ownCounterDisclosure) {
    return 'Политика должна сохранять сведения о данных и потоке обращений через чат, его получателях и назначении обоих счётчиков. Проверьте разделы 1.1.4 и 1.4.';
  }
  return null;
}
