import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Button, Flex, TextInput, Typography } from '@strapi/design-system';
import { useFetchClient } from '@strapi/strapi/admin';
import { nextOrganizationSectionAnchor } from './organization-section-key';

type Detail = { id?: number; label: string; valueText: string; phoneSource: string };
type Program = { name: string; duration: string; format: string };
type Section = {
  id?: number; anchor: string; legacyAnchor: string; title: string; visible: boolean; kind: string;
  bodyText: string; details: Detail[]; programs: Program[]; documentIds: number[];
  documents?: { id: number; name: string; purpose: string }[];
};
type Page = {
  slug: string; label: string; title: string; bodyText: string; seo: { title: string; description: string };
  publishedTitle: string; publishedBodyText: string; publishedSeo: { title: string; description: string };
  sections: Section[]; reservedAnchors: string[]; privacyPreviousEditionId: number | null; showPrivacyPreviousEdition: boolean; revision: string;
};
type DocumentChoice = { id: number; name: string; purpose: string; activeVersionId: number };
type ApiError = { response?: { status?: number; data?: { error?: { message?: string } } } };

const organizationSlug = 'svedeniya-ob-obrazovatelnoy-organizatsii';
const kindOptions = [
  ['content', 'Текстовый раздел'], ['basic', 'Основные сведения'], ['education', 'Образование'], ['pedagogical_staff', 'Педагогический состав'],
];

function errorText(cause: unknown) {
  const apiError = cause as ApiError;
  return apiError.response?.data?.error?.message ?? 'Не удалось сохранить страницу. Проверьте соединение и повторите попытку.';
}

function clonePage(page: Page): Page {
  return structuredClone(page);
}

function newSection(sections: Section[], reservedAnchors: string[]): Section {
  return { anchor: nextOrganizationSectionAnchor(sections.map((section) => section.anchor), reservedAnchors), legacyAnchor: '', title: 'Новый раздел', visible: true, kind: 'content', bodyText: '', details: [], programs: [], documentIds: [] };
}

function knownLinkedSection(section: Section) {
  return section.kind === 'pedagogical_staff' ||
    ['section-2', 'section-3', '2', '3'].includes(section.anchor) || ['2', '3'].includes(section.legacyAnchor);
}

