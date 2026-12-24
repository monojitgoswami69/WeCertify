/**
 * Google Fonts Loader with Managed Injection & Caching
 */

import type { Font, FontCategory } from '../types';
import {
  faceLabel,
  isGenericFontFamily,
  readPinnedFont,
  fontFacesFromStylesheet,
  googleFontStylesheetUrl,
  normalizeFontRequests,
  type RequestedFontFace,
} from './font-face';

const requestedFonts = new Set<string>();
const pinnedDocumentFaces = new Map<string, Promise<FontFace>>();
const requestedFaces = new Map<string, RequestedFontFace[]>();
const mountedStylesheet = new Map<string, string>();
const fontStylesheets = new Map<string, Promise<void>>();
let cachedFonts: Font[] = [];
let fontPromise: Promise<Font[]> | null = null;

export async function initializeGoogleFonts(): Promise<Font[]> {
  if (cachedFonts.length > 0) return cachedFonts;
  if (fontPromise) return fontPromise;

  fontPromise = (async () => {
    try {
      const res = await fetch('/google-fonts.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: Font[] = await res.json();
      cachedFonts = data;
      return data;
    } catch {
      cachedFonts = CURATED_FALLBACK_FONTS;
      return CURATED_FALLBACK_FONTS;
    }
  })();

  return fontPromise;
}

export function getAllGoogleFonts(): Font[] {
  return cachedFonts.length > 0 ? cachedFonts : CURATED_FALLBACK_FONTS;
}

export function loadGoogleFont(family: string, weight = 400, italic = false): boolean {
  if (isGenericFontFamily(family)) return true;
  const [face] = normalizeFontRequests([{ family, weight, italic }]);
  if (!face) return false;
  const known = requestedFaces.get(face.family) ?? [];
  const next = known.some((item) => item.weight === face.weight && item.italic === face.italic) ? known : [...known, face];
  requestedFaces.set(face.family, next);
  if (typeof document === 'undefined') return true;

  const href = googleFontStylesheetUrl(face.family, next);
  if (mountedStylesheet.get(face.family) === href) return true;

  document.querySelector(`link[data-font="${CSS.escape(face.family)}"]`)?.remove();
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.setAttribute('data-font', face.family);
  link.href = href;
  const ready = new Promise<void>((resolve) => {
    const cleanup = () => {
      clearTimeout(timer);
      link.removeEventListener('load', settled);
      link.removeEventListener('error', failed);
    };
    const settled = () => {
      cleanup();
      resolve();
    };
    const failed = () => {
      cleanup();
      link.remove();
      if (mountedStylesheet.get(face.family) === href) mountedStylesheet.delete(face.family);
      requestedFonts.delete(face.family);
      fontStylesheets.delete(face.family);
      resolve();
    };
    const timer = setTimeout(failed, 4_000);
    link.addEventListener('load', settled);
    link.addEventListener('error', failed);
  });
  fontStylesheets.set(face.family, ready);
  mountedStylesheet.set(face.family, href);
  requestedFonts.add(face.family);
  document.head.appendChild(link);
  return true;
}

/**
 * Ensures the given font families are actually loaded into the document's
 * FontFaceSet before rendering. MUST be awaited prior to canvas drawing to
 * guarantee certificates render with the correct webfont (not a fallback).
 */
export async function ensureFontsLoaded(
  fonts: Iterable<string | RequestedFontFace>,
  samples?: ReadonlyMap<string, string>,
): Promise<string[]> {
  const faces = normalizeFontRequests(fonts).filter(face => !isGenericFontFamily(face.family));
  if (typeof document === 'undefined' || !('fonts' in document)) return faces.map(faceLabel);
  for (const face of faces) if (!face.asset) loadGoogleFont(face.family, face.weight, face.italic);

  const unavailable = await Promise.all(
    faces.map(async (face) => {
      if (face.asset) {
        const alias = `WeCertify-${face.asset.sha256}`;
        const key = faceLabel({ ...face, family: alias });
        let pending = pinnedDocumentFaces.get(key);
        if (!pending) {
          pending = readPinnedFont(face.asset).then(bytes => new FontFace(alias, bytes, { weight: String(face.weight), style: face.italic ? 'italic' : 'normal' }).load())
            .then(loaded => { document.fonts.add(loaded); return loaded; });
          pinnedDocumentFaces.set(key, pending);
        }
        try { await pending; return null; } catch { pinnedDocumentFaces.delete(key); return faceLabel(face); }
      }
      await fontStylesheets.get(face.family);
      const name = face.family.replace(/["\\\r\n]/g, '');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const loaded = await Promise.race([
          document.fonts.load(`${face.italic ? 'italic' : 'normal'} ${face.weight} 16px "${name}"`, samples?.get(face.family)),
          new Promise<FontFace[]>((resolve) => { timer = setTimeout(() => resolve([]), 4_000); }),
        ]);
        return loaded.length ? null : faceLabel(face);
      } catch {
        return faceLabel(face);
      } finally {
        clearTimeout(timer);
      }
    })
  );
  return unavailable.filter((face): face is string => face !== null);
}

