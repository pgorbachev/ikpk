import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlForEditorValue, htmlToText, textToHtml } from './organization-page-markdown';

test('editing organization introduction preserves safe linked ministry images', () => {
  const intro = '<p>Ниже представлена информация.</p><p><a href="https://edu.gov.ru/"><img src="/media/ministry-one.webp" alt="Министерство просвещения"></a> <a href="https://obrnadzor.gov.ru/"><img src="/media/ministry-two.png" alt="Рособрнадзор"></a></p>';
  const edited = htmlToText(intro).replace('Ниже представлена', 'На этой странице представлена');

  assert.match(edited, /На этой странице представлена/);
  assert.equal((intro.match(/<img\b/g) ?? []).length, 2);
  const rebuilt = htmlForEditorValue(edited, intro);
  assert.ok(rebuilt);
  assert.equal((rebuilt.match(/<img\b/g) ?? []).length, 2);
  assert.match(rebuilt, /<a href="https:\/\/edu\.gov\.ru\/"[^>]*><img src="\/media\/ministry-one\.webp" alt="Министерство просвещения"><\/a>/);
  assert.match(rebuilt, /<a href="https:\/\/obrnadzor\.gov\.ru\/"[^>]*><img src="\/media\/ministry-two\.png" alt="Рособрнадзор"><\/a>/);
});

test('organization editor admits only local image paths with image suffixes', () => {
  assert.equal(textToHtml('![Файл](/media/file.pdf)'), null);
  assert.equal(textToHtml('![Внешнее](https://example.org/file.png)'), null);
  assert.equal(textToHtml('![Обход](/media/../file.png)'), null);
  assert.equal(textToHtml('<img src="/media/image.png">'), '<p>&lt;img src=&quot;/media/image.png&quot;&gt;</p>');
});
