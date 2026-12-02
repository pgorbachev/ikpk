import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Box, Button, Field, Flex, SingleSelect, SingleSelectOption, TextInput, Typography } from '@strapi/design-system';
import { useFetchClient } from '@strapi/strapi/admin';

type Version = { id: number; versionNumber: number; sha256: string; originalName: string; mimeType: string; fileSize: number };
type DocumentRecord = { id: number; name: string; purpose: string; description: string; activeVersion: number | null; versions: Version[] };
type ApiError = { response?: { data?: { error?: { message?: string } } } };

const purposeLabels: Record<string, string> = {
  payment_offer_signed: 'Подписанная оферта для оплаты',
  organization_offer_unsigned: 'Неподписанная оферта организации',
  general: 'Другой документ',
};

export default function SiteDocuments() {
  const client = useFetchClient();
  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState('general');
  const [files, setFiles] = useState<Record<number, File | undefined>>({});
  const fileInputs = useRef<Record<number, HTMLInputElement | null>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError('');
    try { setDocuments((await client.get<{ documents: DocumentRecord[] }>('/admin/site-documents')).data.documents); }
    catch (cause: unknown) {
      const apiError = cause as ApiError;
      setError(apiError.response?.data?.error?.message ?? 'Не удалось загрузить документы.');
    }
  }, [client]);
  useEffect(() => { void load(); }, [load]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !name.trim()) return;
    const effectivePurpose = Object.entries(purposeLabels)
      .filter(([value]) => value === 'general' || !documents.some((document) => document.purpose === value))
      .some(([value]) => value === purpose) ? purpose : 'general';
    const confirmPurpose = effectivePurpose === 'general' || window.confirm('Подтвердите выбранное назначение документа. Оно определяет, где документ будет показан на сайте.');
    if (!confirmPurpose) return;
    setBusy(true); setError('');
    try {
      await client.post('/admin/site-documents', { name, purpose: effectivePurpose, confirmPurpose: effectivePurpose === 'general' ? undefined : true });
      setName('');
      setPurpose('general');
      await load();
    } catch (cause: unknown) {
      const apiError = cause as ApiError;
      setError(apiError.response?.data?.error?.message ?? 'Не удалось создать карточку документа.');
    } finally { setBusy(false); }
  };

  const availablePurposes = Object.entries(purposeLabels)
    .filter(([value]) => value === 'general' || !documents.some((document) => document.purpose === value));

  const upload = async (document: DocumentRecord) => {
    const file = files[document.id];
    if (!file || busy) return;
    setBusy(true); setError('');
    try {
      const form = new FormData();
      form.append('file', file);
      await client.post(`/admin/site-documents/${document.id}/versions`, form);
      setFiles(current => ({ ...current, [document.id]: undefined }));
      await load();
    } catch (cause: unknown) {
      const apiError = cause as ApiError;
      setError(apiError.response?.data?.error?.message ?? 'Не удалось загрузить PDF.');
    } finally { setBusy(false); }
  };

  const publish = async (document: DocumentRecord, version: Version) => {
    if (busy) return;
    const confirmPurpose = document.purpose === 'general' || window.confirm(`Опубликовать версию ${version.versionNumber} как «${purposeLabels[document.purpose] ?? document.purpose}»?`);
    if (!confirmPurpose) return;
    setBusy(true); setError('');
    try {
      await client.post(`/admin/site-documents/${document.id}/versions/${version.id}/publish`, {
        confirmPurpose: document.purpose === 'general' ? undefined : true,
      });
      await load();
    } catch (cause: unknown) {
      const apiError = cause as ApiError;
      setError(apiError.response?.data?.error?.message ?? 'Не удалось опубликовать версию.');
    } finally { setBusy(false); }
  };

  return <Box padding={8} background="neutral0"><Flex direction="column" alignItems="stretch" gap={5} maxWidth="900px">
    <Typography variant="alpha" tag="h1">Документы организации</Typography>
    <Typography>Новая версия становится действующей только после отдельной публикации.</Typography>
    <Box padding={5} background="neutral100" hasRadius>
      <form onSubmit={create}>
        <Flex direction="column" alignItems="stretch" gap={3}>
          <Typography variant="beta" tag="h2">Добавить документ</Typography>
          <TextInput label="Название" name="name" value={name} onChange={event => setName(event.currentTarget.value)} disabled={busy} />
          {availablePurposes.length > 1 && <Field.Root name="purpose">
            <Field.Label>Назначение</Field.Label>
            <SingleSelect aria-label="Назначение" name="purpose" value={purpose} onChange={value => setPurpose(String(value))} disabled={busy}>
              {availablePurposes.map(([value, label]) => <SingleSelectOption key={value} value={value}>{label}</SingleSelectOption>)}
            </SingleSelect>
          </Field.Root>}
          <Button type="submit" disabled={busy || !name.trim()}>Создать карточку</Button>
        </Flex>
      </form>
    </Box>
    {error && <Typography textColor="danger600" role="alert">{error}</Typography>}
    {documents.map(document => {
      const activeVersionNumber = document.versions.find(version => version.id === document.activeVersion)?.versionNumber ?? 0;
      return <Box key={document.id} padding={5} background="neutral100" hasRadius>
      <Flex direction="column" alignItems="stretch" gap={3}>
        <Typography variant="beta" tag="h2">{document.name}</Typography>
        {document.purpose !== 'general' && <Typography>{purposeLabels[document.purpose] ?? document.purpose}</Typography>}
        <Flex gap={2} wrap="wrap" alignItems="center">
          <input ref={element => { fileInputs.current[document.id] = element; }} type="file" accept="application/pdf,.pdf"
            aria-label={`PDF для ${document.name}`} hidden disabled={busy}
            onChange={event => {
              const file = event.currentTarget.files?.[0];
              setFiles(current => ({ ...current, [document.id]: file }));
              // Keep the File in React state while allowing the same file to be picked again.
              event.currentTarget.value = '';
            }} />
          <Button variant="secondary" onClick={() => fileInputs.current[document.id]?.click()} disabled={busy}>Выбрать файл</Button>
          {files[document.id] && <Typography style={{ overflowWrap: 'anywhere' }}>{files[document.id]?.name}</Typography>}
          {files[document.id] && <Button onClick={() => void upload(document)} disabled={busy}>Загрузить PDF</Button>}
        </Flex>
        {document.versions.map(version => <Flex key={version.id} justifyContent="space-between" gap={3}>
          <Typography>Версия {version.versionNumber} · {Math.ceil(version.fileSize / 1024)} КБ · {
            document.activeVersion === version.id ? 'Опубликована'
              : version.versionNumber < activeVersionNumber
                ? 'Предыдущая версия' : 'Ожидает публикации'
          }</Typography>
          {document.activeVersion !== version.id && version.versionNumber > activeVersionNumber
            && <Button size="S" onClick={() => void publish(document, version)} disabled={busy}>Опубликовать</Button>}
        </Flex>)}
      </Flex>
    </Box>;
    })}
    {documents.length === 0 && <Typography>Документы ещё не добавлены.</Typography>}
  </Flex></Box>;
}
