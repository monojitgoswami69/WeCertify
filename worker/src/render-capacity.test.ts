import { expect, it } from 'vitest';
import { withRenderCapacity } from './render-capacity.js';

it('shares capacity across dispatch and sizing, including error cleanup', async () => {
  let release!: () => void;
  const active = withRenderCapacity(() => new Promise<void>(resolve => { release = resolve; }));
  expect(await withRenderCapacity(async () => 'second canvas')).toBeUndefined();
  release(); await active;
  await expect(withRenderCapacity(async () => { throw new Error('decode'); })).rejects.toThrow('decode');
  expect(await withRenderCapacity(async () => 'available')).toBe('available');
});
