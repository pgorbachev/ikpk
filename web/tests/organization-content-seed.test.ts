import { describe, expect, it } from 'vitest';
import { buildOrganizationContentSeed } from '../scripts/lib/organization-content-seed';

describe('нормализация исходного публичного содержимого организации', () => {
  it('сохраняет вводный текст, якоря, типизированные строки и вложения без повторов в HTML', () => {
    const seed = buildOrganizationContentSeed({
      organizationHtml: `
        <head><title>Сведения для поиска</title><meta name="description" content="Описание для поиска"></head>
        <main>
          <h1>Сведения об учебной организации</h1>
          <div class="page-intro"><p>Учебная организация для взрослых.</p></div>
          <div id="1"></div>
          <details id="section-1">
            <summary>Основные сведения</summary>
            <table><tbody>
              <tr><td>Полное наименование</td><td>Учебный институт</td></tr>
              <tr><td>Лицензия</td><td>Тестовая запись в <a href="https://example.org/licenses">реестре лицензий</a></td></tr>
              <tr><td>Контактный телефон</td><td>+7 (812) 123-45-67, +7 900 234-56-78</td></tr>
            </tbody></table>
            <p>Проверить <a href="/registry">реестр</a>.</p>
          </details>
          <div id="14"></div>
          <details id="section-4">
            <summary>Правила</summary>
            <p>Контекст раздела.</p>
            <ul><li><a href="/documents/rules.pdf">Правила организации</a></li></ul>
          </details>
          <div id="16"></div>
          <details id="section-6">
            <summary>Образование</summary>
            <table><tbody>
              <tr><td>Название программы</td><td>Срок</td><td>Форма</td></tr>
              <tr><td>Одинаковая программа</td><td>72 часа</td><td>Очно-заочная</td></tr>
              <tr><td>Одинаковая программа</td><td>144 часа</td><td>Дистанционная</td></tr>
            </tbody></table>
          </details>
          <details id="section-7">
            <summary>Руководство</summary>
            <p>Текст управления.</p>
            <h2 id="pedagogical-staff-heading">Педагогический состав</h2>
            <ul><li>Преподаватель примера</li></ul>
          </details>
        </main>`,
      privacyHtml: `
        <head><title>Политика для поиска</title><meta name="description" content="Описание политики для поиска"></head>
        <main>
          <h1>Политика конфиденциальности</h1>
          <p>Редакция от 1 января 2026 года.</p>
          <p>Чат передаёт обращение получателю данных — администрации сайта.</p>
          <p>Счётчик отзывов 12345 и счётчик сайта 67890.</p>
          <p><a href="/contact">Контакты оператора</a></p>
          <p><a href="/documents/privacy-previous.pdf">Предыдущая редакция политики</a></p>
        </main>`,
    });

    expect(seed.intro).toContain('Учебная организация для взрослых');
    expect(seed).toMatchObject({
      title: 'Сведения об учебной организации',
      seo_title: 'Сведения для поиска',
      seo_description: 'Описание для поиска',
      privacy: {
        title: 'Политика конфиденциальности',
        seo_title: 'Политика для поиска',
        seo_description: 'Описание политики для поиска',
      },
    });
    expect(seed.sections.map(({ anchor, legacy_anchor, kind }) => ({ anchor, legacy_anchor, kind }))).toEqual([
      { anchor: 'section-1', legacy_anchor: '1', kind: 'basic' },
      { anchor: 'section-4', legacy_anchor: '14', kind: 'content' },
      { anchor: 'section-6', legacy_anchor: '16', kind: 'education' },
      { anchor: 'section-7', legacy_anchor: undefined, kind: 'content' },
      { anchor: 'pedagogical-staff-heading', legacy_anchor: undefined, kind: 'pedagogical_staff' },
    ]);

    expect(seed.sections[0]?.details).toMatchObject([
      { label: 'Полное наименование', value: 'Учебный институт' },
      { label: 'Лицензия', value: expect.stringContaining('https://example.org/licenses') },
      { label: 'Контактный телефон', phone_source: 'center_and_manager' },
    ]);
    expect(seed.sections[0]?.body_html).toContain('/registry');
    expect(seed.sections[1]?.documents).toEqual([
      { title: 'Правила организации', source_url: '/documents/rules.pdf' },
    ]);
    expect(seed.sections[1]?.body_html).toContain('Контекст раздела');
    expect(seed.sections[1]?.body_html).not.toContain('/documents/rules.pdf');
    expect(seed.sections[1]?.body_html).not.toContain('Правила организации');
    expect(seed.sections[2]?.programs).toEqual([
      { name: 'Одинаковая программа', duration: '72 часа', format: 'Очно-заочная' },
      { name: 'Одинаковая программа', duration: '144 часа', format: 'Дистанционная' },
    ]);
    expect(seed.sections[3]?.body_html).toContain('Текст управления');
    expect(seed.sections[4]?.title).toBe('Педагогический состав');
    expect(seed.sections[4]?.body_html).not.toContain('Преподаватель примера');

    expect(seed.privacy.body_html).toContain('Редакция от 1 января 2026 года');
    expect(seed.privacy.body_html).not.toContain('<h1>');
    expect(seed.privacy.body_html).toContain('получателю данных');
    expect(seed.privacy.body_html).toContain('12345');
    expect(seed.privacy.body_html).toContain('/contact');
    expect(seed.privacy.body_html).not.toContain('/documents/privacy-previous.pdf');
    expect(seed.privacy.previousEdition).toEqual({
      title: 'Предыдущая редакция политики',
      source_url: '/documents/privacy-previous.pdf',
    });
  });

  it('не выдумывает строки и архивную редакцию при пустой или неполной разметке', () => {
    const blank = buildOrganizationContentSeed({ organizationHtml: '', privacyHtml: '' });
    expect(blank.intro).toBe('');
    expect(blank.sections).toEqual([]);
    expect(blank.privacy.body_html).toBe('');
    expect(blank.privacy.previousEdition).toBeUndefined();

    const incomplete = buildOrganizationContentSeed({
      organizationHtml: '<details id="section-6"><summary>Образование</summary><table><tr><td>Одна ячейка</td></tr></table></details>',
      privacyHtml: '<main><h1>Политика</h1><p>Действующий текст.</p></main>',
    });
    expect(incomplete.sections).toHaveLength(1);
    expect(incomplete.sections[0]?.programs).toEqual([]);
    expect(incomplete.sections[0]?.documents).toEqual([]);
    expect(incomplete.privacy.body_html).toContain('Действующий текст');
    expect(incomplete.privacy.previousEdition).toBeUndefined();
  });
});
