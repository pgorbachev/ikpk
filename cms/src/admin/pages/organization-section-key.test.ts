import assert from 'node:assert/strict';
import test from 'node:test';
import { nextOrganizationSectionAnchor } from './organization-section-key.ts';

test('new section keys skip removed and archived keys', () => {
  assert.equal(nextOrganizationSectionAnchor([], ['new-section-1']), 'new-section-2');
  assert.equal(nextOrganizationSectionAnchor(['new-section-2'], ['new-section-1']), 'new-section-3');
});
