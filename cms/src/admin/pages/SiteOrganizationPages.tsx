import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { Accordion, Box, Button, Checkbox, Field, Flex, SingleSelect, SingleSelectOption, TextInput, Textarea, Typography } from '@strapi/design-system';
import { useFetchClient } from '@strapi/strapi/admin';
import { Link, useBlocker, useNavigate } from 'react-router-dom';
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

function documentLabel(document: Pick<DocumentChoice, 'id' | 'name'>, all: DocumentChoice[]) {
  const sameName = all.filter((candidate) => candidate.name === document.name);
  if (sameName.length < 2) return document.name;
  return `${document.name} · документ №${document.id}`;
}

function programLabel(program: Program) {
  return `${program.name || 'Новая программа'} · ${program.duration || 'срок не указан'} · ${program.format || 'форма не указана'}`;
}

type LabeledTextInputProps = Omit<ComponentProps<typeof TextInput>, 'id'> & { id: string; label: string };

function LabeledTextInput({ id, label, ...props }: LabeledTextInputProps) {
  return <Field.Root id={id} name={id}>
    <Field.Label>{label}</Field.Label>
    <TextInput id={id} {...props} />
  </Field.Root>;
}

export default function SiteOrganizationPages() {
  const client = useFetchClient();
  const navigate = useNavigate();
  const [pages, setPages] = useState<Page[]>([]);
  const [documents, setDocuments] = useState<DocumentChoice[]>([]);
  const [selectedSlug, setSelectedSlug] = useState('');
  const [draft, setDraft] = useState<Page>();
  const [activeSectionAnchor, setActiveSectionAnchor] = useState<string | null>(null);
  const [openProgramIndex, setOpenProgramIndex] = useState<number | null>(null);
  const [documentFilter, setDocumentFilter] = useState('');
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const requestInProgress = useRef(false);
  const sectionViewRef = useRef<HTMLDivElement>(null);

  const savedPage = pages.find((page) => page.slug === selectedSlug);
  const isDirty = Boolean(draft && savedPage && JSON.stringify(draft) !== JSON.stringify(savedPage));
  const isOrganization = draft?.slug === organizationSlug;
  const activeSection = draft?.sections.find((section) => section.anchor === activeSectionAnchor);
  const activeSectionIndex = activeSection ? draft?.sections.findIndex((section) => section.anchor === activeSection.anchor) ?? -1 : -1;
  const blocker = useBlocker(Boolean(isDirty));

  const load = useCallback(async (keepSelection = true) => {
    if (requestInProgress.current) return;
    requestInProgress.current = true;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const { pages: loaded, documents: available } = (await client.get('/admin/organization-pages')).data as { pages: Page[]; documents: DocumentChoice[] };
      setPages(loaded);
      setDocuments(available);
      const slug = keepSelection && selectedSlug && loaded.some((page) => page.slug === selectedSlug) ? selectedSlug : loaded[0]?.slug ?? '';
      const selected = loaded.find((page) => page.slug === slug);
      setSelectedSlug(slug);
      setDraft(selected ? clonePage(selected) : undefined);
      setActiveSectionAnchor(null);
      setOpenProgramIndex(null);
      setDocumentFilter('');
    } catch (cause: unknown) { setError(errorText(cause)); }
    finally {
      requestInProgress.current = false;
      setBusy(false);
    }
  }, [client, selectedSlug]);

  useEffect(() => { void load(false); }, []);

  useEffect(() => {
    if (!isDirty) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [isDirty]);

  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (window.confirm('Есть несохранённые изменения. Покинуть страницу и потерять их?')) blocker.proceed();
    else blocker.reset();
  }, [blocker]);

  const editableDocuments = useMemo(() => documents.filter((document) => document.purpose !== 'payment_offer_signed'), [documents]);
  const filteredDocuments = useMemo(() => {
    const query = documentFilter.trim().toLocaleLowerCase('ru');
    return editableDocuments.filter((document) => !query || `${document.name} ${document.purpose} ${document.id}`.toLocaleLowerCase('ru').includes(query));
  }, [editableDocuments, documentFilter]);
  const update = (changes: Partial<Page>) => {
    setFeedback('');
    setDraft((current) => current ? { ...current, ...changes } : current);
  };
  const updateSection = (anchor: string, changes: Partial<Section>) => {
    setFeedback('');
    setDraft((current) => current ? {
      ...current,
      sections: current.sections.map((section) => section.anchor === anchor ? { ...section, ...changes } : section),
    } : current);
  };

  const save = async () => {
    if (!draft || requestInProgress.current || !isDirty) return;
    const body = isOrganization
      ? {
          title: draft.title, bodyText: draft.bodyText, seo: draft.seo,
          sections: draft.sections.map(({ id, anchor, legacyAnchor, title, visible, kind, bodyText, details, programs, documentIds }) => ({ id, anchor, legacyAnchor, title, visible, kind, bodyText, details, programs, documentIds })),
        }
      : { title: draft.title, bodyText: draft.bodyText, seo: draft.seo, privacyPreviousEditionId: draft.privacyPreviousEditionId, showPrivacyPreviousEdition: draft.showPrivacyPreviousEdition };
    requestInProgress.current = true;
    setBusy(true); setError('');
    try {
      const response = await client.put(`/admin/organization-pages/${draft.slug}/draft`, body, { headers: { 'If-Match': `"${draft.revision}"` } });
      const updated = { ...draft, ...response.data.page } as Page;
      setDraft(updated);
      setPages((current) => current.map((page) => page.slug === updated.slug ? updated : page));
      setFeedback('Черновик сохранён.');
    } catch (cause: unknown) { setError(errorText(cause)); }
    finally { requestInProgress.current = false; setBusy(false); }
  };

  const publish = async () => {
    if (!draft || requestInProgress.current || isDirty) return;
    if (!window.confirm(`Опубликовать черновик «${draft.label}»? После этого потребуется отдельное обновление сайта.`)) return;
    requestInProgress.current = true;
    setBusy(true); setError('');
    try {
      const response = await client.post(`/admin/organization-pages/${draft.slug}/publish`, {}, { headers: { 'If-Match': `"${draft.revision}"` } });
      const updated = { ...draft, ...response.data.page } as Page;
      setDraft(updated);
      setPages((current) => current.map((page) => page.slug === updated.slug ? updated : page));
      setFeedback('Опубликовано в CMS. Обновите сайт, чтобы применить изменения.');
    } catch (cause: unknown) { setError(errorText(cause)); }
    finally { requestInProgress.current = false; setBusy(false); }
  };

  const switchPage = (slug: string) => {
    if (slug === selectedSlug || busy || requestInProgress.current) return;
    if (isDirty && !window.confirm('Есть несохранённые изменения. Перейти на другую страницу и потерять их?')) return;
    const page = pages.find((item) => item.slug === slug);
    setSelectedSlug(slug);
    setDraft(page ? clonePage(page) : undefined);
    setActiveSectionAnchor(null);
    setOpenProgramIndex(null);
    setDocumentFilter('');
    setError('');
    setFeedback('');
  };

  const reload = () => {
    if (busy || requestInProgress.current) return;
    if (isDirty && !window.confirm('Перезагрузить данные страницы? Несохранённые изменения будут потеряны.')) return;
    void load();
  };

  const discard = () => {
    if (!savedPage || busy || requestInProgress.current) return;
    if (isDirty && !window.confirm('Отменить все несохранённые изменения страницы?')) return;
    setDraft(clonePage(savedPage));
    setActiveSectionAnchor(null);
    setOpenProgramIndex(null);
    setError('');
    setFeedback('');
  };

  const showSection = (anchor: string | null) => {
    setActiveSectionAnchor(anchor);
    setOpenProgramIndex(null);
    setDocumentFilter('');
    sectionViewRef.current?.scrollIntoView({ block: 'start' });
  };

  const addSection = () => {
    if (!draft) return;
    const section = newSection(draft.sections, draft.reservedAnchors);
    update({ sections: [...draft.sections, section] });
    showSection(section.anchor);
  };

  if (!draft) return <Box padding={8} background="neutral0"><Flex direction="column" alignItems="stretch" gap={4} maxWidth="900px">
    <Typography variant="alpha" tag="h1">Сведения и политика</Typography>
    {error ? <Typography textColor="danger600" role="alert">{error}</Typography> : <Typography>Загружаем страницы…</Typography>}
    {error && <Button variant="secondary" onClick={reload} disabled={busy}>Загрузить актуальные значения</Button>}
  </Flex></Box>;

  const pageFields = <>
      <LabeledTextInput id="page-title" label="Заголовок страницы" value={draft.title} disabled={busy} onChange={(event) => update({ title: event.currentTarget.value })} />
      <LabeledTextInput id="page-seo-title" label="SEO-заголовок" value={draft.seo.title} disabled={busy} onChange={(event) => update({ seo: { ...draft.seo, title: event.currentTarget.value } })} />
      <LabeledTextInput id="page-seo-description" label="SEO-описание" value={draft.seo.description} disabled={busy} onChange={(event) => update({ seo: { ...draft.seo, description: event.currentTarget.value } })} />
  </>;

  return <Box padding={8} background="neutral0"><Flex direction="column" alignItems="stretch" gap={5} maxWidth="1000px">
    <Typography variant="alpha" tag="h1">Сведения и политика</Typography>

    <Box padding={3} background="neutral0" hasRadius style={{ position: 'sticky', top: 0, zIndex: 2 }}>
      <Flex direction="column" alignItems="stretch" gap={2}>
        <Flex gap={2} wrap="wrap" alignItems="center">
          <Button onClick={() => void save()} disabled={busy || !isDirty}>Сохранить черновик</Button>
          <Button variant="secondary" onClick={() => void publish()} disabled={busy || isDirty}>Опубликовать запись CMS</Button>
          <Button variant="tertiary" onClick={discard} disabled={busy || !isDirty}>Отменить несохранённые правки</Button>
          <Typography role="status">{isDirty ? 'Есть несохранённые изменения' : 'Нет несохранённых правок'}</Typography>
        </Flex>
        {isDirty && <Typography>Сначала сохраните черновик. Публикация CMS доступна после сохранения.</Typography>}
        {feedback && <Flex gap={2} wrap="wrap" alignItems="center"><Typography role="status">{feedback}</Typography>{feedback.startsWith('Опубликовано в CMS.') && <Button size="S" variant="secondary" onClick={() => navigate('/site-refresh')}>Обновить сайт</Button>}</Flex>}
      </Flex>
    </Box>

    <Field.Root id="organization-page-choice" name="organization-page-choice">
      <Field.Label>Страница</Field.Label>
      <SingleSelect id="organization-page-choice" value={selectedSlug} disabled={busy} onChange={(value) => switchPage(String(value))}>
        {pages.map((page) => <SingleSelectOption key={page.slug} value={page.slug}>{page.label}</SingleSelectOption>)}
      </SingleSelect>
    </Field.Root>

    <Box padding={5} background="neutral100" hasRadius><Flex direction="column" alignItems="stretch" gap={3}>
      <Typography variant="beta" tag="h2">Редактирование страницы</Typography>
      {!isOrganization && <>
        {pageFields}
        <Typography>Текст политики. Пишите обычным текстом: абзац с новой строки, заголовок с #, список с «-», ссылка как [название](https://адрес).</Typography>
        <Field.Root id="privacy-body" name="privacy-body">
          <Field.Label>Текст политики</Field.Label>
          <Textarea id="privacy-body" value={draft.bodyText} disabled={busy} rows={18} onChange={(event) => update({ bodyText: event.currentTarget.value })} />
        </Field.Root>
        <Field.Root id="privacy-show-previous" name="privacy-show-previous">
          <Flex gap={2} alignItems="center">
            <Checkbox id="privacy-show-previous" checked={draft.showPrivacyPreviousEdition} disabled={busy} onCheckedChange={(checked) => update({ showPrivacyPreviousEdition: checked === true })} />
            <Field.Label>Показывать ссылку на предыдущую редакцию</Field.Label>
          </Flex>
        </Field.Root>
        <Field.Root id="privacy-previous-document" name="privacy-previous-document">
          <Field.Label>Предыдущая редакция PDF</Field.Label>
          <SingleSelect id="privacy-previous-document" value={draft.privacyPreviousEditionId ?? ''} disabled={busy || !draft.showPrivacyPreviousEdition} onChange={(value) => update({ privacyPreviousEditionId: value ? Number(value) : null })}>
            <SingleSelectOption value="">Не выбрана</SingleSelectOption>
            {editableDocuments.filter((document) => document.purpose === 'general').map((document) => <SingleSelectOption key={document.id} value={document.id}>{documentLabel(document, editableDocuments)}</SingleSelectOption>)}
          </SingleSelect>
        </Field.Root>
      </>}
      {isOrganization && <>
        {!activeSection && <Accordion.Root collapsible>
          <Accordion.Item value="page-settings">
            <Accordion.Header>
              <Accordion.Trigger>Настройки страницы</Accordion.Trigger>
            </Accordion.Header>
            <Accordion.Content>
              <Flex direction="column" alignItems="stretch" gap={3} padding={4}>
                {pageFields}
                <Typography>Вводный текст: обычный текст, заголовок с #, список с «-», ссылка как [название](https://адрес). Существующие ссылки на изображения и ключи разделов сохраняются.</Typography>
                <Field.Root id="organization-intro" name="organization-intro">
                  <Field.Label>Вводный текст страницы</Field.Label>
                  <Textarea id="organization-intro" value={draft.bodyText} disabled={busy} rows={4} onChange={(event) => update({ bodyText: event.currentTarget.value })} />
                </Field.Root>
              </Flex>
            </Accordion.Content>
          </Accordion.Item>
        </Accordion.Root>}

        <Flex ref={sectionViewRef} direction="column" alignItems="stretch" gap={3} style={{ scrollMarginTop: '8rem' }}>
        {!activeSection ? <>
          <Typography variant="beta" tag="h3">Разделы страницы</Typography>
          <Button variant="secondary" disabled={busy} onClick={addSection}>Добавить раздел</Button>
          <Flex direction="column" alignItems="stretch" gap={2}>
            {draft.sections.map((section, index) => <Box key={section.id ?? section.anchor} padding={3} background="neutral0" hasRadius>
              <Flex justifyContent="space-between" alignItems="center" gap={3} wrap="wrap">
                <Flex direction="column" alignItems="stretch" gap={1}>
                  <Typography variant="delta" tag="h4">{section.title || `Раздел ${index + 1}`}</Typography>
                  <Typography>{section.visible ? 'Показывается на сайте' : 'Скрыт на сайте'} · #{section.anchor}{section.legacyAnchor ? ` · старый адрес #${section.legacyAnchor}` : ''}</Typography>
                </Flex>
                <Flex gap={1} alignItems="center" wrap="wrap">
                  <Button size="S" variant="tertiary" disabled={busy || index === 0} onClick={() => update({ sections: moveRow(draft.sections, index, -1) })}>↑ Переместить выше</Button>
                  <Button size="S" variant="tertiary" disabled={busy || index === draft.sections.length - 1} onClick={() => update({ sections: moveRow(draft.sections, index, 1) })}>↓ Переместить ниже</Button>
                  <Field.Root id={`section-visible-${index}`} name={`section-visible-${index}`}>
                    <Flex gap={2} alignItems="center">
                      <Checkbox id={`section-visible-${index}`} checked={section.visible} disabled={busy} onCheckedChange={(checked) => {
                        if (checked !== true && knownLinkedSection(section) && !window.confirm(`Раздел связан со старым адресом ${section.legacyAnchor || section.anchor}. После скрытия этот адрес откроет страницу без перехода к чужому разделу. Скрыть раздел?`)) return;
                        updateSection(section.anchor, { visible: checked === true });
                      }} />
                      <Field.Label>Показывать</Field.Label>
                    </Flex>
                  </Field.Root>
                  <Button size="S" variant="secondary" disabled={busy} onClick={() => showSection(section.anchor)}>Редактировать</Button>
                  <Button size="S" variant="tertiary" disabled={busy} onClick={() => {
                    if (knownLinkedSection(section) && !window.confirm(`Раздел связан со старым адресом ${section.legacyAnchor || section.anchor}. После удаления этот адрес откроет страницу без перехода к чужому разделу. Удалить раздел?`)) return;
                    update({ sections: draft.sections.filter((item) => item.anchor !== section.anchor) });
                  }}>Удалить</Button>
                </Flex>
              </Flex>
            </Box>)}
          </Flex>
        </> : <>
          <Flex justifyContent="space-between" alignItems="center" gap={2} wrap="wrap">
            <Typography variant="beta" tag="h3">{activeSection.title || 'Новый раздел'}</Typography>
            <Button variant="tertiary" disabled={busy} onClick={() => showSection(null)}>К разделам</Button>
          </Flex>
          <Typography>Постоянный адрес: #{activeSection.anchor}{activeSection.legacyAnchor ? ` · старый адрес #${activeSection.legacyAnchor}` : ''}</Typography>
          <LabeledTextInput id={`section-title-${activeSection.anchor}`} label="Заголовок раздела" value={activeSection.title} disabled={busy} onChange={(event) => updateSection(activeSection.anchor, { title: event.currentTarget.value })} />
          <Field.Root id={`section-visible-editor-${activeSection.anchor}`} name={`section-visible-editor-${activeSection.anchor}`}>
            <Flex gap={2} alignItems="center">
              <Checkbox id={`section-visible-editor-${activeSection.anchor}`} checked={activeSection.visible} disabled={busy} onCheckedChange={(checked) => {
                if (checked !== true && knownLinkedSection(activeSection) && !window.confirm(`Раздел связан со старым адресом ${activeSection.legacyAnchor || activeSection.anchor}. После скрытия этот адрес откроет страницу без перехода к чужому разделу. Скрыть раздел?`)) return;
                updateSection(activeSection.anchor, { visible: checked === true });
              }} />
              <Field.Label>Показывать раздел на сайте</Field.Label>
            </Flex>
          </Field.Root>
          <Field.Root id={`section-kind-${activeSection.anchor}`} name={`section-kind-${activeSection.anchor}`}>
            <Field.Label>Тип раздела</Field.Label>
            <SingleSelect id={`section-kind-${activeSection.anchor}`} value={activeSection.kind} disabled={busy} onChange={(value) => updateSection(activeSection.anchor, { kind: String(value) })}>
              {kindOptions.map(([value, label]) => <SingleSelectOption key={value} value={value}>{label}</SingleSelectOption>)}
            </SingleSelect>
          </Field.Root>
          <Typography>Текст раздела: обычный текст, заголовок с #, список с «-», ссылка как [название](https://адрес).</Typography>
          <Field.Root id={`section-body-${activeSection.anchor}`} name={`section-body-${activeSection.anchor}`}>
            <Field.Label>Текст раздела</Field.Label>
            <Textarea id={`section-body-${activeSection.anchor}`} value={activeSection.bodyText} disabled={busy} rows={6} onChange={(event) => updateSection(activeSection.anchor, { bodyText: event.currentTarget.value })} />
          </Field.Root>
          {activeSection.kind === 'basic' && <Flex direction="column" alignItems="stretch" gap={2}>
            <Typography variant="delta" tag="h4">Основные сведения</Typography>
            {activeSection.details.map((detail, row) => <Box key={row} padding={3} background="neutral100"><Flex direction="column" alignItems="stretch" gap={2}>
              <Flex gap={1}>
                <Button size="S" variant="tertiary" disabled={busy || row === 0} onClick={() => updateSection(activeSection.anchor, { details: moveRow(activeSection.details, row, -1) })}>↑ Строку</Button>
                <Button size="S" variant="tertiary" disabled={busy || row === activeSection.details.length - 1} onClick={() => updateSection(activeSection.anchor, { details: moveRow(activeSection.details, row, 1) })}>↓ Строку</Button>
              </Flex>
              <LabeledTextInput id={`detail-label-${activeSection.anchor}-${row}`} label="Подпись" value={detail.label} disabled={busy} onChange={(event) => updateSection(activeSection.anchor, { details: activeSection.details.map((item, at) => at === row ? { ...item, label: event.currentTarget.value } : item) })} />
              <LabeledTextInput id={`detail-value-${activeSection.anchor}-${row}`} label="Значение" value={detail.valueText} disabled={busy} onChange={(event) => updateSection(activeSection.anchor, { details: activeSection.details.map((item, at) => at === row ? { ...item, valueText: event.currentTarget.value } : item) })} />
              <Field.Root id={`phone-source-${activeSection.anchor}-${row}`} name={`phone-source-${activeSection.anchor}-${row}`}>
                <Field.Label>Общий телефон</Field.Label>
                <SingleSelect id={`phone-source-${activeSection.anchor}-${row}`} value={detail.phoneSource} disabled={busy} onChange={(value) => updateSection(activeSection.anchor, { details: activeSection.details.map((item, at) => at === row ? { ...item, phoneSource: String(value) } : item) })}>
                  <SingleSelectOption value="">Обычное значение</SingleSelectOption><SingleSelectOption value="center">Телефон центра</SingleSelectOption><SingleSelectOption value="center_and_manager">Телефон центра и менеджера</SingleSelectOption>
                </SingleSelect>
              </Field.Root>
              <Button size="S" variant="tertiary" disabled={busy} onClick={() => updateSection(activeSection.anchor, { details: activeSection.details.filter((_, at) => at !== row) })}>Удалить строку</Button>
            </Flex></Box>)}
            <Button variant="secondary" disabled={busy} onClick={() => updateSection(activeSection.anchor, { details: [...activeSection.details, { label: '', valueText: '', phoneSource: '' }] })}>Добавить строку сведений</Button>
          </Flex>}
          {activeSection.kind === 'education' && <Flex direction="column" alignItems="stretch" gap={2}>
            <Typography variant="delta" tag="h4">Программы обучения</Typography>
            {activeSection.programs.map((program, row) => <Box key={row} padding={3} background="neutral100"><Flex direction="column" alignItems="stretch" gap={2}>
              <Flex justifyContent="space-between" alignItems="center" gap={2} wrap="wrap">
                <Typography>{programLabel(program)}</Typography>
                <Flex gap={1}>
                  <Button size="S" variant="tertiary" disabled={busy || row === 0} onClick={() => { updateSection(activeSection.anchor, { programs: moveRow(activeSection.programs, row, -1) }); setOpenProgramIndex(row - 1); }}>↑ Программу</Button>
                  <Button size="S" variant="tertiary" disabled={busy || row === activeSection.programs.length - 1} onClick={() => { updateSection(activeSection.anchor, { programs: moveRow(activeSection.programs, row, 1) }); setOpenProgramIndex(row + 1); }}>↓ Программу</Button>
                  <Button size="S" variant="secondary" disabled={busy} onClick={() => setOpenProgramIndex(openProgramIndex === row ? null : row)} aria-expanded={openProgramIndex === row} aria-label={`${openProgramIndex === row ? 'Свернуть' : 'Редактировать'} программу: ${programLabel(program)}`}>{openProgramIndex === row ? 'Свернуть' : 'Редактировать'}</Button>
                </Flex>
              </Flex>
              {openProgramIndex === row && <>
                <LabeledTextInput id={`program-name-${activeSection.anchor}-${row}`} label="Название программы" value={program.name} disabled={busy} onChange={(event) => updateSection(activeSection.anchor, { programs: activeSection.programs.map((item, at) => at === row ? { ...item, name: event.currentTarget.value } : item) })} />
                <LabeledTextInput id={`program-duration-${activeSection.anchor}-${row}`} label="Срок или объём обучения" value={program.duration} disabled={busy} onChange={(event) => updateSection(activeSection.anchor, { programs: activeSection.programs.map((item, at) => at === row ? { ...item, duration: event.currentTarget.value } : item) })} />
                <LabeledTextInput id={`program-format-${activeSection.anchor}-${row}`} label="Форма обучения" value={program.format} disabled={busy} onChange={(event) => updateSection(activeSection.anchor, { programs: activeSection.programs.map((item, at) => at === row ? { ...item, format: event.currentTarget.value } : item) })} />
                <Button size="S" variant="tertiary" disabled={busy} onClick={() => { updateSection(activeSection.anchor, { programs: activeSection.programs.filter((_, at) => at !== row) }); setOpenProgramIndex(null); }}>Удалить строку</Button>
              </>}
            </Flex></Box>)}
            <Button variant="secondary" disabled={busy} onClick={() => {
              const programs = [...activeSection.programs, { name: '', duration: '', format: '' }];
              updateSection(activeSection.anchor, { programs });
              setOpenProgramIndex(programs.length - 1);
            }}>Добавить программу</Button>
          </Flex>}

          <Typography variant="delta" tag="h4">Действующие PDF-раздела</Typography>
          {activeSection.documentIds.map((id, documentIndex) => {
            const document = editableDocuments.find((item) => item.id === id) ?? activeSection.documents?.find((item) => item.id === id);
            const unavailable = !editableDocuments.some((item) => item.id === id);
            return <Flex key={`${id}-${documentIndex}`} justifyContent="space-between" alignItems="center" gap={2}>
              <Typography>{document ? documentLabel(document, editableDocuments) : `Документ ${id}`}{unavailable ? ' (недоступен для новых привязок)' : ''}</Typography>
              <Flex gap={1}>
                <Button size="S" variant="tertiary" disabled={busy || documentIndex === 0} onClick={() => updateSection(activeSection.anchor, { documentIds: moveRow(activeSection.documentIds, documentIndex, -1) })}>↑ Переместить выше</Button>
                <Button size="S" variant="tertiary" disabled={busy || documentIndex === activeSection.documentIds.length - 1} onClick={() => updateSection(activeSection.anchor, { documentIds: moveRow(activeSection.documentIds, documentIndex, 1) })}>↓ Переместить ниже</Button>
                <Button size="S" variant="tertiary" disabled={busy} onClick={() => updateSection(activeSection.anchor, { documentIds: activeSection.documentIds.filter((_, at) => at !== documentIndex) })}>Убрать</Button>
              </Flex>
            </Flex>;
          })}
          <Field.Root id={`section-document-filter-${activeSection.anchor}`} name={`section-document-filter-${activeSection.anchor}`}>
            <Field.Label>Фильтр документов</Field.Label>
            <TextInput id={`section-document-filter-${activeSection.anchor}`} value={documentFilter} disabled={busy} onChange={(event) => setDocumentFilter(event.currentTarget.value)} />
          </Field.Root>
          <Field.Root id={`section-documents-${activeSection.anchor}`} name={`section-documents-${activeSection.anchor}`}>
            <Field.Label>Привязать PDF из документов</Field.Label>
            <SingleSelect id={`section-documents-${activeSection.anchor}`} value="" disabled={busy} placeholder="Выберите действующий PDF" onChange={(value) => {
              const id = Number(value);
              if (id && !activeSection.documentIds.includes(id)) updateSection(activeSection.anchor, { documentIds: [...activeSection.documentIds, id] });
            }}>
              {filteredDocuments.filter((document) => !activeSection.documentIds.includes(document.id)).map((document) => <SingleSelectOption key={document.id} value={document.id}>{documentLabel(document, editableDocuments)}</SingleSelectOption>)}
            </SingleSelect>
          </Field.Root>
          <Link to="/content-manager/collection-types/site-documents" target="_blank" rel="noopener noreferrer">Открыть документы организации</Link>
          <Typography>Подписанная оферта исключена из списка. Чтобы изменить ссылку, выберите действующий документ с опубликованным PDF.</Typography>
          <Flex gap={2} wrap="wrap">
            <Button variant="tertiary" disabled={busy || activeSectionIndex <= 0} onClick={() => update({ sections: moveRow(draft.sections, activeSectionIndex, -1) })}>Переместить раздел выше</Button>
            <Button variant="tertiary" disabled={busy || activeSectionIndex >= draft.sections.length - 1} onClick={() => update({ sections: moveRow(draft.sections, activeSectionIndex, 1) })}>Переместить раздел ниже</Button>
            <Button variant="tertiary" disabled={busy} onClick={() => {
              if (knownLinkedSection(activeSection) && !window.confirm(`Раздел связан со старым адресом ${activeSection.legacyAnchor || activeSection.anchor}. После удаления этот адрес откроет страницу без перехода к чужому разделу. Удалить раздел?`)) return;
              update({ sections: draft.sections.filter((section) => section.anchor !== activeSection.anchor) });
              showSection(null);
            }}>Удалить раздел</Button>
          </Flex>
        </>}
        </Flex>
      </>}
    </Flex></Box>

    <Box padding={4} background="neutral100" hasRadius><Flex direction="column" alignItems="stretch" gap={2}>
      <Typography variant="beta" tag="h2">Опубликованная версия CMS</Typography>
      <Typography>{draft.publishedTitle}</Typography>
      <Typography>Изменения записи CMS применяются на сайте отдельно через «Обновить сайт».</Typography>
      <a href={`/${draft.slug}`}>Открыть публичную страницу</a>
    </Flex></Box>
    {error && <Flex direction="column" alignItems="stretch" gap={2}>
      <Typography textColor="danger600" role="alert">{error}</Typography>
      {error.includes('изменилась') && <Button variant="secondary" onClick={reload} disabled={busy}>Загрузить актуальные значения</Button>}
    </Flex>}
    <Typography>Публикация записи CMS не обновляет сайт. Обновление сайта выполняется отдельно.</Typography>
  </Flex></Box>;
}
