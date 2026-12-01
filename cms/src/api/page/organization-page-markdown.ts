export const MAX_BODY_LENGTH = 250_000;

const HTML_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»',
  mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©',
};
const ORGANIZATION_EDITOR_IMAGE_SRCS = new Set([
  '/media/legacy/educationMinistryIcon.png',
  '/media/legacy/scienceEducationMinistryIcon.png',
]);

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity.startsWith('#x') || entity.startsWith('#')) {
      const point = Number.parseInt(entity.startsWith('#x') ? entity.slice(2) : entity.slice(1), entity.startsWith('#x') ? 16 : 10);
      return Number.isInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
    }
    return HTML_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function safeImageSrc(raw: string): string | null {
  const src = decodeHtmlEntities(raw).trim();
  return ORGANIZATION_EDITOR_IMAGE_SRCS.has(src) ? src : null;
}

function imageAttributes(tag: string): { src: string; alt: string } | null {
  const src = tag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const alt = tag.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const safeSrc = src && safeImageSrc(src[1] ?? src[2]);
  if (!safeSrc) return null;
  return { src: safeSrc, alt: decodeHtmlEntities(alt?.[1] ?? alt?.[2] ?? '').split('[').join('').split(']').join('').split('\\').join('') };
}

export function htmlToText(value: unknown, options: { preserveOrganizationImages?: boolean } = {}): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (all, double, single, label) => {
      const imageTag = options.preserveOrganizationImages ? label.match(/<img\b[^>]*>/i)?.[0] : undefined;
      const image = imageTag && imageAttributes(imageTag);
      const href = decodeHtmlEntities(double ?? single);
      if (image && /^https:\/\//i.test(href) && safeHref(href)) return `[![${image.alt}](${image.src})](${href})`;
      return `[${label.replace(/<[^>]*>/g, '')}](${double ?? single})`;
    })
    .replace(/<img\b[^>]*>/gi, (tag) => {
      if (!options.preserveOrganizationImages) return '';
      const image = imageAttributes(tag);
      return image ? `![${image.alt}](${image.src})` : '';
    })
    .replace(/<h2\b[^>]*>/gi, '\n# ').replace(/<h3\b[^>]*>/gi, '\n## ')
    .replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**')
    .replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, '*$1*')
    .replace(/<li\b[^>]*>/gi, '\n- ').replace(/<\/(?:p|h[2-6]|li|div|blockquote|ul|ol)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (_match, entity) => decodeHtmlEntities(`&${entity};`))
    .replace(/[\t\r ]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function safeHref(raw: string): string | null {
  const href = raw.trim();
  if (!href || href.startsWith('//') || [...href].some((character) => character.charCodeAt(0) <= 0x20 || character.charCodeAt(0) === 0x7f)) return null;
  if (href.startsWith('/') || /^(?:https?:|mailto:|tel:)/i.test(href)) return href;
  return null;
}

function renderImageMarkdown(alt: string, rawSrc: string, href?: string): string | null {
  const src = safeImageSrc(rawSrc);
  if (!src) return null;
  const safeAlt = alt.split('[').join('').split(']').join('').split('\\').join('');
  const image = `<img src="${src}" alt="${safeAlt.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}">`;
  if (!href) return image;
  const safe = safeHref(href);
  if (!safe || !/^https:\/\//i.test(safe)) return null;
  const escapedHref = safe.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return `<a href="${escapedHref}" rel="noopener noreferrer">${image}</a>`;
}

export function textToHtml(value: unknown, options: { preserveOrganizationImages?: boolean } = {}): string | null {
  if (typeof value !== 'string' || value.length > MAX_BODY_LENGTH) return null;
  if ([...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f;
  })) return null;
  const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const inline = (text: string) => {
    if (!options.preserveOrganizationImages) {
      return escape(text)
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>')
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (match, label, escapedHref) => {
          const hrefText = escapedHref.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
          const href = safeHref(hrefText);
          if (!href) return match;
          const external = /^https?:/i.test(href);
          return `<a href="${escape(href)}"${external ? ' rel="noopener noreferrer"' : ''}>${label}</a>`;
        });
    }
    const inlineFormatting = (plain: string) => escape(plain)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>');
    const tokenPattern = /\[!\[([^\]]*)\]\(([^)]+)\)\]\(([^)]+)\)|!\[([^\]]*)\]\(([^)]+)\)|\[([^\]]+)\]\(([^)]+)\)|\*\*(.+?)\*\*|(?<!\*)\*([^*]+)\*(?!\*)/g;
    const output: string[] = [];
    let cursor = 0;
    for (const match of text.matchAll(tokenPattern)) {
      const token = match[0];
      const index = match.index ?? 0;
      output.push(escape(text.slice(cursor, index)));
      if (match[1] !== undefined) {
        const image = renderImageMarkdown(match[1], match[2], match[3]);
        if (!image) return null;
        output.push(image);
      } else if (match[4] !== undefined) {
        const image = renderImageMarkdown(match[4], match[5]);
        if (!image) return null;
        output.push(image);
      } else if (match[6] !== undefined) {
        const hrefText = match[7].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
        const href = safeHref(hrefText);
        if (!href) output.push(escape(token));
        else {
          const external = /^https?:/i.test(href);
          output.push(`<a href="${escape(href)}"${external ? ' rel="noopener noreferrer"' : ''}>${inlineFormatting(match[6])}</a>`);
        }
      } else if (match[8] !== undefined) output.push(`<strong>${escape(match[8])}</strong>`);
      else output.push(`<em>${escape(match[9])}</em>`);
      cursor = index + token.length;
    }
    output.push(escape(text.slice(cursor)));
    return output.join('');
  };
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  const output: string[] = [];
  let list: string[] = [];
  const flushList = () => {
    if (list.length) output.push(`<ul>${list.map((item) => `<li>${item}</li>`).join('')}</ul>`);
    list = [];
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const bullet = line.match(/^[-*]\s+(.+)$/);
    if (bullet) {
      const rendered = inline(bullet[1]);
      if (rendered === null) return null;
      list.push(rendered);
      continue;
    }
    flushList();
    if (!line) continue;
    const rendered = line.startsWith('## ') ? inline(line.slice(3)) : line.startsWith('# ') ? inline(line.slice(2)) : inline(line);
    if (rendered === null) return null;
    if (line.startsWith('## ')) output.push(`<h3>${rendered}</h3>`);
    else if (line.startsWith('# ')) output.push(`<h2>${rendered}</h2>`);
    else output.push(`<p>${rendered}</p>`);
  }
  flushList();
  return output.join('\n');
}

export function htmlForEditorValue(value: string, previousHtml: unknown, options: { preserveOrganizationImages?: boolean } = {}): string | null {
  return typeof previousHtml === 'string' && value === htmlToText(previousHtml, options)
    ? previousHtml
    : textToHtml(value, options);
}
