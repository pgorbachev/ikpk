import { SCHEDULE_ENTRY_UID, SEMINAR_UID } from './rules.js';

const PUBLISH_HINT =
  'Публикация записи сохраняет её в CMS и ещё не обновляет публичный сайт. Сайт обновляется отдельным действием «Обновить сайт».';

const SEMINAR_FIELDS = [
  ['name', 'Название', 6, true, PUBLISH_HINT],
  ['slug', 'Адрес страницы', 6, false, 'Создаётся из названия. Уже заданный адрес сам не меняется.'],
  ['course_group', 'Программа', 6, true, 'Для публикации выберите опубликованную программу. Черновик можно сохранить без неё.'],
  ['order', 'Порядок', 4, true, 'Место карточки в каталоге программы и на странице «Семинары». Расписание и ближайшие семинары сортируются по дате начала, это поле их не двигает. Меньшее число раньше, пустое — в конце.'],
  ['teachers', 'Преподаватели', 6, true, 'Имя ведущего на странице семинара. Если у проведения преподаватели не выбраны, на сайте будут эти.'],
  ['schedule_entries', 'Проведения', 12, true, 'Дата и город видны в списке до открытия записи.'],
  ['duration', 'Продолжительность по умолчанию', 6, true, 'Показывается у проведения, если там своя продолжительность не задана. Если оба значения пусты, на сайте будет «Продолжительность не задана».'],
  ['image', 'Изображение', 6, true, 'Показывается на странице семинара с коротким адресом /seminary/. Используется как запасная картинка программы, если у программы нет своей.'],
  ['description', 'Краткое описание', 12, true, 'Вступление на странице семинара и текст карточки в каталоге. Разделы ниже выводятся на страницу отдельно.'],
  ['audience', 'Для кого подойдёт', 12, true, 'Сворачиваемый раздел «Для кого подойдёт» на странице семинара.'],
  ['full_text', 'Прежний полный текст', 12, true, 'Сайт читает это поле только у семинара старого формата. У текущих семинаров текст уже разобран по разделам, и поле пустое.'],
  ['learning_plan', 'Учебный план', 12, true, 'Сворачиваемый раздел «Учебный план» на странице семинара.'],
  ['learning_mode', 'Режим обучения', 12, true, 'Сворачиваемый раздел на странице семинара. Заголовок там — «Как проходит обучение».'],
  ['recommendations', 'Рекомендации', 12, true, 'Сворачиваемый раздел «Рекомендации» на странице семинара.'],
  ['documents_state', 'Выдаваемые документы', 6, true, 'unconfirmed скрывает блок на сайте. not-issued показывает «Выдача документов не предусмотрена». issued показывает документы, реестры и НМО, если они заполнены.'],
  ['documents', 'Документы', 12, true, 'Попадают в блок «Выдаваемые документы», когда состояние — issued.'],
  ['training_registries', 'Реестры обучения', 12, true, 'Строки про реестр обучения в том же блоке, когда состояние — issued.'],
  ['nmo', 'Сведения о НМО', 12, true, 'Фраза про баллы НМО в том же блоке. На сайте видны только статусы possible и awarded.'],
  ['documents_owner_verified', 'Актуальность подтверждена владельцем', 6, true, 'Сайт это поле не читает, и для публикации оно не нужно. Сейчас оно пустое у всех семинаров.'],
  ['documents_confirmation_date', 'Дата подтверждения сведений', 6, true, 'На сайт не выводится. Вместе с основанием и автором нужна, чтобы подтвердить сведения о документах.'],
  ['documents_confirmation_author', 'Кто подтвердил', 6, true, 'На сайт не выводится. Вместе с датой и основанием нужен, чтобы подтвердить сведения о документах.'],
  ['documents_confirmation_source', 'Основание подтверждения', 12, true, 'На сайт не выводится. Вместе с датой и автором нужно, чтобы подтвердить сведения о документах.'],
  ['seo', 'SEO', 12, true, 'Можно не заполнять: сайт сам соберёт заголовок и описание из названия семинара, программы и института.'],
];

