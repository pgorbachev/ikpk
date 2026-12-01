import { useEffect, useState } from 'react';
import { Box, Button, Field, Flex, Textarea, Typography } from '@strapi/design-system';
import { useFetchClient } from '@strapi/strapi/admin';

type Seller = { name: string; inn: string; ogrnip: string };
type BookView = { draft: string; published: string; draftSeller: Seller; publishedSeller: Seller; revision: string };

export default function SiteBookIntro() {
  const client = useFetchClient();
  const [view, setView] = useState<BookView>();
  const [value, setValue] = useState('');
  const [seller, setSeller] = useState<Seller>({ name: '', inn: '', ogrnip: '' });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  function show(data: BookView) { setView(data); setValue(data.draft); setSeller(data.draftSeller); }
  async function load() {
    setBusy(true); setError(''); setMessage('');
    try { show((await client.get<BookView>('/admin/site-books')).data); }
    catch { setError('Не удалось загрузить вводный текст страницы книг.'); }
    finally { setBusy(false); }
  }
  useEffect(() => { void load(); }, []);

  async function write(publish: boolean) {
    if (!view || busy || value === '') return;
    const sellerChanged = Object.keys(seller).some((key) => seller[key as keyof Seller] !== view.draftSeller[key as keyof Seller]);
    const sellerComplete = Object.values(seller).every((part) => part.trim() !== '');
    if (sellerChanged && !sellerComplete) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const options = { headers: { 'If-Match': `"${view.revision}"` } };
      const payload = { body: value, ...(sellerChanged ? { seller_name: seller.name, seller_inn: seller.inn, seller_ogrnip: seller.ogrnip } : {}) };
      const response = publish
        ? await client.post<BookView>('/admin/site-books/publish', payload, options)
        : await client.put<BookView>('/admin/site-books/draft', payload, options);
      setView(response.data);
      setMessage(publish ? 'Текст опубликован в CMS. Чтобы применить его на сайте, нажмите «Обновить сайт».' : 'Черновик сохранён.');
    } catch { setError('Не удалось сохранить: текст мог измениться. Загрузите актуальные значения и повторите правку.'); }
    finally { setBusy(false); }
  }

  return <Box padding={8} background="neutral0"><Flex direction="column" alignItems="stretch" gap={4} maxWidth="720px">
    <Typography variant="alpha" tag="h1">Вводный текст страницы книг</Typography>
    <Typography>Изменяет только абзац о книгах и продавце. Кнопка обновления публикует весь опубликованный снимок CMS, включая другие изменения; черновики на сайт не попадают.</Typography>
    {view && <>
      <Field.Root name="book-intro" hint={`Опубликовано: ${view.published}`}>
        <Field.Label>Вводный текст</Field.Label>
        <Textarea name="book-intro" maxLength={5000} disabled={busy} value={value} onChange={(event) => setValue(event.target.value)} />
        <Field.Hint />
      </Field.Root>
      <Typography variant="beta" tag="h2">Реквизиты продавца</Typography>
      <Typography>Общие реквизиты публикуются на страницах книг и сотрудничества после обновления сайта.</Typography>
      <Field.Root name="seller-name" hint={`Опубликовано: ${view.publishedSeller.name}`}>
        <Field.Label>Имя или наименование продавца</Field.Label>
        <Textarea name="seller-name" maxLength={300} disabled={busy} value={seller.name} onChange={(event) => setSeller({ ...seller, name: event.target.value })} />
        <Field.Hint />
      </Field.Root>
      <Field.Root name="seller-inn" hint={`Опубликовано: ${view.publishedSeller.inn}`}>
        <Field.Label>ИНН</Field.Label>
        <Textarea name="seller-inn" maxLength={20} disabled={busy} value={seller.inn} onChange={(event) => setSeller({ ...seller, inn: event.target.value })} />
        <Field.Hint />
      </Field.Root>
      <Field.Root name="seller-ogrnip" hint={`Опубликовано: ${view.publishedSeller.ogrnip}`}>
        <Field.Label>ОГРНИП</Field.Label>
        <Textarea name="seller-ogrnip" maxLength={20} disabled={busy} value={seller.ogrnip} onChange={(event) => setSeller({ ...seller, ogrnip: event.target.value })} />
        <Field.Hint />
      </Field.Root>
      {Object.values(seller).some((part) => part.trim() === '') && Object.keys(seller).some((key) => seller[key as keyof Seller] !== view.draftSeller[key as keyof Seller]) &&
        <Typography textColor="danger600">Заполните все три реквизита, чтобы сохранить их.</Typography>}
      <Flex gap={3} wrap="wrap">
        <Button variant="secondary" onClick={() => write(false)} disabled={busy || !value.trim() || (value === view.draft && seller.name === view.draftSeller.name && seller.inn === view.draftSeller.inn && seller.ogrnip === view.draftSeller.ogrnip) || (Object.values(seller).some((part) => !part.trim()) && Object.keys(seller).some((key) => seller[key as keyof Seller] !== view.draftSeller[key as keyof Seller]))}>Сохранить черновик</Button>
        <Button onClick={() => write(true)} disabled={busy || !value.trim() || (value === view.published && seller.name === view.publishedSeller.name && seller.inn === view.publishedSeller.inn && seller.ogrnip === view.publishedSeller.ogrnip) || (Object.values(seller).some((part) => !part.trim()) && Object.keys(seller).some((key) => seller[key as keyof Seller] !== view.draftSeller[key as keyof Seller]))}>Опубликовать</Button>
      </Flex>
    </>}
    {message && <Typography role="status">{message}</Typography>}
    {error && <Box><Typography tag="p" role="alert" textColor="danger600">{error}</Typography><Button variant="tertiary" onClick={load} disabled={busy}>Загрузить актуальные значения</Button></Box>}
  </Flex></Box>;
}
