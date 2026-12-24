import React, { useEffect, useRef, useState } from 'react';
import { Box, Button, Typography } from '@strapi/design-system';
import { useFetchClient, useForm } from '@strapi/strapi/admin';
import { unstable_useContentManagerContext } from '@strapi/content-manager/strapi-admin';
import { useLocation, useNavigate } from 'react-router-dom';
import { lockedSeminarId, occurrenceEntryId, occurrenceFormModel, occurrenceRelationKind } from '../occurrence-relation-kind';
// Strapi 5.51.2 does not export its relation input or the modal document.
// The seminar occurrence list uses the native input. The occurrence's seminar
// link and teachers replace it. Inside the create-relation modal the page URL
// stays on the seminar, so the form model comes from the modal context.
// @ts-expect-error internal, version-pinned Strapi module
import { RelationsInput } from '@ikpk/native-relations';
// @ts-expect-error internal, version-pinned Strapi module
import { useDocumentContext } from '@ikpk/document-context';

const SEMINAR = 'api::seminar.seminar';
const ENTRY = 'api::schedule-entry.schedule-entry';
type Relation = { id: number; documentId: string; name?: string; label?: string; admin_label?: string; hidden_from_listings?: boolean; __temp_key__?: string; apiData?: { documentId?: string } };
type Props = { name: string; disabled?: boolean; [key: string]: unknown };
type ViewedDocument = { currentDocumentMeta?: { model?: string; documentId?: string } };
type Fetcher = (url: string) => Promise<{ data: { results: Relation[]; pagination: { pageCount: number } } }>;

async function allRelations(get: Fetcher, model: string, id: string, field: string): Promise<Relation[]> {
  const out: Relation[] = [];
  let page = 1;
  let pages: number;
  do {
    const response = await get(`/content-manager/relations/${model}/${encodeURIComponent(id)}/${field}?pageSize=100&page=${page}`);
    out.push(...response.data.results);
    pages = response.data.pagination.pageCount;
    page += 1;
  } while (page <= pages);
  return out;
}

function SeminarRelation({ from, creating, showFullPageCancel, ...props }: Props & {
  from: string | null;
  creating: boolean;
  showFullPageCancel: boolean;
}) {
  const navigate = useNavigate();
  const setValue = useForm('SeminarRelation', state => state.onChange);
  const { get } = useFetchClient();
  const getter = useRef(get); getter.current = get;
  const [error, setError] = useState('');
  useEffect(() => {
    if (!creating || !from) return;
    let active = true;
    getter.current(`/content-manager/collection-types/${SEMINAR}/${encodeURIComponent(from)}`).then(({ data }) => {
      if (!active) return;
      const seminar = data.data;
      setValue('seminar.connect', [{ id: seminar.id, documentId: seminar.documentId, label: seminar.name, name: seminar.name, __temp_key__: 'a0', href: `../collection-types/${SEMINAR}/${seminar.documentId}`, apiData: { id: seminar.id, documentId: seminar.documentId, isTemporary: true } }]);
      setError('');
    }).catch(() => { if (active) setError('Не удалось загрузить семинар. Вернитесь и попробуйте снова.'); });
    return () => { active = false; };
  }, [creating, from, setValue]);
  return <>
    <RelationsInput {...props} disabled={props.disabled || !creating || Boolean(from)} />
    {error && <p role="alert">{error}</p>}
    {creating && from && showFullPageCancel && (
      <button type="button" onClick={() => navigate(`/content-manager/collection-types/${SEMINAR}/${encodeURIComponent(from)}`)}>Отмена</button>
    )}
  </>;
}

