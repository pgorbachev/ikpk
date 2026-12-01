export const MAX_BODY_LENGTH = 250_000;

export function htmlToText(value: unknown): string {
  if (typeof value !== 'string') return '';
  const entities: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»',
    mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©',
  };
  return value
    .replace(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_all, double, single, label) => `[${label.replace(/<[^>]*>/g, '')}](${double ?? single})`)
    .replace(/<h2\b[^>]*>/gi, '\n# ').replace(/<h3\b[^>]*>/gi, '\n## ')
    .replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**')
    .replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, '*$1*')
    .replace(/<li\b[^>]*>/gi, '\n- ').replace(/<\/(?:p|h[2-6]|li|div|blockquote|ul|ol)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
      if (entity.startsWith('#x') || entity.startsWith('#')) {
        const point = Number.parseInt(entity.startsWith('#x') ? entity.slice(2) : entity.slice(1), entity.startsWith('#x') ? 16 : 10);
        return Number.isInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
      }
      return entities[entity.toLowerCase()] ?? match;
    })
    .replace(/[\t\r ]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function safeHref(raw: string): string | null {
  const href = raw.trim();
  if (!href || href.startsWith('//') || [...href].some((character) => character.charCodeAt(0) <= 0x20 || character.charCodeAt(0) === 0x7f)) return null;
  if (href.startsWith('/') || /^(?:https?:|mailto:|tel:)/i.test(href)) return href;
  return null;
}

export function textToHtml(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_BODY_LENGTH) return null;
  if ([...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f;
  })) return null;
  const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const inline = (text: string) => escape(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (match, label, escapedHref) => {
      const hrefText = escapedHref.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
      const href = safeHref(hrefText);
      if (!href) return match;
      const external = /^https?:/i.test(href);
      return `<a href="${escape(href)}"${external ? ' rel="noopener noreferrer"' : ''}>${label}</a>`;
    });
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  const output: string[] = [];
  let list: string[] = [];
  const flushList = () => {
    if (list.length) output.push(`<ul>${list.map((item) => `<li>${inline(item)}</li>`).join('')}</ul>`);
    list = [];
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const bullet = line.match(/^[-*]\s+(.+)$/);
    if (bullet) { list.push(bullet[1]); continue; }
    flushList();
    if (!line) continue;
    if (line.startsWith('## ')) output.push(`<h3>${inline(line.slice(3))}</h3>`);
    else if (line.startsWith('# ')) output.push(`<h2>${inline(line.slice(2))}</h2>`);
    else output.push(`<p>${inline(line)}</p>`);
  }
  flushList();
  return output.join('\n');
}

export function htmlForEditorValue(value: string, previousHtml: unknown): string | null {
  return typeof previousHtml === 'string' && value === htmlToText(previousHtml)
    ? previousHtml
    : textToHtml(value);
}
