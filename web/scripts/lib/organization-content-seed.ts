import { defaultTreeAdapter as tree, parse, serialize } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';

type Node = DefaultTreeAdapterMap['node'];
type ParentNode = DefaultTreeAdapterMap['parentNode'];
type ChildNode = DefaultTreeAdapterMap['childNode'];
type Element = DefaultTreeAdapterMap['element'];
type Template = DefaultTreeAdapterMap['template'];
type TextNode = DefaultTreeAdapterMap['textNode'];

type PageMetadata = { title: string; seo_title: string; seo_description: string };

export type OrganizationContentSeed = PageMetadata & {
  intro: string;
  sections: OrganizationContentSeedSection[];
  privacy: PageMetadata & {
    body_html: string;
    previousEdition?: { title: string; source_url: string };
  };
};

export type OrganizationContentSeedSection = {
  anchor: string;
  legacy_anchor: string | undefined;
  kind: 'basic' | 'education' | 'content' | 'pedagogical_staff';
  title: string;
  body_html: string;
  details: Array<{ label: string; value: string; phone_source?: 'center_and_manager' }>;
  programs: Array<{ name: string; duration: string; format: string }>;
  documents: Array<{ title: string; source_url: string }>;
};

type Attachment = { title: string; source_url: string };

function isElement(node: Node): node is Element {
  return 'tagName' in node && node.nodeName !== 'template';
}

function isTemplate(node: Node): node is Template {
  return node.nodeName === 'template';
}

function isParentNode(node: Node): node is ParentNode {
  return isElement(node) || isTemplate(node) || node.nodeName === '#document' || node.nodeName === '#document-fragment';
}

function children(node: ParentNode): ChildNode[] {
  return tree.getChildNodes(node);
}

function attr(node: Node, name: string): string | undefined {
  return isElement(node) ? node.attrs.find((item) => item.name === name)?.value : undefined;
}

function textContent(node: Node): string {
  if (node.nodeName === '#text') return (node as TextNode).value;
  if (node.nodeName === '#comment' || node.nodeName === '#documentType') return '';
  const nested = isTemplate(node) ? node.content : node;
  return isParentNode(nested) ? children(nested).map(textContent).join('') : '';
}

function normalizedText(node: Node): string {
  return textContent(node).replace(/\s+/gu, ' ').trim();
}

function elements(root: Node, predicate: (element: Element) => boolean): Element[] {
  const found: Element[] = [];
  const visit = (node: Node) => {
    if (isElement(node) && predicate(node)) found.push(node);
    const nested = isTemplate(node) ? node.content : node;
    if (isParentNode(nested)) children(nested).forEach(visit);
  };
  visit(root);
  return found;
}

function innerHtml(node: ParentNode): string {
  return filteredInnerHtml(node);
}

