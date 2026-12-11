import type { TextBox } from '../types';
import type { EventLayout } from './event-design';
import { boundedBody } from './bounded-body';
import { collectFontFaces, faceLabel, fontDigest, fontFacesFromStylesheet, fontFile, googleFontStylesheetUrl, isGenericFontFamily, pickStylesheetFace } from './font-face';

export async function pinIssuedFonts(layout: EventLayout) {
  const assets: Record<string, NonNullable<TextBox['fontAsset']>> = {};
  const boxes = layout.boxes.filter(box => box.kind === 'static' ? box.staticText?.trim() : box.field?.trim());
  const faces = collectFontFaces(boxes.map(box => ({ ...box, fontFamily: box.fontFamily || layout.defaultFont })))
    .filter(face => !isGenericFontFamily(face.family));
  if (faces.length > 32) throw new Error('A design may use at most 32 named font faces.');
  async function pin(face: typeof faces[number]) {
    const response = await fetch(googleFontStylesheetUrl(face.family, [face]), {
      headers: { 'User-Agent': 'WeCertify-Worker/1.0' }, redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    const css = response.ok ? await boundedBody(response, 1_000_000).text() : '';
    const source = pickStylesheetFace(fontFacesFromStylesheet(css).filter(file => !file.unicodeRange), face.weight, face.italic);
    if (!source) throw new Error(`Cannot freeze the certificate font ${faceLabel(face)}.`);
    assets[faceLabel(face)] = { url: source.url, sha256: await fontDigest(await fontFile(source.url)) };
  }
  for (let i = 0; i < faces.length; i += 4) await Promise.all(faces.slice(i, i + 4).map(pin));
  return assets;
}
