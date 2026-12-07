import { describe, expect, it } from 'vitest';
import { lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writePrivateAtomic } from '../../payments/src/atomic-file.js';

describe('атомарная запись состояния платежей', () => {
  it('при ошибке rename сохраняет назначение и удаляет свой временный файл', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ikpk-payment-atomic-'));
    try {
      const destination = join(directory, 'state.json');
      mkdirSync(destination);
      writeFileSync(join(destination, 'sentinel'), 'existing data');

      expect(() => writePrivateAtomic(destination, 'replacement')).toThrow();
      expect(readFileSync(join(destination, 'sentinel'), 'utf8')).toBe('existing data');
      expect(readdirSync(directory)).toEqual(['state.json']);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('сохраняет существующий symlink и атомарно обновляет его backing file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ikpk-payment-alias-'));
    try {
      const backing = join(directory, 'backing.json');
      const alias = join(directory, 'state.json');
      writeFileSync(backing, 'old data', { mode: 0o644 });
      symlinkSync(backing, alias);

      writePrivateAtomic(alias, 'new data');

      expect(lstatSync(alias).isSymbolicLink()).toBe(true);
      expect(readFileSync(backing, 'utf8')).toBe('new data');
      expect(statSync(backing).mode & 0o777).toBe(0o600);
      expect(readdirSync(directory).sort()).toEqual(['backing.json', 'state.json']);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