function moveRow<T>(items: T[], index: number, offset: number) {
  const next = [...items];
  const target = index + offset;
  if (target < 0 || target >= next.length) return next;
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

export default function SiteOrganizationPages() {
  const client = useFetchClient();
  const [pages, setPages] = useState<Page[]>([]);
  const [documents, setDocuments] = useState<DocumentChoice[]>([]);
  const [selectedSlug, setSelectedSlug] = useState('');
  const [draft, setDraft] = useState<Page>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (keepSelection = true) => {
    setError('');
    try {
      const { pages: loaded, documents: available } = (await client.get('/admin/organization-pages')).data as { pages: Page[]; documents: DocumentChoice[] };
      setPages(loaded);
      setDocuments(available);
      const slug = keepSelection && selectedSlug && loaded.some((page) => page.slug === selectedSlug) ? selectedSlug : loaded[0]?.slug ?? '';
      const selected = loaded.find((page) => page.slug === slug);
      setSelectedSlug(slug);
      setDraft(selected ? clonePage(selected) : undefined);
    } catch (cause: unknown) { setError(errorText(cause)); }
  }, [client, selectedSlug]);

  useEffect(() => { void load(false); }, []);

  const editableDocuments = useMemo(() => documents.filter((document) => document.purpose !== 'payment_offer_signed'), [documents]);
  const isOrganization = draft?.slug === organizationSlug;
  const update = (changes: Partial<Page>) => setDraft((current) => current ? { ...current, ...changes } : current);
  const updateSection = (index: number, changes: Partial<Section>) => update({ sections: draft!.sections.map((section, at) => at === index ? { ...section, ...changes } : section) });

  const save = async () => {
    if (!draft || busy) return;
    const body = isOrganization
      ? {
          title: draft.title, bodyText: draft.bodyText, seo: draft.seo,
          sections: draft.sections.map(({ id, anchor, legacyAnchor, title, visible, kind, bodyText, details, programs, documentIds }) => ({ id, anchor, legacyAnchor, title, visible, kind, bodyText, details, programs, documentIds })),
        }
      : { title: draft.title, bodyText: draft.bodyText, seo: draft.seo, privacyPreviousEditionId: draft.privacyPreviousEditionId, showPrivacyPreviousEdition: draft.showPrivacyPreviousEdition };
    setBusy(true); setError('');
    try {
      const response = await client.put(`/admin/organization-pages/${draft.slug}/draft`, body, { headers: { 'If-Match': `"${draft.revision}"` } });
      const updated = { ...draft, ...response.data.page } as Page;
      setDraft(updated);
      setPages((current) => current.map((page) => page.slug === updated.slug ? updated : page));
    } catch (cause: unknown) { setError(errorText(cause)); }
    finally { setBusy(false); }
  };

  const publish = async () => {
    if (!draft || busy) return;
    if (!window.confirm(`Опубликовать черновик «${draft.label}»? После этого потребуется отдельное обновление сайта.`)) return;
    setBusy(true); setError('');
    try {
      const response = await client.post(`/admin/organization-pages/${draft.slug}/publish`, {}, { headers: { 'If-Match': `"${draft.revision}"` } });
      const updated = { ...draft, ...response.data.page } as Page;
      setDraft(updated);
      setPages((current) => current.map((page) => page.slug === updated.slug ? updated : page));
    } catch (cause: unknown) { setError(errorText(cause)); }
    finally { setBusy(false); }
  };

  if (!draft) return <Box padding={8} background="neutral0"><Flex direction="column" alignItems="stretch" gap={4} maxWidth="900px">
    <Typography variant="alpha" tag="h1">Сведения и политика</Typography>
    {error ? <Typography textColor="danger600" role="alert">{error}</Typography> : <Typography>Загружаем страницы…</Typography>}
    {error && <Button variant="secondary" onClick={() => void load(false)} disabled={busy}>Загрузить актуальные значения</Button>}
  </Flex></Box>;

  return <Box padding={8} background="neutral0"><Flex direction="column" alignItems="stretch" gap={5} maxWidth="1000px">
    <Typography variant="alpha" tag="h1">Сведения и политика</Typography>
    <label htmlFor="organization-page-choice">Страница</label>
    <select id="organization-page-choice" value={selectedSlug} disabled={busy} onChange={(event) => {
      const slug = event.currentTarget.value;
      const page = pages.find((item) => item.slug === slug);
      setSelectedSlug(slug); setDraft(page ? clonePage(page) : undefined); setError('');
    }}>
      {pages.map((page) => <option key={page.slug} value={page.slug}>{page.label}</option>)}
    </select>

    <Box padding={5} background="neutral100" hasRadius><Flex direction="column" alignItems="stretch" gap={3}>
      <Typography variant="beta" tag="h2">Черновик</Typography>
      <TextInput label="Заголовок страницы" value={draft.title} disabled={busy} onChange={(event) => update({ title: event.currentTarget.value })} />
      <TextInput label="SEO-заголовок" value={draft.seo.title} disabled={busy} onChange={(event) => update({ seo: { ...draft.seo, title: event.currentTarget.value } })} />
      <TextInput label="SEO-описание" value={draft.seo.description} disabled={busy} onChange={(event) => update({ seo: { ...draft.seo, description: event.currentTarget.value } })} />
      {!isOrganization && <><Typography>Текст политики. Пишите обычным текстом: абзац с новой строки, заголовок с #, список с «-», ссылка как [название](https://адрес).</Typography>
        <textarea aria-label="Текст политики" value={draft.bodyText} disabled={busy} rows={18} onChange={(event) => update({ bodyText: event.currentTarget.value })} />
        <label><input type="checkbox" checked={draft.showPrivacyPreviousEdition} disabled={busy} onChange={(event) => update({ showPrivacyPreviousEdition: event.currentTarget.checked })} /> Показывать ссылку на предыдущую редакцию</label>
        <label htmlFor="privacy-previous-document">Предыдущая редакция PDF</label>
        <select id="privacy-previous-document" value={draft.privacyPreviousEditionId ?? ''} disabled={busy || !draft.showPrivacyPreviousEdition} onChange={(event) => update({ privacyPreviousEditionId: event.currentTarget.value ? Number(event.currentTarget.value) : null })}>
          <option value="">Не выбрана</option>{editableDocuments.filter((document) => document.purpose === 'general').map((document) => <option key={document.id} value={document.id}>{document.name}</option>)}
        </select>
      </>}
      {isOrganization && <><Typography>Текст раздела: обычный текст, заголовок с #, список с «-», ссылка как [название](https://адрес), изображение как ![описание](/media/image.png), ссылка на изображении как [![описание](/media/image.png)](https://адрес). Ключ существующего раздела остаётся постоянным.</Typography>
        <textarea aria-label="Вводный текст страницы" value={draft.bodyText} disabled={busy} rows={4} onChange={(event) => update({ bodyText: event.currentTarget.value })} />
        <Flex direction="column" alignItems="stretch" gap={4}>
          {draft.sections.map((section, index) => <Box key={section.id ?? section.anchor} padding={4} background="neutral0" hasRadius>
            <Flex direction="column" alignItems="stretch" gap={3}>
              <Flex justifyContent="space-between" alignItems="center" gap={2}>
                <Typography variant="beta" tag="h3">{section.title || `Раздел ${index + 1}`}</Typography>
                <Flex gap={1}>
                  <Button size="S" variant="tertiary" disabled={busy || index === 0} onClick={() => {
                    const sections = [...draft.sections]; [sections[index - 1], sections[index]] = [sections[index], sections[index - 1]]; update({ sections });
                  }}>↑</Button>
                  <Button size="S" variant="tertiary" disabled={busy || index === draft.sections.length - 1} onClick={() => {
                    const sections = [...draft.sections]; [sections[index + 1], sections[index]] = [sections[index], sections[index + 1]]; update({ sections });
                  }}>↓</Button>
                  <Button size="S" variant="tertiary" disabled={busy} onClick={() => {
                    if (knownLinkedSection(section) && !window.confirm(`Раздел связан со старым адресом ${section.legacyAnchor || section.anchor}. После удаления этот адрес откроет страницу без перехода к чужому разделу. Удалить раздел?`)) return;
                    update({ sections: draft.sections.filter((_, at) => at !== index) });
                  }}>Удалить</Button>
                </Flex>
              </Flex>
              <Typography>Постоянный адрес: #{section.anchor}{section.legacyAnchor ? ` · старый адрес #${section.legacyAnchor}` : ''}</Typography>
              <TextInput label="Заголовок раздела" value={section.title} disabled={busy} onChange={(event) => updateSection(index, { title: event.currentTarget.value })} />
              <label><input type="checkbox" checked={section.visible} disabled={busy} onChange={(event) => {
                if (!event.currentTarget.checked && knownLinkedSection(section) && !window.confirm(`Раздел связан со старым адресом ${section.legacyAnchor || section.anchor}. После скрытия этот адрес откроет страницу без перехода к чужому разделу. Скрыть раздел?`)) return;
                updateSection(index, { visible: event.currentTarget.checked });
              }} /> Показывать раздел на сайте</label>
              <label htmlFor={`section-kind-${index}`}>Тип раздела</label>
              <select id={`section-kind-${index}`} value={section.kind} disabled={busy} onChange={(event) => updateSection(index, { kind: event.currentTarget.value })}>
                {kindOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
              <textarea aria-label={`Текст раздела ${section.title}`} value={section.bodyText} disabled={busy} rows={6} onChange={(event) => updateSection(index, { bodyText: event.currentTarget.value })} />
              {section.kind === 'basic' && <Flex direction="column" alignItems="stretch" gap={2}>
                <Typography variant="delta" tag="h4">Основные сведения</Typography>
                {section.details.map((detail, row) => <Flex key={row} direction="column" alignItems="stretch" gap={2} padding={3} background="neutral100">
                  <Flex gap={1}>
                    <Button size="S" variant="tertiary" disabled={busy || row === 0} onClick={() => updateSection(index, { details: moveRow(section.details, row, -1) })}>↑ Строку</Button>
                    <Button size="S" variant="tertiary" disabled={busy || row === section.details.length - 1} onClick={() => updateSection(index, { details: moveRow(section.details, row, 1) })}>↓ Строку</Button>
                  </Flex>
                  <TextInput label="Подпись" value={detail.label} disabled={busy} onChange={(event) => updateSection(index, { details: section.details.map((item, at) => at === row ? { ...item, label: event.currentTarget.value } : item) })} />
                  <TextInput label="Значение" value={detail.valueText} disabled={busy} onChange={(event) => updateSection(index, { details: section.details.map((item, at) => at === row ? { ...item, valueText: event.currentTarget.value } : item) })} />
                  <label htmlFor={`phone-source-${index}-${row}`}>Общий телефон</label>
                  <select id={`phone-source-${index}-${row}`} value={detail.phoneSource} disabled={busy} onChange={(event) => updateSection(index, { details: section.details.map((item, at) => at === row ? { ...item, phoneSource: event.currentTarget.value } : item) })}>
                    <option value="">Обычное значение</option><option value="center">Телефон центра</option><option value="center_and_manager">Телефон центра и менеджера</option>
                  </select>
                  <Button size="S" variant="tertiary" onClick={() => updateSection(index, { details: section.details.filter((_, at) => at !== row) })}>Удалить строку</Button>
                </Flex>)}
                <Button variant="secondary" onClick={() => updateSection(index, { details: [...section.details, { label: '', valueText: '', phoneSource: '' }] })}>Добавить строку сведений</Button>
              </Flex>}
              {section.kind === 'education' && <Flex direction="column" alignItems="stretch" gap={2}>
                <Typography variant="delta" tag="h4">Программы обучения</Typography>
                {section.programs.map((program, row) => <Flex key={row} direction="column" alignItems="stretch" gap={2} padding={3} background="neutral100">
                  <Flex gap={1}>
                    <Button size="S" variant="tertiary" disabled={busy || row === 0} onClick={() => updateSection(index, { programs: moveRow(section.programs, row, -1) })}>↑ Программу</Button>
                    <Button size="S" variant="tertiary" disabled={busy || row === section.programs.length - 1} onClick={() => updateSection(index, { programs: moveRow(section.programs, row, 1) })}>↓ Программу</Button>
                  </Flex>
                  <TextInput label="Название программы" value={program.name} disabled={busy} onChange={(event) => updateSection(index, { programs: section.programs.map((item, at) => at === row ? { ...item, name: event.currentTarget.value } : item) })} />
                  <TextInput label="Срок или объём обучения" value={program.duration} disabled={busy} onChange={(event) => updateSection(index, { programs: section.programs.map((item, at) => at === row ? { ...item, duration: event.currentTarget.value } : item) })} />
                  <TextInput label="Форма обучения" value={program.format} disabled={busy} onChange={(event) => updateSection(index, { programs: section.programs.map((item, at) => at === row ? { ...item, format: event.currentTarget.value } : item) })} />
                  <Button size="S" variant="tertiary" onClick={() => updateSection(index, { programs: section.programs.filter((_, at) => at !== row) })}>Удалить строку</Button>
                </Flex>)}
                <Button variant="secondary" onClick={() => updateSection(index, { programs: [...section.programs, { name: '', duration: '', format: '' }] })}>Добавить программу</Button>
              </Flex>}
              <Typography variant="delta" tag="h4">Действующие PDF-раздела</Typography>
              {section.documentIds.map((id, documentIndex) => {
                const document = editableDocuments.find((item) => item.id === id) ?? section.documents?.find((item) => item.id === id);
                const unavailable = !editableDocuments.some((item) => item.id === id);
                return <Flex key={`${id}-${documentIndex}`} justifyContent="space-between" alignItems="center" gap={2}>
                  <Typography>{document?.name ?? `Документ ${id}`}{unavailable ? ' (недоступен для новых привязок)' : ''}</Typography>
                  <Flex gap={1}>
                    <Button size="S" variant="tertiary" disabled={busy || documentIndex === 0} onClick={() => updateSection(index, { documentIds: moveRow(section.documentIds, documentIndex, -1) })}>↑</Button>
                    <Button size="S" variant="tertiary" disabled={busy || documentIndex === section.documentIds.length - 1} onClick={() => updateSection(index, { documentIds: moveRow(section.documentIds, documentIndex, 1) })}>↓</Button>
                    <Button size="S" variant="tertiary" disabled={busy} onClick={() => updateSection(index, { documentIds: section.documentIds.filter((_, at) => at !== documentIndex) })}>Убрать</Button>
                  </Flex>
                </Flex>;
              })}
              <label htmlFor={`section-documents-${index}`}>Добавить документ</label>
              <select id={`section-documents-${index}`} value="" disabled={busy} onChange={(event) => {
                const id = Number(event.currentTarget.value);
                if (id && !section.documentIds.includes(id)) updateSection(index, { documentIds: [...section.documentIds, id] });
              }}>
                <option value="">Выберите действующий PDF</option>
                {editableDocuments.filter((document) => !section.documentIds.includes(document.id)).map((document) => <option key={document.id} value={document.id}>{document.name}</option>)}
              </select>
              <Typography>Подписанная оферта исключена из списка. Чтобы изменить ссылку, выберите действующий документ с опубликованным PDF.</Typography>
            </Flex>
          </Box>)}
        </Flex>
        <Button variant="secondary" disabled={busy} onClick={() => update({ sections: [...draft.sections, newSection(draft.sections, draft.reservedAnchors)] })}>Добавить раздел</Button>
      </>}
    </Flex></Box>

    <Box padding={5} background="neutral100" hasRadius><Flex direction="column" alignItems="stretch" gap={3}>
      <Typography variant="beta" tag="h2">Опубликовано</Typography>
      <Typography>{draft.publishedTitle}</Typography>
      <Typography>Опубликованный текст: {draft.publishedBodyText.slice(0, 500)}{draft.publishedBodyText.length > 500 ? '…' : ''}</Typography>
      <Typography>Открытие редактора не меняет опубликованную запись.</Typography>
    </Flex></Box>
    {error && <Flex direction="column" alignItems="stretch" gap={2}>
      <Typography textColor="danger600" role="alert">{error}</Typography>
      {error.includes('изменилась') && <Button variant="secondary" onClick={() => void load()} disabled={busy}>Загрузить актуальные значения</Button>}
    </Flex>}
    <Flex gap={3}>
      <Button onClick={() => void save()} disabled={busy}>Сохранить черновик</Button>
      <Button variant="secondary" onClick={() => void publish()} disabled={busy}>Опубликовать запись CMS</Button>
      <Button variant="tertiary" onClick={() => setDraft(clonePage(pages.find((page) => page.slug === selectedSlug)!))} disabled={busy}>Отменить несохранённые правки</Button>
    </Flex>
    <Typography>Публикация записи CMS не обновляет сайт. Обновление сайта выполняется отдельно.</Typography>
  </Flex></Box>;
}
