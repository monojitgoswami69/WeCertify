import { expect, it } from 'vitest';
import type { Font } from '../types';
import {
  collectFontFaces,
  constrainFace,
  fontFacesFromStylesheet,
  googleFontFamilySpec,
  italicAvailable,
  pickStylesheetFace,
  storedFontFace,
  workerFaceFamily,
} from './font-face';

const playfair: Font = {
  family: 'Playfair Display',
  category: 'serif',
  variants: ['400', '700'],
  italicVariants: ['400'],
  popularity: 1,
};

const bebas: Font = {
  family: 'Bebas Neue',
  category: 'display',
  variants: ['400'],
  italicVariants: [],
  popularity: 1,
};

it('treats a missing face as regular roman', () => {
  expect(storedFontFace({})).toEqual({ weight: 400, italic: false, underline: false });
  expect(storedFontFace({ fontWeight: 700, italic: true, underline: true })).toEqual({
    weight: 700, italic: true, underline: true,
  });
});

it('requests only the weights a design uses, and italic only when a box asks for it', () => {
  expect(googleFontFamilySpec('Bebas Neue', [{ weight: 400, italic: false }])).toBe('Bebas Neue:wght@400');
  expect(googleFontFamilySpec('Playfair Display', [
    { weight: 700, italic: false },
    { weight: 400, italic: true },
  ])).toBe('Playfair Display:ital,wght@0,700;1,400');
  expect(collectFontFaces([
    { fontFamily: 'Playfair Display', fontWeight: 700 },
    { fontFamily: 'Playfair Display', fontWeight: 700, italic: true },
    { fontFamily: 'serif' },
  ], ['Inter'])).toEqual([
    { family: 'Playfair Display', weight: 700, italic: false },
    { family: 'Playfair Display', weight: 700, italic: true },
    { family: 'serif', weight: 400, italic: false },
    { family: 'Inter', weight: 400, italic: false },
  ]);
});

it('drops italic and snaps weight to a face the family actually has', () => {
  expect(constrainFace({ fontFamily: 'Bebas Neue', fontWeight: 700, italic: true }, [bebas, playfair])).toEqual({
    weight: 400, italic: false,
  });
  expect(constrainFace({ fontFamily: 'Playfair Display', italic: true }, [playfair])).toEqual({
    weight: 400, italic: true,
  });
  expect(constrainFace({ fontFamily: 'Playfair Display', fontWeight: 700, italic: true }, [playfair])).toEqual({
    weight: 700, italic: false,
  });
  expect(italicAvailable(bebas, 400)).toBe(false);
  expect(italicAvailable(playfair, 400)).toBe(true);
  expect(italicAvailable(playfair, 700)).toBe(false);
  expect(workerFaceFamily('Playfair Display', 700, true)).toBe('Playfair Display 700 italic');
});

it('picks the latin face that matches the requested weight and style', () => {
  const css = `
    @font-face { font-family: 'Playfair Display'; font-style: normal; font-weight: 700; src: url(https://fonts.gstatic.com/s/playfair/bold.ttf); unicode-range: U+0100-024F; }
    @font-face { font-family: 'Playfair Display'; font-style: normal; font-weight: 700; src: url(https://fonts.gstatic.com/s/playfair/bold-latin.ttf); unicode-range: U+0000-00FF; }
    @font-face { font-family: 'Playfair Display'; font-style: italic; font-weight: 400; src: url(https://fonts.gstatic.com/s/playfair/italic.ttf); }
  `;
  const faces = fontFacesFromStylesheet(css);
  expect(pickStylesheetFace(faces, 700, false)?.url).toBe('https://fonts.gstatic.com/s/playfair/bold-latin.ttf');
  expect(pickStylesheetFace(faces, 400, true)?.url).toBe('https://fonts.gstatic.com/s/playfair/italic.ttf');
  expect(pickStylesheetFace(faces, 400, false)).toBeUndefined();
});
