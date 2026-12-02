import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Box, Button, Field, Flex, SingleSelect, SingleSelectOption, TextInput, Typography } from '@strapi/design-system';
import { useFetchClient } from '@strapi/strapi/admin';

type Version = { id: number; versionNumber: number; sha256: string; originalName: string; mimeType: string; fileSize: number };
type DocumentRecord = { id: number; name: string; purpose: string; description: string; activeVersion: number | null; versions: Version[] };
type ApiError = { status?: number; response?: { status?: number; data?: { error?: { message?: string } } } };

const purposeLabels: Record<string, string> = {
  payment_offer_signed: 'Подписанная оферта для оплаты',
  organization_offer_unsigned: 'Неподписанная оферта организации',
  general: 'Другой документ',
};

export default function SiteDocuments() {
  const client = useFetchClient();
  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [documentsLoaded, setDocumentsLoaded] = useState(false);
  const [loadingDocuments, setLoadingDocuments] = useState(true);
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState('general');
  const [files, setFiles] = useState<Record<number, File | undefined>>({});
  const fileInputs = useRef<Record<number, HTMLInputElement | null>>({});
  const filePickerButtons = useRef<Record<number, HTMLButtonElement | null>>({});
  const [focusPickerAfterUpload, setFocusPickerAfterUpload] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoadingDocuments(true);
    setError('');
    try {
      setDocuments((await client.get<{ documents: DocumentRecord[] }>('/admin/site-documents')).data.documents);
      setDocumentsLoaded(true);
    }
    catch (cause: unknown) {
      const apiError = cause as ApiError;
      setError(apiError.response?.data?.error?.message ?? 'Не удалось загрузить документы.');
    } finally { setLoadingDocuments(false); }
  }, [client]);
  useEffect(() => { void load(); }, [load]);

  const availablePurposes = Object.entries(purposeLabels)
    .filter(([value]) => value === 'general' || !documents.some((document) => document.purpose === value));

  useEffect(() => {
    if (documentsLoaded && !availablePurposes.some(([value]) => value === purpose)) {
      setPurpose('general');
      setError('Выбранное назначение больше недоступно. Выбрано «Другой документ»; проверьте форму перед созданием карточки.');
    }
  }, [documents, documentsLoaded, purpose]);

  useEffect(() => {
    if (busy || focusPickerAfterUpload === null) return;
    filePickerButtons.current[focusPickerAfterUpload]?.focus();
    setFocusPickerAfterUpload(null);
  }, [busy, focusPickerAfterUpload]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (!documentsLoaded || busy || !name.trim()) return;
    if (!availablePurposes.some(([value]) => value === purpose)) {
      setPurpose('general');
      setError('Выбранное назначение больше недоступно. Выбрано «Другой документ»; проверьте форму перед созданием карточки.');
      return;
    }
    const effectivePurpose = purpose;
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
      if ((apiError.status === 409 || apiError.response?.status === 409) && effectivePurpose !== 'general') {
        setPurpose('general');
        await load();
        setError(`${apiError.response?.data?.error?.message ?? 'Это назначение уже занято.'} Выбрано «Другой документ»; проверьте назначение и повторите создание.`);
      } else {
        setError(apiError.response?.data?.error?.message ?? 'Не удалось создать карточку документа.');
      }
    } finally { setBusy(false); }
  };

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
      setFocusPickerAfterUpload(document.id);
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
          <Field.Root name="name" required>
            <Field.Label>Название документа</Field.Label>
            <TextInput name="name" value={name} onChange={event => setName(event.currentTarget.value)} disabled={!documentsLoaded || busy} />
          </Field.Root>
          {documentsLoaded && availablePurposes.length > 1 && <Field.Root name="purpose">
            <Field.Label>Назначение</Field.Label>
            <SingleSelect aria-label="Назначение" name="purpose" value={purpose} onChange={value => setPurpose(String(value))} disabled={busy}>
              {availablePurposes.map(([value, label]) => <SingleSelectOption key={value} value={value}>{label}</SingleSelectOption>)}
            </SingleSelect>
          </Field.Root>}
          <Button type="submit" disabled={!documentsLoaded || busy || !name.trim()}>Создать карточку</Button>
          {!documentsLoaded && loadingDocuments && <Typography role="status">Загружаем список документов…</Typography>}
        </Flex>
      </form>
    </Box>
    {error && <Flex gap={3} alignItems="center">
      <Typography textColor="danger600" role="alert">{error}</Typography>
      {!documentsLoaded && !loadingDocuments && <Button variant="secondary" onClick={() => void load()}>Повторить загрузку списка</Button>}
    </Flex>}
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
          <Button ref={element => { filePickerButtons.current[document.id] = element; }} variant="secondary"
            aria-label={`Выбрать файл для ${document.name}`} onClick={() => fileInputs.current[document.id]?.click()} disabled={busy}>Выбрать файл</Button>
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