const ENTRY_FIELDS = [
  ['seminar', 'Семинар', 6, true, 'Проведение попадает на страницу этого семинара и в общее расписание.'],
  ['teachers', 'Преподаватели проведения', 12, true, 'Только для этого проведения. Если никого не выбрать, на сайте будут преподаватели семинара.'],
  ['startAt', 'Начало', 6, true, 'Расписание и ближайшие семинары сортируются по этой дате, а не по полю «Порядок» у семинара. Прошедшая дата с сайта уходит, даже если статус остаётся active.'],
  ['startTime', 'Время начала', 6, true, 'Необязательно. Онлайн — по Москве, очное — по местному времени города. Пустое время на сайте не показывается.'],
  ['timeZone', 'Часовой пояс проведения', 6, true, 'Онлайн — Europe/Moscow. Для очного подтвердите часовой пояс города.'],
  ['startTimeOffset', 'Смещение UTC при повторении часа', 6, true, 'Только при переводе часов: например +02:00. Обычно оставьте пустым.'],
  ['endAt', 'Окончание', 6, true, 'Вместе с началом задаёт срок. Списки сортируются по дате начала.'],
  ['image', 'Изображение', 6, true, 'Фото карточки в расписании. Если пусто, карточка без фото.'],
  ['isOnline', 'Онлайн', 6, true, 'На сайте город заменяется на «Онлайн», а кнопка записи становится «Записаться на вебинар».'],
  ['city', 'Город', 6, true, 'Для публикации очного проведения укажите город. В черновике поле можно оставить пустым. У онлайн-проведения поле очищается, на сайте будет «Онлайн».'],
  ['entry_status', 'Статус', 6, true, 'На сайте остаются только active. cancelled и completed пропадают из расписания и со страницы семинара.'],
  ['isFree', 'Бесплатно', 4, true, 'На сайте вместо цены будет «Бесплатно». Ноль в цене этого не делает.'],
  ['price', 'Цена', 4, true, 'Пустая цена у платного проведения на сайте — «Цена уточняется». Ноль при статусе «платно» сохранить нельзя: укажите цену или оставьте поле пустым.'],
  ['oldPrice', 'Прежняя цена', 4, true, 'Сайт прежнюю цену не показывает. Ноль не рисует зачёркнутую цену. Сейчас у проведений здесь только ноль или пусто.'],
  ['duration', 'Продолжительность', 6, true, 'Оставьте пустым, чтобы использовать продолжительность семинара. Если пусто и значение семинара тоже не задано, на сайте будет «Продолжительность не задана».'],
  ['registrationFormLink', 'Ссылка на регистрацию на семинар', 12, true, 'Адрес кнопки «Записаться» в расписании и на странице семинара. Обязательна для публикации. Без ссылки кнопка в расписании скрыта, а на странице семинара ведёт в расписание.'],
  ['description', 'Описание', 12, true, 'На сайт не выводится. Текст для посетителя пишите в «Примечание».'],
  ['additionalText', 'Примечание', 12, true, 'Текст на карточке расписания. Время начала укажите в отдельном поле, не в примечании.'],
];

const PROGRAM_FIELDS = [
  ['name', 'Название', 6, true, ''],
  ['slug', 'Адрес', 6, false, 'Создаётся из названия. Уже заданный адрес сам не меняется.'],
  ['description', 'Описание', 12, true, ''],
  ['image', 'Изображение', 6, true, ''],
  ['institute', 'Институт', 6, true, ''],
  ['seminars', 'Семинары', 12, true, ''],
  ['seo', 'SEO', 12, true, ''],
  ['order', 'Порядок', 4, true, ''],
  ['is_article_category', 'Категория статей', 6, true, ''],
];

const ARTICLE_FIELD_LABELS = [
  ['title', 'Заголовок', 'Заголовок статьи.'],
  ['slug', 'Адрес страницы', 'Формируется из заголовка при первом сохранении. После сохранения адрес не меняется.'],
  ['body', 'Текст статьи', 'Основной текст статьи на странице.'],
  ['image', 'Изображение', 'Показывается в шапке статьи и карточках каталога.'],
  ['published_date', 'Дата публикации', 'Выберите календарный день по Москве. Новая статья без даты получит день первой публикации; если очистить уже сохранённую дату, останется прежний день.'],
  ['legacy_id', 'Старый идентификатор', ''],
  ['seo', 'SEO', 'Можно не заполнять: сайт возьмёт заголовок из названия статьи, а описание — из её текста после очистки. Если SEO-описание не заполнено и после очистки текста не останется, обновление сайта не состоится; запись в CMS останется опубликованной.'],
  ['categories', 'Категории', ''],
];

