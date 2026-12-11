import { GlobalFonts, type FontKey } from '@napi-rs/canvas';
import { boundedBody } from '../../src/lib/bounded-body.js';
import {
  faceLabel, fontFacesFromStylesheet, fontFile, googleFontStylesheetUrl, isGenericFontFamily,
  pickStylesheetFace, readPinnedFont, workerFaceFamily, type RequestedFontFace,
} from '../../src/lib/font-face.js';

export class WorkerFontUnavailableError extends Error {
  constructor(face: RequestedFontFace) {
    super(`Could not load the saved certificate font (${faceLabel(face)}). Restore the font before retrying.`);
  }
}

/** A batch shares one registration per face; Skia releases them with the render context. */
export async function registerDesignFonts(faces: RequestedFontFace[], fetchImpl: typeof fetch) {
  const keys: FontKey[] = [];
  const release = () => { if (keys.length) GlobalFonts.removeBatch(keys.splice(0)); };
  for (const face of faces) {
    if (isGenericFontFamily(face.family)) continue;
    let bytes: ArrayBuffer;
    let alias: string;
    try {
      if (face.asset) {
        bytes = await readPinnedFont(face.asset, fetchImpl);
        alias = `WeCertify-${face.asset.sha256}`;
      } else {
        const response = await fetchImpl(googleFontStylesheetUrl(face.family, [face]), {
          headers: { 'User-Agent': 'WeCertify-Worker/1.0' }, redirect: 'error', signal: AbortSignal.timeout(8000),
        });
        const css = response.ok ? await boundedBody(response, 1_000_000).text() : '';
        const source = pickStylesheetFace(fontFacesFromStylesheet(css), face.weight, face.italic);
        if (!source) throw new Error('Missing font face');
        bytes = await fontFile(source.url, fetchImpl);
        alias = workerFaceFamily(face.family, face.weight, face.italic);
      }
      const key = GlobalFonts.register(Buffer.from(bytes), alias);
      if (!key) throw new Error('Font could not be decoded');
      keys.push(key);
    } catch {
      release();
      throw new WorkerFontUnavailableError(face);
    }
  }
  return release;
}
