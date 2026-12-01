import { describe, expect, it } from 'vitest';
import { getSellerDetailsFromPages } from '../src/lib/data';

describe('canonical seller source', () => {
  it('uses the Books record and ignores Cooperation legacy seller details', () => {
    expect(getSellerDetailsFromPages([
      {
        slug: 'knigi-i-uchebnye-materialy', seller_name: 'ИП Тучанфа В.А.',
        seller_inn: '770000000001', seller_ogrnip: '320770000000001',
      },
      {
        slug: 'sotrudnichestvo-s-nami', seller_name: 'ИП Пилявский Д.С.',
        seller_inn: '781138359556', seller_ogrnip: '324784700171664',
      },
    ])).toEqual({
      seller_name: 'ИП Тучанфа В.А.', seller_inn: '770000000001', seller_ogrnip: '320770000000001',
    });
  });

  it('rejects duplicate Books records rather than selecting one arbitrarily', () => {
    expect(() => getSellerDetailsFromPages([
      { slug: 'knigi-i-uchebnye-materialy', seller_name: 'ИП Тест', seller_inn: '770000000001', seller_ogrnip: '320770000000001' },
      { slug: 'knigi-i-uchebnye-materialy', seller_name: 'ИП Тест', seller_inn: '770000000001', seller_ogrnip: '320770000000001' },
    ])).toThrow(/неоднозначны/);
  });

  it('accepts a source-backed name when both seller identifiers are absent', () => {
    expect(getSellerDetailsFromPages([
      { slug: 'knigi-i-uchebnye-materialy', seller_name: 'ИП Тучанфа В.А.', seller_inn: null, seller_ogrnip: null },
    ])).toEqual({ seller_name: 'ИП Тучанфа В.А.', seller_inn: '', seller_ogrnip: '' });
  });
});
