import type { Font, TextBox } from '../types';
import type { IssuedEventDesign } from './event-design';
import { boundedBody } from './bounded-body';

export interface RequestedFontFace {
  family: string;
  weight: number;
  italic: boolean;
  asset?: TextBox['fontAsset'];
}

export function fontRenderFamily(box: Pick<TextBox, 'fontFamily' | 'fontAsset'>) {
  return box.fontAsset ? `WeCertify-${box.fontAsset.sha256}` : box.fontFamily;
}

export function issuedLayout(design: IssuedEventDesign) {
  const layout = design.layoutConfig;
  return { ...layout, boxes: layout.boxes.map((stored, index) => {
    const box = { ...stored, id: stored.id ?? `box-${index}`, field: stored.field ?? '',
      fontFamily: stored.fontFamily || layout.defaultFont || 'sans-serif', fontSize: stored.fontSize ?? layout.defaultFontSize ?? 28,
      fontColor: stored.fontColor ?? layout.defaultFontColor ?? '#000000' };
    const face = storedFontFace(box);
    const asset = design.fontAssets?.[faceLabel({ family: box.fontFamily, ...face })];
    return asset ? { ...box, fontAsset: asset } : box;
  }) };
}

export async function fontFile(url: string, fetchImpl: typeof fetch = fetch): Promise<ArrayBuffer> {
  if (!/^https:\/\/fonts\.gstatic\.com\/s\/[\w./%-]+$/.test(url)) throw new Error('Unrecognized certificate font resource.');
  const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error('Certificate font download failed.');
  return boundedBody(response, 12 * 1024 * 1024).arrayBuffer();
}

export async function fontDigest(bytes: ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('');
}

export async function readPinnedFont(asset: NonNullable<TextBox['fontAsset']>, fetchImpl: typeof fetch = fetch) {
  const bytes = await fontFile(asset.url, fetchImpl);
  if (await fontDigest(bytes) !== asset.sha256) throw new Error('The saved font file changed.');
  return bytes;
}

const GENERIC_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
]);

const WEIGHT_NAMES: Record<number, string> = {
  100: 'Thin',
  200: 'Extra Light',
  300: 'Light',
  400: 'Regular',
  500: 'Medium',
  600: 'Semibold',
  700: 'Bold',
  800: 'Extra Bold',
  900: 'Black',
};

export function isGenericFontFamily(family: string): boolean {
  return GENERIC_FAMILIES.has(family.trim().toLowerCase());
}

export function weightLabel(weight: number): string {
  const name = WEIGHT_NAMES[weight];
  return name ? `${name} (${weight})` : String(weight);
}

/** Missing weight is regular. Missing italic and underline stay off. */
export function storedFontFace(box: { fontWeight?: number; weight?: number; italic?: boolean; underline?: boolean }): {
  weight: number;
  italic: boolean;
  underline: boolean;
} {
  const raw = box.fontWeight ?? box.weight;
  const weight = typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw <= 900 ? raw : 400;
  return { weight, italic: box.italic === true, underline: box.underline === true };
}

export function certificateFontShorthand(
  size: number,
  familyCss: string,
  face: { weight: number; italic: boolean },
): string {
  return `${face.italic ? 'italic' : 'normal'} ${face.weight} ${size}px ${familyCss}`;
}

export function numericWeights(variants: readonly string[] | undefined): number[] {
  if (!variants) return [];
  return [...new Set(variants.map(Number).filter((weight) => Number.isInteger(weight) && weight >= 100 && weight <= 900))]
    .sort((left, right) => left - right);
}

export function nearestWeight(weights: readonly number[], requested: number): number {
  if (weights.length === 0) return requested;
  return weights.reduce((best, weight) => (Math.abs(weight - requested) < Math.abs(best - requested) ? weight : best));
}

export function workerFaceFamily(family: string, weight: number, italic: boolean): string {
  return `${family} ${weight}${italic ? ' italic' : ''}`;
}

export function faceLabel(face: { family: string; weight: number; italic: boolean }): string {
  return `${face.family} ${face.weight}${face.italic ? ' italic' : ''}`;
}

/**
 * Snap a stored face onto a catalog family. Unknown families keep the stored
 * face. A known family drops italic when that weight has no italic cut.
 */
export function constrainFace(
  box: { fontFamily?: string; fontWeight?: number; italic?: boolean },
  fonts: readonly Font[],
): { weight: number; italic: boolean } {
  const stored = storedFontFace(box);
  const font = fonts.find((item) => item.family === box.fontFamily);
  if (!font) return { weight: stored.weight, italic: stored.italic };
  const weights = numericWeights(font.variants);
  const weight = weights.length > 0 ? nearestWeight(weights, stored.weight) : stored.weight;
  if (!font.italicVariants) return { weight, italic: stored.italic };
  return { weight, italic: stored.italic && numericWeights(font.italicVariants).includes(weight) };
}