const TEACHER_FIELD_LABELS = [
  ['name', 'Имя преподавателя или автора', 'Имя, которое показывается в карточке специалиста.'],
  ['slug', 'Адрес карточки', 'Создаётся из имени и сохраняется как постоянный адрес.'],
  ['trait', 'Тип карточки', 'Определяет, показывается ли карточка в списке преподавателей или авторов методических материалов.'],
  ['order', 'Порядок', 'Меньшее число поднимает карточку выше в списке; пустое значение оставляет её в конце.'],
  ['institute', 'Институт', 'Институт, к которому относится карточка.'],
  ['photo', 'Фотографии', 'Изображения для карточки специалиста.'],
  ['bio', 'Биография', 'Текст карточки. Используйте форматирование редактора без HTML.'],
  ['hidden_from_listings', 'Скрыть из списков', 'Скрывает опубликованную карточку из публичных списков. Прямая ссылка продолжит открываться; существующие назначения сохраняются.'],
];

const PAGE_FIELD_LABELS = [
  ['organization_sections', 'Разделы страницы', 'Добавляйте разделы и задавайте порядок. Черновик попадёт на сайт после публикации страницы и отдельного обновления сайта.'],
  ['privacy_previous_edition', 'Предыдущая редакция политики', 'Выберите ранее опубликованный документ. Ссылка отображается только при включённом поле ниже.'],
  ['show_privacy_previous_edition', 'Показывать ссылку на прежнюю редакцию', 'Снимите отметку, чтобы убрать ссылку, не меняя основной текст политики.'],
  ['seller_name', 'Продавец: имя или наименование', 'Общие реквизиты продавца для страниц книг и сотрудничества.'],
  ['seller_inn', 'Продавец: ИНН', 'Укажите ИНН без лишнего текста.'],
  ['seller_ogrnip', 'Продавец: ОГРНИП', 'Укажите ОГРНИП без лишнего текста.'],
];

// The approved migration carries this source flag as data without adding editor UI.
const HIDDEN = new Set(['name', 'admin_label', 'legacy_id', 'isEventCollection']);

function labelOf(fields, name, fallback) {
  const found = fields.find((field) => field[0] === name);
  return found ? found[1] : fallback;
}

const HIDDEN_LABELS = {
  name: 'Служебное имя',
  admin_label: 'Когда и где',
  legacy_id: 'Старый идентификатор',
  teachers: 'Преподаватели проведения',
  isEventCollection: 'Исходный флаг коллекции',
};

function overlay(configuration, fields, settings, list, hidden) {
  const metadatas = { ...configuration.metadatas };
  for (const [name, label, , editable, description] of fields) {
    const current = metadatas[name] ?? { edit: {}, list: {} };
    metadatas[name] = {
      ...current,
      edit: {
        ...current.edit,
        label,
        description,
        visible: true,
        editable,
      },
      list: {
        ...current.list,
        label,
      },
    };
  }
  if (metadatas.schedule_entries?.edit) {
    metadatas.schedule_entries = {
      ...metadatas.schedule_entries,
      edit: { ...metadatas.schedule_entries.edit, mainField: 'admin_label' },
    };
  }
  if (metadatas.course_group?.edit) {
    metadatas.course_group = {
      ...metadatas.course_group,
      edit: { ...metadatas.course_group.edit, mainField: 'editor_label' },
    };
  }
  for (const name of hidden) {
    if (!metadatas[name]) continue;
    const label = HIDDEN_LABELS[name] ?? labelOf(fields, name, name);
    metadatas[name] = {
      ...metadatas[name],
      edit: {
        ...metadatas[name].edit,
        label,
        visible: false,
        editable: false,
      },
      list: {
        ...metadatas[name].list,
        label,
      },
    };
  }
  const visible = fields.filter((field) => !hidden.has(field[0]));
  return {
    settings: { ...configuration.settings, ...settings },
    metadatas,
    layouts: {
      ...configuration.layouts,
      list,
      edit: visible.map(([name, , size]) => [{ name, size }]),
    },
  };
}

