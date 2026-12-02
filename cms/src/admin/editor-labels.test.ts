import assert from 'node:assert/strict';
import test from 'node:test';
import {
  editorCollectionLabel,
  addEditorFieldHints,
  EDITOR_TRANSLATIONS,
} from './editor-labels.ts';

test('menu keeps the existing visible collection set and renders its labels in Russian', () => {
  assert.equal(editorCollectionLabel('api::article.article', 'Article'), 'Статьи');
  assert.equal(editorCollectionLabel('api::teacher.teacher', 'Teacher'), 'Преподаватели');
  assert.equal(editorCollectionLabel('api::video-playlist.video-playlist', 'Video Playlist'), 'Видеоплейлисты');
  assert.equal(editorCollectionLabel('plugin::users-permissions.user', 'User'), 'Пользователи сайта');
  assert.equal(editorCollectionLabel('admin::user', 'User'), 'User');
  assert.equal(editorCollectionLabel('unmapped', 'Системная запись'), 'Системная запись');
});

test('native Intl labels cover the audited collections and fields, including list headers', () => {
  assert.equal(EDITOR_TRANSLATIONS.Teacher, 'Преподаватели');
  assert.equal(EDITOR_TRANSLATIONS.Institute, 'Институты');
  assert.equal(EDITOR_TRANSLATIONS['content-manager.content-types.api::institute.institute.slug'], 'Адрес института');
  assert.equal(EDITOR_TRANSLATIONS['content-manager.content-types.api::news-item.news-item.date'], 'Дата новости');
  assert.equal(EDITOR_TRANSLATIONS['content-manager.content-types.api::promotion.promotion.type'], 'Вид акции');
  assert.equal(EDITOR_TRANSLATIONS['content-manager.content-types.api::page.page.organization_anchor_history'], 'История адресов разделов');
  assert.equal(EDITOR_TRANSLATIONS['content-manager.content-types.plugin::users-permissions.user.email'], 'Электронная почта');
  assert.equal(EDITOR_TRANSLATIONS['content-manager.components.shared.seo.og_title'], 'Заголовок ссылки');
});

test('field hints are added only to actual field rows while labels, metadata, and permissions stay intact', () => {
  const source = {
    layout: {
      layout: [[{ name: 'slug', label: 'Адрес страницы', hint: '', disabled: false }]],
      metadatas: {
        slug: { label: 'Адрес страницы', description: '', editable: true },
      },
      components: {
        'shared.seo': {
          layout: [[{ name: 'seo_title', label: 'Заголовок для поисковой выдачи', disabled: false }]],
          settings: { displayName: 'SEO' },
        },
      },
      settings: { displayName: 'Преподаватели' },
    },
    query: {},
  };

  const result = addEditorFieldHints(source);
  assert.equal(result.layout.layout[0][0].label, 'Адрес страницы');
  assert.match(String(result.layout.layout[0][0].hint), /короткий адрес/i);
  assert.equal(result.layout.components?.['shared.seo'].layout?.[0][0].label, 'Заголовок для поисковой выдачи');
  assert.deepEqual(result.layout.metadatas, source.layout.metadatas);
  assert.deepEqual(source.layout.layout, [[{ name: 'slug', label: 'Адрес страницы', hint: '', disabled: false }]]);
});