export function italicAvailable(font: Font | undefined, weight: number): boolean {
  if (!font) return false;
  return numericWeights(font.italicVariants).includes(weight);
}

function cleanFamily(family: string): string {
  return family.replace(/['"\\\r\n]/g, '').trim();
}

export function normalizeFontRequests(fonts: Iterable<string | RequestedFontFace>): RequestedFontFace[] {
  const faces: RequestedFontFace[] = [];
  const seen = new Set<string>();
  for (const item of fonts) {
    const family = cleanFamily(typeof item === 'string' ? item : item.family);
    if (!family) continue;
    const face = storedFontFace(typeof item === 'string' ? {} : item);
    const key = `${family.toLowerCase()}\0${face.weight}\0${face.italic ? 1 : 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    faces.push({ family, weight: face.weight, italic: face.italic, ...(typeof item !== 'string' && item.asset ? { asset: item.asset } : {}) });
  }
  return faces;
}

export function collectFontFaces(
  boxes: Iterable<{ fontFamily?: string; fontWeight?: number; italic?: boolean; fontAsset?: TextBox['fontAsset'] }>,
  extraFamilies: Iterable<string> = [],
): RequestedFontFace[] {
  const fromBoxes: RequestedFontFace[] = [];
  for (const box of boxes) {
    if (!box.fontFamily) continue;
    const face = storedFontFace(box);
    fromBoxes.push({ family: box.fontFamily, weight: face.weight, italic: face.italic, asset: box.fontAsset });
  }
  const faces = normalizeFontRequests(fromBoxes);
  for (const family of extraFamilies) {
    if (!family || faces.some((face) => face.family === family)) continue;
    faces.push(...normalizeFontRequests([family]));
  }
  return faces;
}

/** Google CSS2 family spec. Italic is omitted unless a requested face needs it. */
export function googleFontFamilySpec(family: string, faces: readonly { weight: number; italic: boolean }[]): string {
  const normals = [...new Set(faces.filter((face) => !face.italic).map((face) => face.weight))].sort((a, b) => a - b);
  const italics = [...new Set(faces.filter((face) => face.italic).map((face) => face.weight))].sort((a, b) => a - b);
  if (italics.length === 0) {
    const weights = normals.length > 0 ? normals : [400];
    return `${family}:wght@${weights.join(';')}`;
  }
  const tuples = [...normals.map((weight) => `0,${weight}`), ...italics.map((weight) => `1,${weight}`)];
  return `${family}:ital,wght@${tuples.join(';')}`;
}

export function googleFontStylesheetUrl(family: string, faces: readonly { weight: number; italic: boolean }[]): string {
  return `https://fonts.googleapis.com/css2?family=${encodeURIComponent(googleFontFamilySpec(family, faces))}&display=swap`;
}

export interface StylesheetFontFace {
  minWeight: number;
  maxWeight: number;
  italic: boolean;
  url: string;
  latin: boolean;
  unicodeRange?: string;
}

function weightRange(raw: string): { min: number; max: number } | null {
  const text = raw.trim().toLowerCase();
  if (text === 'normal') return { min: 400, max: 400 };
  if (text === 'bold') return { min: 700, max: 700 };
  const parts = text.split(/\s+/).map(Number).filter((weight) => Number.isInteger(weight) && weight >= 1 && weight <= 1000);
  if (parts.length === 1) return { min: parts[0], max: parts[0] };
  if (parts.length >= 2) return { min: Math.min(parts[0], parts[1]), max: Math.max(parts[0], parts[1]) };
  return null;
}

export function fontFacesFromStylesheet(css: string): StylesheetFontFace[] {
  const faces: StylesheetFontFace[] = [];
  const blockRe = /@font-face\s*\{([^}]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(css)) !== null) {
    const block = match[1];
    const url = block.match(/url\((https:[^)]+)\)/)?.[1]?.replace(/['"]/g, '').trim();
    if (!url?.startsWith('https://fonts.gstatic.com/')) continue;
    const range = weightRange(block.match(/font-weight:\s*([^;]+)/)?.[1] || '400');
    if (!range) continue;
    const style = block.match(/font-style:\s*([^;]+)/)?.[1]?.trim().toLowerCase() || 'normal';
    faces.push({
      minWeight: range.min,
      maxWeight: range.max,
      italic: style === 'italic' || style === 'oblique',
      url,
      latin: block.includes('U+0000-00FF') || !block.includes('unicode-range'),
      unicodeRange: block.match(/unicode-range:\s*([^;]+)/i)?.[1]?.trim(),
    });
  }
  return faces;
}

export function pickStylesheetFace(
  faces: readonly StylesheetFontFace[],
  weight: number,
  italic: boolean,
): StylesheetFontFace | undefined {
  const matching = faces.filter(face => face.italic === italic && weight >= face.minWeight && weight <= face.maxWeight);
  return matching.find(face => !face.unicodeRange) ?? matching.find(face => face.latin) ?? matching[0];
}
