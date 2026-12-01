import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlForEditorValue, htmlToText, textToHtml } from './organization-page-markdown';

test('editing organization introduction preserves safe linked ministry images', () => {
  const intro = '<p>Ниже представлена информация.</p><p><a href="https://edu.gov.ru/"><img src="/media/legacy/educationMinistryIcon.png" alt="Министерство просвещения"></a> <a href="https://minobrnauki.gov.ru/"><img src="/media/legacy/scienceEducationMinistryIcon.png" alt="Минобрнауки"></a></p>';
  const imageOptions = { preserveOrganizationImages: true };
  const edited = htmlToText(intro, imageOptions).replace('Ниже представлена', 'На этой странице представлена');

  assert.match(edited, /На этой странице представлена/);
  assert.equal((intro.match(/<img\b/g) ?? []).length, 2);
  const rebuilt = htmlForEditorValue(edited, intro, imageOptions);
  assert.ok(rebuilt);
  assert.equal((rebuilt.match(/<img\b/g) ?? []).length, 2);
  assert.match(rebuilt, /<a href="https:\/\/edu\.gov\.ru\/"[^>]*><img src="\/media\/legacy\/educationMinistryIcon\.png" alt="Министерство просвещения" loading="lazy" decoding="async"><\/a>/);
  assert.match(rebuilt, /<a href="https:\/\/minobrnauki\.gov\.ru\/"[^>]*><img src="\/media\/legacy\/scienceEducationMinistryIcon\.png" alt="Минобрнауки" loading="lazy" decoding="async"><\/a>/);
});

test('organization editor admits only local image paths with image suffixes', () => {
  const imageOptions = { preserveOrganizationImages: true };
  assert.equal(textToHtml('![Файл](/media/file.pdf)', imageOptions), null);
  assert.equal(textToHtml('![Другой PNG](/media/other.png)', imageOptions), null);
  assert.equal(textToHtml('![Внешнее](https://example.org/file.png)', imageOptions), null);
  assert.equal(textToHtml('![Обход](/media/../file.png)', imageOptions), null);
  assert.equal(textToHtml('![Derivative](/media/_w/640/file.png)', imageOptions), null);
  assert.equal(textToHtml('<img src="/media/image.png">'), '<p>&lt;img src=&quot;/media/image.png&quot;&gt;</p>');
});

test('image rendering cannot inject HTML through Markdown text, links, or encoded alt text', () => {
  const placeholderUrl = textToHtml('[Ссылка](https://example.org/IKPKIMAGEPLACEHOLDER0END)');
  assert.equal(placeholderUrl, '<p><a href="https://example.org/IKPKIMAGEPLACEHOLDER0END" rel="noopener noreferrer">Ссылка</a></p>');
  assert.doesNotMatch(placeholderUrl ?? '', /<img\b/);

  const imageOptions = { preserveOrganizationImages: true };
  const mixedLine = textToHtml('Текст [ссылка](https://example.org) ![значок](/media/legacy/educationMinistryIcon.png)', imageOptions);
  assert.equal(mixedLine, '<p>Текст <a href="https://example.org" rel="noopener noreferrer">ссылка</a> <img src="/media/legacy/educationMinistryIcon.png" alt="значок" loading="lazy" decoding="async"></p>');

  const formattedText = textToHtml('**важная [ссылка](https://example.org)** ![значок](/media/legacy/educationMinistryIcon.png)', imageOptions);
  assert.match(formattedText ?? '', /<strong>важная <a href="https:\/\/example\.org" rel="noopener noreferrer">ссылка<\/a><\/strong>/);

  const legacyImage = '<img src="/media/legacy/educationMinistryIcon.png" alt="A &amp;lt;script&amp;gt;">';
  assert.equal(htmlToText(legacyImage), '', 'other editor fields keep their existing plain-text projection');
  const editedImage = textToHtml(htmlToText(legacyImage, imageOptions), imageOptions);
  assert.equal(editedImage, '<p><img src="/media/legacy/educationMinistryIcon.png" alt="A &lt;script&gt;" loading="lazy" decoding="async"></p>');
  assert.doesNotMatch(editedImage ?? '', /<script\b/i);
});
