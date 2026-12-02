type EditorField = { name?: unknown; hint?: unknown; [key: string]: unknown };
type EditorLayout = {
  layout?: unknown;
  components?: Record<string, { layout?: unknown; [key: string]: unknown }>;
  [key: string]: unknown;
};
type LayoutHookInput = { layout: EditorLayout; query?: Record<string, unknown> };

export const EDITOR_COLLECTION_LABELS: Record<string, string> = {
  'api::article.article': 'Статьи',
  'api::course-group.course-group': 'Программы',
  'api::institute.institute': 'Институты',
  'api::news-item.news-item': 'Новости',
  'api::promotion.promotion': 'Акции',
  'api::schedule-entry.schedule-entry': 'Проведения',
  'api::seminar.seminar': 'Семинары',
  'api::teacher.teacher': 'Преподаватели',
  'api::video-playlist.video-playlist': 'Видеоплейлисты',
  'api::site-document.site-document': 'Документы организации',
  'plugin::users-permissions.user': 'Пользователи сайта',
};

const FIELD_HINTS: Record<string, string> = {
  slug: 'Короткий адрес страницы после ikpk.su/. Меняйте его только если нужно изменить ссылку.',
  editor_label: 'Используется только в CMS; на сайте показывается название программы.',
  legacy_id: 'Служебное поле для связи с записью старого сайта. Существующее значение лучше сохранить.',
  priority: 'Записи с меньшим числом отображаются раньше.',
};

export function editorCollectionLabel(uid: string, fallback: string): string {
  return EDITOR_COLLECTION_LABELS[uid] ?? fallback;
}

function addFieldHints(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(addFieldHints);
  if (!value || typeof value !== 'object') return value;
  const field = value as EditorField;
  if (typeof field.name === 'string') {
    const hint = FIELD_HINTS[field.name];
    return hint && (typeof field.hint !== 'string' || field.hint.trim() === '')
      ? { ...field, hint }
      : field;
  }
  return value;
}

export function addEditorFieldHints<T extends LayoutHookInput>(input: T): T {
  const components = input.layout.components;
  return {
    ...input,
    layout: {
      ...input.layout,
      layout: addFieldHints(input.layout.layout),
      ...(components ? {
        components: Object.fromEntries(Object.entries(components).map(([uid, component]) => [uid, {
          ...component,
          layout: addFieldHints(component.layout),
        }])),
      } : {}),
    },
  };
}

const contentTypeTranslations: Record<string, Record<string, string>> = {
  'api::article.article': {
    seo: 'Поисковая оптимизация',
  },
  'api::course-group.course-group': {
    seo: 'Поисковая оптимизация',
  },
  'api::institute.institute': {
    name: 'Название института', slug: 'Адрес института', shortName: 'Краткое название института',
    description: 'Описание института', image: 'Изображение института', order: 'Порядок отображения',
    legacy_id: 'Идентификатор записи старого сайта', course_groups: 'Программы института', seo: 'Поисковая оптимизация',
  },
  'api::news-item.news-item': {
    name: 'Название новости', description: 'Текст новости', date: 'Дата новости', image: 'Изображение новости',
    link: 'Ссылка новости', priority: 'Порядок отображения', legacy_id: 'Идентификатор записи старого сайта',
  },
  'api::page.page': {
    title: 'Название страницы', slug: 'Адрес страницы', body: 'Текст страницы',
    legacy_id: 'Идентификатор записи старого сайта', seo: 'Поисковая оптимизация',
    organization_seed_sha256: 'Контрольная сумма исходных сведений',
    privacy_seed_sha256: 'Контрольная сумма исходной политики',
    organization_anchor_history: 'История адресов разделов',
  },
  'api::promotion.promotion': {
    name: 'Название акции', description: 'Описание акции', image: 'Изображение акции', link: 'Ссылка акции',
    priority: 'Порядок отображения', active: 'Акция активна', legacy_id: 'Идентификатор записи старого сайта',
    date: 'Дата акции', type: 'Вид акции',
  },
  'api::seminar.seminar': {
    seo: 'Поисковая оптимизация',
  },
  'api::teacher.teacher': {
    legacy_id: 'Идентификатор записи старого сайта', seminars: 'Семинары преподавателя',
  },
  'api::video-playlist.video-playlist': {
    name: 'Название видеоплейлиста', slug: 'Адрес видеоплейлиста', videos: 'Список видео',
    legacy_id: 'Идентификатор записи старого сайта', seo: 'Поисковая оптимизация',
  },
  'plugin::users-permissions.user': {
    username: 'Имя пользователя', email: 'Электронная почта', password: 'Пароль',
    confirmed: 'Электронная почта подтверждена', blocked: 'Доступ заблокирован', role: 'Роль пользователя',
  },
};

const componentTranslations: Record<string, Record<string, string>> = {
  'shared.seo': {
    seo_title: 'Заголовок для поисковой выдачи', seo_description: 'Описание для поисковой выдачи',
    og_title: 'Заголовок ссылки', og_description: 'Описание ссылки', og_image: 'Обложка ссылки',
    noindex: 'Не показывать страницу в поисковой выдаче',
  },
};

export const EDITOR_TRANSLATIONS: Record<string, string> = {
  Page: 'Все страницы',
  Teacher: 'Преподаватели',
  Institute: 'Институты',
  'News Item': 'Новости',
  Promotion: 'Акции',
  'Video Playlist': 'Видеоплейлисты',
  'Site document': 'Документы организации',
  User: 'Пользователи сайта',
  ...Object.entries(contentTypeTranslations).reduce<Record<string, string>>((all, [uid, fields]) => {
    for (const [field, label] of Object.entries(fields)) {
      all[`content-manager.content-types.${uid}.${field}`] = label;
    }
    return all;
  }, {}),
  ...Object.entries(componentTranslations).reduce<Record<string, string>>((all, [uid, fields]) => {
    for (const [field, label] of Object.entries(fields)) {
      all[`content-manager.components.${uid}.${field}`] = label;
    }
    return all;
  }, {}),
};