async function applyOne(strapi, uid, fields, settings, list, hidden) {
  const contentTypes = strapi.plugin('content-manager').service('content-types');
  const contentType = strapi.contentType(uid);
  const current = await contentTypes.findConfiguration(contentType);
  const next = overlay(current, fields, settings, list, hidden);
  await contentTypes.updateConfiguration(contentType, next);
}

async function applyArticleFieldLabels(strapi) {
  const contentTypes = strapi.plugin('content-manager').service('content-types');
  const contentType = strapi.contentType('api::article.article');
  const current = await contentTypes.findConfiguration(contentType);
  const metadatas = { ...current.metadatas };

  for (const [name, label, description] of ARTICLE_FIELD_LABELS) {
    const existing = metadatas[name] ?? { edit: {}, list: {} };
    metadatas[name] = {
      ...existing,
      edit: { ...existing.edit, label, ...(description ? { description } : {}) },
      list: { ...existing.list, label },
    };
  }

  metadatas.slug = {
    ...(metadatas.slug ?? { edit: {}, list: {} }),
    edit: { ...(metadatas.slug?.edit ?? {}), editable: false },
  };

  // Синхронизация подписей не должна менять сохранённый порядок, настройки
  // или видимость/редактируемость полей статьи.
  await contentTypes.updateConfiguration(contentType, { ...current, metadatas });
}

async function applyFieldLabels(strapi, uid, fields) {
  const contentTypes = strapi.plugin('content-manager').service('content-types');
  const contentType = strapi.contentType(uid);
  const current = await contentTypes.findConfiguration(contentType);
  const metadatas = { ...current.metadatas };

  for (const [name, label, description] of fields) {
    const existing = metadatas[name] ?? { edit: {}, list: {} };
    metadatas[name] = {
      ...existing,
      edit: { ...existing.edit, label, description },
      list: { ...existing.list, label },
    };
  }

  // Only metadata is changed: custom layouts, field visibility/editability and other rights persist.
  await contentTypes.updateConfiguration(contentType, { ...current, metadatas });
}

export async function applyEditorForms(strapi) {
  await applyOne(
    strapi,
    SEMINAR_UID,
    SEMINAR_FIELDS,
    {
      mainField: 'name',
      defaultSortBy: 'name',
      defaultSortOrder: 'ASC',
    },
    ['name', 'slug'],
    new Set(['legacy_id', 'content_format', 'content_section_anchors']),
  );
  await applyOne(
    strapi,
    SCHEDULE_ENTRY_UID,
    ENTRY_FIELDS,
    {
      mainField: 'admin_label',
      defaultSortBy: 'startAt',
      defaultSortOrder: 'ASC',
    },
    ['admin_label', 'city', 'entry_status', 'startAt'],
    HIDDEN,
  );
  await applyOne(
    strapi,
    'api::course-group.course-group',
    PROGRAM_FIELDS,
    {
      mainField: 'editor_label',
      defaultSortBy: 'name',
      defaultSortOrder: 'ASC',
    },
    ['editor_label', 'name'],
    new Set(['editor_label', 'legacy_id']),
  );
  await applyInstituteProgramField(strapi);
  await applyArticleFieldLabels(strapi);
  await applyFieldLabels(strapi, 'api::teacher.teacher', TEACHER_FIELD_LABELS);
  await applyFieldLabels(strapi, 'api::page.page', PAGE_FIELD_LABELS);
}

async function applyInstituteProgramField(strapi) {
  const contentTypes = strapi.plugin('content-manager').service('content-types');
  const contentType = strapi.contentType('api::institute.institute');
  const current = await contentTypes.findConfiguration(contentType);
  const groups = current.metadatas.course_groups ?? { edit: {}, list: {} };
  current.metadatas.course_groups = {
    ...groups,
    edit: { ...groups.edit, label: 'Программы', mainField: 'editor_label' },
    list: { ...groups.list, label: 'Программы' },
  };
  await contentTypes.updateConfiguration(contentType, current);
}
