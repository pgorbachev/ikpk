import { useEffect, useState } from 'react';
import { Box, Button, Flex, Typography } from '@strapi/design-system';
import { useFetchClient } from '@strapi/strapi/admin';
import { useNavigate } from 'react-router-dom';

type Capabilities = { contacts: boolean; books: boolean; studentDocumentForm: boolean; documents: boolean; organizationPages: boolean };

export default function SitePages() {
  const client = useFetchClient();
  const navigate = useNavigate();
  const [capabilities, setCapabilities] = useState<Capabilities>();

  useEffect(() => {
    let active = true;
    Promise.all([
      client.get('/admin/site-phones').then(() => true, (error) => error?.status !== 403),
      client.get('/admin/site-books').then(() => true, () => false),
      client.get('/admin/site-student-document-form').then(() => true, () => false),
      client.get('/admin/site-documents').then(() => true, () => false),
      client.get('/admin/organization-pages').then(() => true, () => false),
    ]).then(([contacts, books, studentDocumentForm, documents, organizationPages]) => {
      if (active) setCapabilities({ contacts, books, studentDocumentForm, documents, organizationPages });
    });
    return () => { active = false; };
  }, [client]);

  return <Box padding={8} background="neutral0"><Flex direction="column" alignItems="stretch" gap={4} maxWidth="640px">
    <Typography variant="alpha" tag="h1">Другие страницы</Typography>
    <Typography>Выберите доступную редактору страницу сайта.</Typography>
    {!capabilities && <Typography>Проверяем права доступа…</Typography>}
    {capabilities?.contacts && <Button variant="secondary" onClick={() => navigate('/content-manager/collection-types/site-contact-phones')}>
      Контакты сайта
    </Button>}
    {capabilities?.books && <Button variant="secondary" onClick={() => navigate('/content-manager/collection-types/site-book-intro')}>
      Вводный текст книг
    </Button>}
    {capabilities?.studentDocumentForm && <Button variant="secondary" onClick={() => navigate('/content-manager/collection-types/site-student-document-form')}>
      Оплата
    </Button>}
    {capabilities?.documents && <Button variant="secondary" onClick={() => navigate('/content-manager/collection-types/site-documents')}>
      Документы организации
    </Button>}
    {capabilities?.organizationPages && <Button variant="secondary" onClick={() => navigate('/content-manager/collection-types/site-organization-pages')}>
      Сведения и политика
    </Button>}
    {capabilities && !capabilities.contacts && !capabilities.books && !capabilities.studentDocumentForm && !capabilities.documents && !capabilities.organizationPages &&
      <Typography textColor="danger600">Для этой роли нет разрешённых страниц.</Typography>}
  </Flex></Box>;
}
