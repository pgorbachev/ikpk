import assert from 'node:assert/strict';
import test from 'node:test';
import { organizationAnchorHistory } from './organization-page.ts';

test('section addresses stay attached to their component ids while rows reorder and titles change', () => {
  const result = organizationAnchorHistory({
    currentSections: [
      { id: 11, anchor: 'about', legacy_anchor: '4', title: 'О старом заголовке' },
      { id: 12, anchor: 'education', legacy_anchor: '2', title: 'Образование' },
    ],
    sections: [
      { id: 12, anchor: 'education', legacy_anchor: '2', title: 'Новое название' },
      { id: 11, anchor: 'about', legacy_anchor: '4', title: 'Сведения' },
    ],
    priorHistory: [],
  });
  assert.equal(result.error, undefined);
  assert.ok(result.history.includes('about'));
  assert.ok(result.history.includes('4'));
});

test('primary and legacy aliases must be unique across the full section list', () => {
  const result = organizationAnchorHistory({
    sections: [
      { anchor: 'alpha', legacy_anchor: 'old-4' },
      { anchor: 'beta', legacy_anchor: 'alpha' },
    ],
    priorHistory: [],
  });
  assert.match(result.error ?? '', /повторяется/);
});

test('new sections cannot claim historical addresses or reuse addresses left by removed sections', () => {
  const reserved = organizationAnchorHistory({
    sections: [{ anchor: 'section-4' }],
    priorHistory: [],
  });
  assert.match(reserved.error ?? '', /исторической ссылк/);

  const removed = organizationAnchorHistory({
    sections: [{ anchor: 'new-section' }],
    currentSections: [{ id: 5, anchor: 'removed-section', legacy_anchor: 'old-7' }],
    historicalSections: [{ id: 5, anchor: 'removed-section', legacy_anchor: 'old-7' }],
    priorHistory: [],
  });
  assert.equal(removed.error, undefined);
  const reused = organizationAnchorHistory({
    sections: [{ anchor: 'removed-section' }],
    currentSections: [{ id: 6, anchor: 'new-section' }],
    historicalSections: [{ id: 5, anchor: 'removed-section', legacy_anchor: 'old-7' }],
    priorHistory: removed.history,
  });
  assert.match(reused.error ?? '', /зарезервирован/);
});

test('trusted migration can seed existing historical anchors once into the registry', () => {
  const result = organizationAnchorHistory({
    sections: [{ id: 1, anchor: 'section-4', legacy_anchor: '7' }],
    priorHistory: [],
    allowHistoricalSeed: true,
  });
  assert.equal(result.error, undefined);
  assert.ok(result.history.includes('section-4'));
  assert.ok(result.history.includes('7'));
});
