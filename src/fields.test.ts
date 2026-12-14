import { expect, it } from 'vitest';
import { fieldAt } from './fields.ts';

it('keeps the interior exclusion in a BRP grass parcel clear of crop scenery', () => {
  expect(fieldAt(-15603.38, 1805.75)?.crop).toBe('grass');
  expect(fieldAt(-15667.15, 1804)).toBeUndefined();
});