function pdfHref(node: Element): string | undefined {
  if (node.tagName !== 'a') return undefined;
  const href = attr(node, 'href')?.trim();
  if (!href || !/\.pdf(?:$|[?#])/iu.test(href)) return undefined;
  return href;
}

function visibleTitle(node: Element): string {
  return normalizedText(node) || attr(node, 'title')?.trim() || '';
}

function attachmentLinks(root: Node): Attachment[] {
  const links = elements(root, (element) => Boolean(pdfHref(element)));
  const byHref = new Map<string, Attachment>();
  for (const link of links) {
    const source_url = pdfHref(link)!;
    const title = visibleTitle(link);
    // Keep an untitled link in the body: separating it would lose the only
    // human-readable name available to the editor.
    if (title && !byHref.has(source_url)) byHref.set(source_url, { title, source_url });
  }
  return [...byHref.values()];
}

function cloneFiltered(
  node: Node,
  options: {
    omitTables?: boolean;
    omitLinks?: Set<string>;
    omitElements?: Set<Element>;
    cutAfter?: Element;
  } = {},
): ChildNode | undefined {
  if (isTemplate(node)) {
    // Templates are inert UI fragments and do not belong in editable content.
    return undefined;
  }
  if (isElement(node)) {
    if (options.omitElements?.has(node)) return undefined;
    if (options.omitTables && node.tagName === 'table') return undefined;
    const href = pdfHref(node);
    if (href && options.omitLinks?.has(href) && visibleTitle(node)) return undefined;

    const copy = tree.createElement(node.tagName, node.namespaceURI, node.attrs.map((item) => ({ ...item })));
    let pastCutoff = false;
    for (const child of children(node)) {
      if (options.cutAfter && child === options.cutAfter) {
        pastCutoff = true;
        continue;
      }
      if (pastCutoff) continue;
      const cloned = cloneFiltered(child, options);
      if (cloned) tree.appendChild(copy, cloned);
    }

    if (['p', 'li', 'ul', 'ol'].includes(node.tagName) && isEmpty(copy)) return undefined;
    return copy;
  }
  if (node.nodeName === '#text') return tree.createTextNode((node as TextNode).value);
  if (node.nodeName === '#comment') return tree.createCommentNode(node.data);
  return undefined;
}

function isEmpty(node: Element): boolean {
  return children(node).every((child) => {
    if (child.nodeName === '#text') return !(child as TextNode).value.trim();
    if (child.nodeName === '#comment') return true;
    return false;
  });
}

function filteredInnerHtml(node: ParentNode, options: Parameters<typeof cloneFiltered>[1] = {}): string {
  const fragment = tree.createDocumentFragment();
  for (const child of children(node)) {
    const cloned = cloneFiltered(child, options);
    if (cloned) tree.appendChild(fragment, cloned);
  }
  return serialize(fragment);
}

function nearestNumericAnchor(section: Element, main: Node): string | undefined {
  for (let parent = section.parentNode; parent && parent !== main; parent = tree.getParentNode(parent)) {
    if (isElement(parent) && /^\d+$/u.test(attr(parent, 'id') ?? '')) return attr(parent, 'id');
  }

  const parent = section.parentNode;
  if (!parent || !('childNodes' in parent)) return undefined;
  const siblings = children(parent);
  const index = siblings.indexOf(section);
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const sibling = siblings[cursor];
    if (!isElement(sibling)) continue;
    const id = attr(sibling, 'id');
    if (id && /^\d+$/u.test(id)) return id;
    break;
  }
  return undefined;
}

function tableRows(table: Element) {
  return elements(table, (element) => element.tagName === 'tr').map((row) =>
    children(row)
      .filter((child): child is Element => isElement(child) && ['td', 'th'].includes(child.tagName))
      .map((cell) => ({ cell, text: normalizedText(cell), header: cell.tagName === 'th' }))
      .filter((cell) => cell.text),
  );
}

function isProgramHeader(cells: Array<{ text: string; header: boolean }>): boolean {
  const text = cells.map(({ text: value }) => value.toLocaleLowerCase('ru')).join(' ');
  return /назван|наименован/u.test(cells[0]?.text.toLocaleLowerCase('ru') ?? '')
    && text.includes('срок')
    && text.includes('форм');
}

function splitStaffSection(
  main: Node,
  details: Element[],
): { heading?: Element; host?: Element; embeddedDetails?: Element } {
  const headings = elements(main, (element) => attr(element, 'id') === 'pedagogical-staff-heading');
  if (headings.length > 1) throw new Error('В источнике несколько якорей педагогического состава');
  const heading = headings[0];
  if (!heading) return {};

  for (let parent = heading.parentNode; parent && parent !== main; parent = tree.getParentNode(parent)) {
    if (isElement(parent) && parent.tagName === 'details') {
      return { heading, host: isElement(heading.parentNode!) ? heading.parentNode as Element : undefined, embeddedDetails: parent };
    }
    if (isElement(parent) && parent.tagName === 'section' && (attr(parent, 'class') ?? '').split(/\s+/u).includes('pedagogical-staff')) {
      return { heading, host: parent };
    }
  }
  const host = heading.parentNode && isElement(heading.parentNode) ? heading.parentNode : undefined;
  const embeddedDetails = details.find((detail) => {
    for (let parent: Node | null = heading; parent; parent = tree.getParentNode(parent)) if (parent === detail) return true;
    return false;
  });
  return { heading, host, embeddedDetails };
}

function createStaffSection(heading: Element, host: Element | undefined): OrganizationContentSeedSection {
  const headingSiblings = host ? children(host) : [];
  const headingIndex = headingSiblings.indexOf(heading);
  const fragment = tree.createDocumentFragment();
  const following = headingIndex < 0 ? [] : headingSiblings.slice(headingIndex + 1);
  const first = following.find(isElement);
  for (const child of following) {
    if (child === first && ['ul', 'ol'].includes(first.tagName) && attachmentLinks(first).length === 0) continue;
    const cloned = cloneFiltered(child);
    if (cloned) tree.appendChild(fragment, cloned);
  }
  const documents = attachmentLinks(fragment);
  return {
    anchor: 'pedagogical-staff-heading',
    legacy_anchor: undefined,
    kind: 'pedagogical_staff',
    title: normalizedText(heading),
    body_html: filteredInnerHtml(fragment, { omitLinks: new Set(documents.map(({ source_url }) => source_url)) }),
    details: [],
    programs: [],
    documents,
  };
}

function previousPrivacyEdition(main: Node): Attachment | undefined {
  const candidates = elements(main, (element) => {
    if (!pdfHref(element)) return false;
    return /предыдущ|старая редакция|предыдущая версия/iu.test(visibleTitle(element));
  });
  const hrefs = new Set(candidates.map((candidate) => pdfHref(candidate)!));
  if (hrefs.size !== 1 || candidates.length === 0) return undefined;
  const title = visibleTitle(candidates[0]);
  if (!title) return undefined;
  return { title, source_url: [...hrefs][0] };
}

function firstMain(root: Node): Element | undefined {
  return elements(root, (element) => element.tagName === 'main')[0];
}

function contentRoot(root: Node): ParentNode {
  return firstMain(root)
    ?? elements(root, (element) => element.tagName === 'body')[0]
    ?? (root as ParentNode);
}

function pageMetadata(document: Node, heading: Element | undefined): PageMetadata {
  const head = elements(document, (element) => element.tagName === 'head')[0];
  const title = head && elements(head, (element) => element.tagName === 'title')[0];
  const description = head && elements(head, (element) =>
    element.tagName === 'meta' && attr(element, 'name')?.toLowerCase() === 'description',
  )[0];
  return {
    title: heading ? normalizedText(heading) : '',
    seo_title: title ? normalizedText(title) : '',
    seo_description: description ? attr(description, 'content')?.trim() ?? '' : '',
  };
}

export function buildOrganizationContentSeed(input: {
  organizationHtml: string;
  privacyHtml: string;
}): OrganizationContentSeed {
  const organizationDocument = parse(input.organizationHtml);
  const organizationMain = contentRoot(organizationDocument);
  const organizationHeading = elements(organizationMain, (element) => element.tagName === 'h1')[0];
  const introElement = elements(organizationMain, (element) =>
    (attr(element, 'class') ?? '').split(/\s+/u).includes('page-intro'),
  )[0];
  const details = elements(organizationMain, (element) => element.tagName === 'details' && /^section-\d+$/u.test(attr(element, 'id') ?? ''));
  const canonicalAnchors = new Set<string>();
  const legacyAnchors = new Set<string>();
  const staff = splitStaffSection(organizationMain, details);
  const sections: OrganizationContentSeedSection[] = [];

  for (const detail of details) {
    const anchor = attr(detail, 'id')!;
    if (canonicalAnchors.has(anchor)) throw new Error(`Повторный якорь раздела ${anchor}`);
    canonicalAnchors.add(anchor);
    const legacy_anchor = nearestNumericAnchor(detail, organizationMain);
    if (legacy_anchor && legacyAnchors.has(legacy_anchor)) throw new Error(`Повторный числовой якорь раздела ${legacy_anchor}`);
    if (legacy_anchor) legacyAnchors.add(legacy_anchor);

    const summary = children(detail).find((child): child is Element => isElement(child) && child.tagName === 'summary');
    if (!summary || !normalizedText(summary)) throw new Error(`У раздела ${anchor} отсутствует однозначный заголовок`);

    const embeddedStaff = staff.heading && staff.embeddedDetails === detail
      ? createStaffSection(staff.heading, staff.host)
      : undefined;

    const index = Number(anchor.slice('section-'.length));
    const kind = index === 1 ? 'basic' : index === 6 ? 'education' : 'content';
    const tables = elements(detail, (element) => element.tagName === 'table');
    const rows = kind === 'basic' || kind === 'education'
      ? tables[0] ? tableRows(tables[0]) : []
      : [];
    const dataRows = rows.filter((row) => row.length >= 2 && !row.some((cell) => cell.header));
    const basicRows = kind === 'basic'
      ? dataRows.map(([label, ...values]) => ({
        label: label.text,
        value: values.map(({ cell, text }) =>
          elements(cell, (element) => element.tagName === 'a' && !!attr(element, 'href')).length
            ? filteredInnerHtml(cell) : text,
        ).join(' '),
        ...(label.text.toLowerCase() === 'контактный телефон' ? { phone_source: 'center_and_manager' as const } : {}),
      }))
      : [];
    const programs = kind === 'education'
      ? rows
        .filter((row) => row.length >= 3 && !row.some((cell) => cell.header) && !isProgramHeader(row))
        .map((row) => ({ name: row[0].text, duration: row[1].text, format: row[2].text }))
      : [];
    const staffDocumentHrefs = new Set(embeddedStaff?.documents.map(({ source_url }) => source_url));
    const documents = attachmentLinks(detail).filter(({ source_url }) => !staffDocumentHrefs.has(source_url));
    const documentHrefs = new Set(documents.map(({ source_url }) => source_url));
    const summaryIndex = children(detail).indexOf(summary);
    const bodyChildren = children(detail).slice(summaryIndex + 1);
    const bodyFragment = tree.createDocumentFragment();
    let pastStaff = false;
    for (const child of bodyChildren) {
      if (staff.embeddedDetails === detail && staff.heading && child === staff.heading) { pastStaff = true; continue; }
      if (pastStaff) continue;
      const cloned = cloneFiltered(child, {
        omitTables: kind === 'basic' || kind === 'education',
        omitLinks: documentHrefs,
        ...(staff.embeddedDetails === detail && staff.heading ? { cutAfter: staff.heading } : {}),
      });
      if (cloned) tree.appendChild(bodyFragment, cloned);
    }
    sections.push({
      anchor,
      legacy_anchor,
      kind,
      title: normalizedText(summary),
      body_html: serialize(bodyFragment),
      details: basicRows,
      programs,
      documents,
    });
    if (embeddedStaff) sections.push(embeddedStaff);
  }

  if (staff.heading && !staff.embeddedDetails) sections.push(createStaffSection(staff.heading, staff.host));

  const privacyDocument = parse(input.privacyHtml);
  const privacyMain = contentRoot(privacyDocument);
  const legal = elements(privacyMain, (element) =>
    element.tagName === 'article' && (attr(element, 'class') ?? '').split(/\s+/u).includes('legal'),
  )[0] ?? privacyMain;
  const privacyHeading = elements(legal, (element) => element.tagName === 'h1')[0];
  const previousEdition = previousPrivacyEdition(legal);
  const previousHrefSet = previousEdition ? new Set([previousEdition.source_url]) : new Set<string>();
  const privacy = {
    ...pageMetadata(privacyDocument, privacyHeading),
    body_html: filteredInnerHtml(legal, { omitLinks: previousHrefSet, omitElements: new Set(privacyHeading ? [privacyHeading] : []) }),
    ...(previousEdition ? { previousEdition } : {}),
  };

  return {
    ...pageMetadata(organizationDocument, organizationHeading),
    intro: introElement ? innerHtml(introElement) : '',
    sections,
    privacy,
  };
}
