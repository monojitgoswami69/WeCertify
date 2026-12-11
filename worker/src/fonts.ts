import { GlobalFonts } from '@napi-rs/canvas';
import { boundedBody } from '../../src/lib/bounded-body.js';
import {
  faceLabel,
  fontFacesFromStylesheet,
  googleFontStylesheetUrl,
  isGenericFontFamily,
  normalizeFontRequests,
  pickStylesheetFace,
  workerFaceFamily,
  type RequestedFontFace,
} from '../../src/lib/font-face.js';
import type { WorkerLogger } from './logger.js';

const FONT_FETCH_TIMEOUT_MS = 8_000;
const MAX_FONT_BYTES = 12 * 1024 * 1024;

// Non-WOFF2 User-Agent intentionally asks Google Fonts for TrueType (.ttf),
// which Skia / GlobalFonts.register loads natively without needing WOFF2 decompression.
const TTF_REQUEST_HEADERS = {
  'User-Agent': 'WeCertify-Worker/1.0',
};

const registeredFamilies = new Set<string>();
const inFlightFamilies = new Map<string, Promise<void>>();

export class WorkerFontUnavailableError extends Error {
  constructor(families: string[]) {
    super(`Could not load the saved certificate font (${families.join(', ')}). Restore the font before retrying.`);
  }
}

export async function ensureWorkerFontsLoaded(
  families: Iterable<string | RequestedFontFace>,
  logger: WorkerLogger,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const requested = normalizeFontRequests(families).filter((face) => !isGenericFontFamily(face.family));
  const byFamily = new Map<string, RequestedFontFace[]>();
  for (const face of requested) {
    const group = byFamily.get(face.family) ?? [];
    group.push(face);
    byFamily.set(face.family, group);
  }

  const unavailable = await Promise.all(
    [...byFamily.entries()].map(async ([family, faces]) => {
      if (faces.every((face) => registeredFamilies.has(workerFaceFamily(face.family, face.weight, face.italic)))) return [];
      const pendingKey = googleFontStylesheetUrl(family, faces);
      let pending = inFlightFamilies.get(pendingKey);
      if (!pending) {
        pending = loadAndRegisterFamily(family, faces, logger, fetchImpl).finally(() => {
          inFlightFamilies.delete(pendingKey);
        });
        inFlightFamilies.set(pendingKey, pending);
      }
      await pending;
      return faces.filter((face) => !registeredFamilies.has(workerFaceFamily(face.family, face.weight, face.italic))).map(faceLabel);
    })
  );
  const missing = unavailable.flat();
  if (missing.length) throw new WorkerFontUnavailableError(missing);
}

async function loadAndRegisterFamily(
  family: string,
  faces: RequestedFontFace[],
  logger: WorkerLogger,
  fetchImpl: typeof fetch
): Promise<void> {
  let css = '';
  try {
    const res = await fetchImpl(googleFontStylesheetUrl(family, faces), {
      headers: TTF_REQUEST_HEADERS,
      signal: AbortSignal.timeout(FONT_FETCH_TIMEOUT_MS),
    });
    if (res.ok) css = await boundedBody(res, 1_000_000).text();
  } catch {
    // An unavailable font prevents issuing a visually different attachment.
  }

  if (!css) {
    logger.warn('Certificate font stylesheet unavailable', { family });
    return;
  }

  const sources = fontFacesFromStylesheet(css);
  const downloads = new Map<string, Promise<Buffer | null>>();
  let registeredCount = 0;
  for (const face of faces) {
    const source = pickStylesheetFace(sources, face.weight, face.italic);
    if (!source) continue;
    let pending = downloads.get(source.url);
    if (!pending) {
      pending = fetchImpl(source.url, { redirect: 'error', signal: AbortSignal.timeout(FONT_FETCH_TIMEOUT_MS) })
        .then(async (res) => (res.ok ? Buffer.from(await boundedBody(res, MAX_FONT_BYTES).arrayBuffer()) : null))
        .catch(() => null);
      downloads.set(source.url, pending);
    }
    const buf = await pending;
    const registeredName = workerFaceFamily(face.family, face.weight, face.italic);
    if (buf && GlobalFonts.register(buf, registeredName)) {
      registeredFamilies.add(registeredName);
      registeredCount++;
    }
  }

  if (registeredCount > 0) {
    logger.debug('Registered Google Font in Skia runtime', { family, variants: registeredCount });
  }
}