export async function requireFontsLoaded(faces: RequestedFontFace[], samples?: ReadonlyMap<string, string>) {
  const missing = await ensureFontsLoaded(faces, samples);
  if (missing.length) throw new Error(`Could not load the saved certificate font (${missing.join(', ')}). Try again when the font is available.`);
}

export interface WorkerFontData {
  family: string;
  buffer: ArrayBuffer;
  weight?: string;
  style?: string;
  unicodeRange?: string;
}

const workerFontCache = new Map<string, WorkerFontData[]>();
const workerFontInFlight = new Map<string, Promise<WorkerFontData[]>>();
const FONT_FETCH_TIMEOUT_MS = 8_000;

async function fetchFamilyFontData(family: string, faces: RequestedFontFace[]): Promise<WorkerFontData[]> {
  const cacheKey = googleFontStylesheetUrl(family, faces);
  const cached = workerFontCache.get(cacheKey);
  if (cached) return cached;

  let css = '';
  const uaHeaders = {
    'User-Agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  };

  try {
    const res = await fetch(cacheKey, { headers: uaHeaders, signal: AbortSignal.timeout(FONT_FETCH_TIMEOUT_MS) });
    if (res.ok) css = await res.text();
  } catch {
    return [];
  }
  if (!css) return [];

  const sources = fontFacesFromStylesheet(css);
  const downloads = new Map<string, Promise<ArrayBuffer | null>>();
  const familyFontData: WorkerFontData[] = [];
  for (const face of faces) {
    const subsets = sources.filter(source => source.italic === face.italic && source.minWeight <= face.weight && source.maxWeight >= face.weight);
    for (const source of subsets) {
      let pending = downloads.get(source.url);
      if (!pending) {
        pending = fetch(source.url, { signal: AbortSignal.timeout(FONT_FETCH_TIMEOUT_MS) })
          .then(response => response.ok ? response.arrayBuffer() : null);
        downloads.set(source.url, pending);
      }
      const buffer = await pending;
      if (!buffer) throw new Error(`Could not load ${faceLabel(face)}.`);
      familyFontData.push({ family, buffer, weight: String(face.weight), style: face.italic ? 'italic' : 'normal', unicodeRange: source.unicodeRange });
    }
  }

  if (familyFontData.length > 0) workerFontCache.set(cacheKey, familyFontData);
  return familyFontData;
}

/**
 * Downloads font binary data (WOFF2) for the given font families so they can be transferred
 * directly into Web Worker threads (OffscreenCanvas) with zero subsequent network overhead.
 */
export async function loadFontsForWorker(fonts: Iterable<string | RequestedFontFace>): Promise<WorkerFontData[]> {
  const byFamily = new Map<string, RequestedFontFace[]>();
  const results: WorkerFontData[] = [];
  for (const face of normalizeFontRequests(fonts)) {
    if (isGenericFontFamily(face.family)) continue;
    if (face.asset) {
      results.push({ family: `WeCertify-${face.asset.sha256}`, buffer: await readPinnedFont(face.asset), weight: String(face.weight), style: face.italic ? 'italic' : 'normal' });
      continue;
    }
    const group = byFamily.get(face.family) ?? [];
    group.push(face);
    byFamily.set(face.family, group);
  }

  const pending: Promise<WorkerFontData[]>[] = [];

  for (const [family, faces] of byFamily) {
    const cacheKey = googleFontStylesheetUrl(family, faces);
    const cached = workerFontCache.get(cacheKey);
    if (cached && cached.length > 0) {
      results.push(...cached);
      continue;
    }

    let inFlight = workerFontInFlight.get(cacheKey);
    if (!inFlight) {
      inFlight = fetchFamilyFontData(family, faces)
        .catch((err) => {
          console.warn(`[FontLoader] Failed to process worker font ${family}:`, err);
          return [];
        })
        .finally(() => {
          workerFontInFlight.delete(cacheKey);
        });
      workerFontInFlight.set(cacheKey, inFlight);
    }
    pending.push(inFlight);
  }

  if (pending.length > 0) {
    const loaded = await Promise.all(pending);
    for (const chunk of loaded) {
      results.push(...chunk);
    }
  }

  return results;
}

export function isFontLoaded(family: string): boolean {
  if (!family) return false;
  return requestedFonts.has(family);
}

export function getFontFamilyCSS(family: string, category?: FontCategory): string {
  if (family && isGenericFontFamily(family)) return family;
  const fallbacks: Record<string, string> = {
    serif: 'Georgia, "Times New Roman", serif',
    'sans-serif': 'system-ui, -apple-system, sans-serif',
    display: 'system-ui, sans-serif',
    handwriting: 'cursive',
    monospace: 'ui-monospace, "Courier New", monospace',
  };
  const fallback = fallbacks[category || 'sans-serif'];
  const name = family?.replace(/['"\\\r\n]/g, '').trim();
  return name ? `"${name}", ${fallback}` : fallback;
}

export function searchFonts(query: string, fonts: Font[]): Font[] {
  if (!query.trim()) return fonts;
  const q = query.toLowerCase().trim();
  return fonts
    .filter(f => f.family.toLowerCase().includes(q) || f.category.toLowerCase().includes(q))
    .sort((a, b) => {
      const aStarts = a.family.toLowerCase().startsWith(q);
      const bStarts = b.family.toLowerCase().startsWith(q);
      if (aStarts && !bStarts) return -1;
      if (!aStarts && bStarts) return 1;
      return b.popularity - a.popularity;
    });
}

const CURATED_FALLBACK_FONTS: Font[] = [
  { family: 'Inter', category: 'sans-serif', variants: ['400', '500', '600', '700'], italicVariants: ['400', '500', '600', '700'], popularity: 5 },
  { family: 'Roboto', category: 'sans-serif', variants: ['400', '500', '700'], italicVariants: ['400', '500', '700'], popularity: 5 },
  { family: 'Open Sans', category: 'sans-serif', variants: ['400', '500', '600', '700'], italicVariants: ['400', '500', '600', '700'], popularity: 5 },
  { family: 'Lato', category: 'sans-serif', variants: ['400', '700'], italicVariants: ['400', '700'], popularity: 5 },
  { family: 'Montserrat', category: 'sans-serif', variants: ['400', '500', '600', '700'], italicVariants: ['400', '500', '600', '700'], popularity: 5 },
  { family: 'Poppins', category: 'sans-serif', variants: ['400', '500', '600', '700'], italicVariants: ['400', '500', '600', '700'], popularity: 5 },
  { family: 'Playfair Display', category: 'serif', variants: ['400', '500', '600', '700'], italicVariants: ['400', '500', '600', '700'], popularity: 5 },
  { family: 'Merriweather', category: 'serif', variants: ['400', '700'], italicVariants: ['400', '700'], popularity: 5 },
  { family: 'Dancing Script', category: 'handwriting', variants: ['400', '500', '600', '700'], italicVariants: [], popularity: 5 },
  { family: 'Bebas Neue', category: 'display', variants: ['400'], italicVariants: [], popularity: 5 },
  { family: 'Roboto Mono', category: 'monospace', variants: ['400', '500', '600', '700'], italicVariants: ['400', '500', '600', '700'], popularity: 5 },
  { family: 'Quantico', category: 'display', variants: ['400', '700'], italicVariants: ['400', '700'], popularity: 5 },
  { family: 'Jura', category: 'sans-serif', variants: ['600', '700'], italicVariants: [], popularity: 5 },
  { family: 'Quicksand', category: 'sans-serif', variants: ['600', '700'], italicVariants: [], popularity: 5 },
  { family: 'Tomorrow', category: 'sans-serif', variants: ['500', '600', '700', '800'], italicVariants: ['500', '600', '700', '800'], popularity: 5 },
  { family: 'Electrolize', category: 'sans-serif', variants: ['400'], italicVariants: [], popularity: 5 },
];