function OccurrenceTeachers({ id, creating, disabled, presetSeminar }: { id?: string; creating: boolean; disabled?: boolean; presetSeminar?: string | null }) {
  const formSeminar = useForm('OccurrenceTeachers', state => (state.values as { seminar?: { connect?: Relation[] } }).seminar?.connect?.[0]);
  const setValue = useForm('OccurrenceTeachers', state => state.onChange);
  const { get } = useFetchClient();
  const getter = useRef(get); getter.current = get;
  const [seminarId, setSeminarId] = useState<string | null>(null);
  const [available, setAvailable] = useState<Relation[]>([]);
  const [availableSeminar, setAvailableSeminar] = useState<string | null>(null);
  const [baseline, setBaseline] = useState<Relation[]>([]);
  const [selected, setSelected] = useState<Relation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const activeSeminar = formSeminar?.documentId ?? formSeminar?.apiData?.documentId ?? seminarId ?? presetSeminar;
  useEffect(() => {
    if (creating || !id) { setSeminarId(null); setBaseline([]); return; }
    let active = true;
    Promise.all([
      allRelations(getter.current as Fetcher, ENTRY, id, 'seminar'),
      allRelations(getter.current as Fetcher, ENTRY, id, 'teachers'),
    ]).then(([seminars, teachers]) => {
      if (!active) return;
      setSeminarId(seminars[0]?.documentId ?? null);
      // Strapi returns relation rows in the reverse of their persisted ordering.
      const ordered = [...teachers].reverse();
      setBaseline(ordered); setSelected(ordered);
    }).catch(() => { if (active) setError('Не удалось загрузить преподавателей проведения. Обновите страницу.'); });
    return () => { active = false; };
  }, [creating, id]);
  useEffect(() => {
    if (!activeSeminar) { setAvailable([]); setAvailableSeminar(null); setLoading(false); if (creating) setSelected([]); return; }
    let active = true;
    setLoading(true);
    allRelations(getter.current as Fetcher, SEMINAR, activeSeminar, 'teachers').then(rows => {
      if (!active) return;
      const visible = rows.filter(row => row.hidden_from_listings !== true);
      setAvailable(visible); setAvailableSeminar(activeSeminar); setError(''); setLoading(false);
      if (creating) {
        const next = visible.length === 1 ? visible : [];
        setSelected(next);
        setValue('teachers.disconnect', []);
        setValue('teachers.connect', next.map(row => ({ ...row, label: row.name ?? row.label, __temp_key__: 'a0', apiData: { id: row.id, documentId: row.documentId, isTemporary: true } })));
      }
    }).catch(() => { if (active) { setLoading(false); setError('Не удалось загрузить преподавателей семинара. Обновите страницу.'); } });
    return () => { active = false; };
  }, [activeSeminar, creating, setValue]);
  const update = (next: Relation[]) => {
    setSelected(next);
    const selectedIds = new Set(next.map(row => row.documentId));
    setValue('teachers.disconnect', baseline.filter(row => !selectedIds.has(row.documentId)).map(row => ({ id: row.id, apiData: { id: row.id, documentId: row.documentId } })));
    // Apply reversed entries at the start so the final order matches the editor.
    setValue('teachers.connect', [...next].reverse().map((row, index) => ({ ...row, label: row.name ?? row.label, __temp_key__: `a${index}`, apiData: { id: row.id, documentId: row.documentId, isTemporary: !baseline.some(old => old.documentId === row.documentId), position: { start: true } } })));
  };
  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= selected.length) return;
    const next = [...selected]; [next[index], next[target]] = [next[target], next[index]]; update(next);
  };
  const selectedIds = new Set(selected.map(row => row.documentId));
  const availableIds = new Set(available.map(row => row.documentId));
  const availabilityReady = Boolean(activeSeminar && availableSeminar === activeSeminar && !loading && !error);
  return <section aria-label="Преподаватели проведения">
    <Box paddingBottom={1}>
      <Typography variant="pi" fontWeight="bold" tag="p">Преподаватели проведения</Typography>
    </Box>
    {error && <Typography tag="p" role="alert" textColor="danger600">{error}</Typography>}
    {!activeSeminar && <Typography tag="p">Сначала выберите семинар.</Typography>}
    {loading && <Typography tag="p">Загрузка преподавателей…</Typography>}
    <ol>{selected.map((row, index) => {
      const label = row.name ?? row.label ?? row.documentId;
      return <li key={row.documentId}>
        <Typography>{label}</Typography>
        {row.hidden_from_listings && <Typography tag="small"> (скрыт из списков; ранее назначен)</Typography>}
        {!row.hidden_from_listings && !availableIds.has(row.documentId) && availabilityReady && <Typography tag="small"> (ранее назначен, сейчас отсутствует в семинаре)</Typography>}
        <Box paddingTop={1} paddingBottom={2}>
          <Button size="S" variant="tertiary" disabled={disabled || index === 0} aria-label={`Поднять ${label}`} onClick={() => move(index, -1)}>Поднять</Button>
          {' '}
          <Button size="S" variant="tertiary" disabled={disabled || index === selected.length - 1} aria-label={`Опустить ${label}`} onClick={() => move(index, 1)}>Опустить</Button>
          {' '}
          <Button size="S" variant="danger-light" disabled={disabled || loading || Boolean(error)} onClick={() => update(selected.filter(item => item.documentId !== row.documentId))}>Удалить</Button>
        </Box>
      </li>;
    })}</ol>
    {availabilityReady && available.filter(row => !selectedIds.has(row.documentId)).map(row => <Box key={row.documentId} paddingBottom={2}><Button variant="secondary" disabled={disabled || loading || Boolean(error)} onClick={() => update([...selected, row])}>Добавить {row.name ?? row.label ?? row.documentId}</Button></Box>)}
  </section>;
}

export function OccurrenceRelations(props: Props) {
  const url = unstable_useContentManagerContext();
  const location = useLocation();
  const viewed = useDocumentContext('OccurrenceRelations') as ViewedDocument;
  const entryDocumentId = viewed.currentDocumentMeta?.documentId || null;
  const model = occurrenceFormModel(url.model, viewed.currentDocumentMeta?.model);
  const entryId = occurrenceEntryId(url.model, url.id, entryDocumentId);
  const kind = occurrenceRelationKind(model, props.name);
  const presetSeminar = lockedSeminarId({
    urlModel: url.model,
    urlId: url.id,
    fromSeminar: new URLSearchParams(location.search).get('fromSeminar'),
    entryDocumentId,
  });
  const pathSegments = location.pathname.split('/').filter(Boolean);
  const isSeminarCreateRoute = url.id === 'create' || pathSegments.at(-1) === 'create';
  const isSeminarCloneRoute = pathSegments.at(-2) === 'clone';
  const unsavedSeminarRoute = model === SEMINAR && props.name === 'schedule_entries'
    && (isSeminarCreateRoute || isSeminarCloneRoute);
  if (unsavedSeminarRoute) return <>
    <RelationsInput {...props} disabled />
    <Typography tag="p">Сначала сохраните семинар, чтобы создать связанное проведение.</Typography>
  </>;
  if (kind === 'seminar') return <SeminarRelation {...props} from={presetSeminar} creating={!entryId} showFullPageCancel={url.model === ENTRY} />;
  if (kind === 'teachers') return <OccurrenceTeachers id={entryId} creating={!entryId} disabled={props.disabled} presetSeminar={presetSeminar} />;
  return <RelationsInput {...props} />;
}
