import type { Plugin } from 'vite';

export function bookSellerMenuLinkPlugin(): Plugin {
  let transformed = false;
  return {
    name: 'ikpk-book-seller-menu-link',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('/@strapi/content-manager/dist/admin/components/LeftMenu.mjs')) return;
      const importMarker = "import { useScopedPersistentState, SubNav } from '@strapi/admin/strapi-admin';";
      const linkMarker = "    const collectionTypeLinks = useTypedSelector((state)=>state['content-manager'].app.collectionTypeLinks);";
      if (!code.includes(importMarker) || !code.includes(linkMarker)) {
        throw new Error('Strapi LeftMenu changed; update the Pages menu integration');
      }
      transformed = true;
      return code.replace(importMarker, "import { useScopedPersistentState, SubNav, useFetchClient } from '@strapi/admin/strapi-admin';")
        .replace(linkMarker, `    const nativeCollectionTypeLinks = useTypedSelector((state)=>state['content-manager'].app.collectionTypeLinks);
    const { get } = useFetchClient();
    const [canEditPhones, setCanEditPhones] = React.useState(false);
    const [canEditBooks, setCanEditBooks] = React.useState(false);
    const [canEditStudentDocumentForm, setCanEditStudentDocumentForm] = React.useState(false);
    const [canEditDocuments, setCanEditDocuments] = React.useState(false);
    React.useEffect(() => {
        let current = true;
        get('/admin/site-phones').then(() => {
            if (current) setCanEditPhones(true);
        }).catch(error => {
            if (current) setCanEditPhones(error?.status !== 403);
        });
        return () => { current = false; };
    }, [get]);
    React.useEffect(() => {
        let current = true;
        get('/admin/site-books').then(() => {
            if (current) setCanEditBooks(true);
        }).catch(() => {
            if (current) setCanEditBooks(false);
        });
        return () => { current = false; };
    }, [get]);
    React.useEffect(() => {
        let current = true;
        get('/admin/site-student-document-form').then(() => {
            if (current) setCanEditStudentDocumentForm(true);
        }).catch(() => { if (current) setCanEditStudentDocumentForm(false); });
        return () => { current = false; };
    }, [get]);
    React.useEffect(() => {
        let current = true;
        get('/admin/site-documents').then(() => { if (current) setCanEditDocuments(true); })
            .catch(() => { if (current) setCanEditDocuments(false); });
        return () => { current = false; };
    }, [get]);
    const canOpenPages = canEditPhones || canEditBooks || canEditStudentDocumentForm;
    const managedPagesLink = { uid: 'ikpk-managed-pages', title: 'Другие страницы', to: '/content-manager/collection-types/site-pages' };
    const managedDocumentsLink = { uid: 'ikpk-site-documents', title: 'Документы', to: '/content-manager/collection-types/site-documents' };
    const nativePageLinks = canOpenPages
        ? nativeCollectionTypeLinks.map(link => link.uid === 'api::page.page' ? { ...link, title: 'Все страницы' } : link)
        : nativeCollectionTypeLinks;
    const collectionTypeLinks = [
        ...nativePageLinks,
        ...(canEditDocuments ? [managedDocumentsLink] : []),
        ...(canOpenPages ? [managedPagesLink] : []),
    ];`);
    },
    generateBundle() {
      if (!transformed) throw new Error('Strapi LeftMenu not found; update the Pages menu integration');
    },
  };
}
