export const BOOK_PAGE_SLUG = 'knigi-i-uchebnye-materialy';
export const BOOK_PAGE_TEXT = 'body';
export const BOOK_PAGE_MAX_LENGTH = 5000;

export function checkBookIntroduction(value: unknown) {
  if (typeof value !== 'string' || value.trim().length === 0) return 'Введите вводный текст страницы книг.';
  if (value.length > BOOK_PAGE_MAX_LENGTH) return `Текст не должен быть длиннее ${BOOK_PAGE_MAX_LENGTH} символов.`;
  if ([...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f;
  })) return 'Текст содержит недопустимые управляющие символы.';
  return null;
}

export function checkBookSellerDetails(name: unknown, inn: unknown, ogrnip: unknown): string | null {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 300) {
    return 'Укажите имя или наименование продавца длиной до 300 символов.';
  }
  if ([inn, ogrnip].some((value) => value != null && typeof value !== 'string')) {
    return 'Введите ИНН и ОГРНИП цифрами.';
  }
  const normalizedInn = typeof inn === 'string' ? inn.trim() : '';
  const normalizedOgrnip = typeof ogrnip === 'string' ? ogrnip.trim() : '';
  if (!normalizedInn && !normalizedOgrnip) return null;
  if (!/^\d{10}(?:\d{2})?$/.test(normalizedInn)) return 'Введите ИНН из 10 или 12 цифр.';
  if (!/^\d{15}$/.test(normalizedOgrnip)) return 'Введите ОГРНИП из 15 цифр.';
  return null;
}
