import { afterEach, expect, it, vi } from 'vitest';
import type { TextBox } from '../types';
import { pinIssuedFonts } from './issued-fonts';
import { issuedLayout, readPinnedFont } from './font-face';

afterEach(() => vi.unstubAllGlobals());

it('pins only used named faces, and verifies subsequent downloads against the issued bytes', async () => {
  const boxes = [{ field:'Name',fontFamily:'Fixture Serif',fontWeight:700 }, {field:'Title',fontFamily:'sans-serif'}] as TextBox[];
  const url = 'https://fonts.gstatic.com/s/fixture/v1/bold.ttf';
  const fetchFont = vi.fn<typeof fetch>(async input => String(input) === url ? new Response('fixture font bytes') :
    new Response(`@font-face {font-weight:700; font-style:normal;src:url(${url});}`));
  vi.stubGlobal('fetch', fetchFont);
  const fontAssets = await pinIssuedFonts({ boxes });
  expect(fetchFont).toHaveBeenCalledTimes(2);
  const layout = issuedLayout({ imageData:'',width:1,height:1,layoutConfig:{boxes},fontAssets });
  expect(layout.boxes[0].fontAsset?.url).toBe(url);
  expect(layout.boxes[1].fontAsset).toBeUndefined();
  await expect(readPinnedFont(layout.boxes[0].fontAsset!,async () => new Response('changed'))).rejects.toThrow('changed');
});
