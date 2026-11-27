import { expect, test } from 'vitest';
import { commonVersion } from '../../src/shared/protocol';

test('commonVersion: highest version in intersection, null when disjoint or od > do', () => {
  expect(commonVersion({ od: 2, do: 3 }, { od: 2, do: 2 })).toBe(2);
  expect(commonVersion({ od: 4, do: 4 }, { od: 2, do: 2 })).toBeNull();
  expect(commonVersion({ od: 3, do: 2 }, { od: 2, do: 2 })).toBeNull();
});
