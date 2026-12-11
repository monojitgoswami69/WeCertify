import type { TextBox } from '../types';
import { certificateFontShorthand, storedFontFace } from './font-face';

type TextContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const MAX_FITTING_CACHE_ENTRIES = 1024;
const fittingCaches = new WeakMap<TextContext, Map<string, number>>();

export function clearTextMeasurements(ctx: TextContext) {
  fittingCaches.delete(ctx);
}

/** Layout coordinates and font sizes are always in template pixels. */
export function defaultCertificateFontSize(width: number, height: number): number {
  return Math.max(1, Math.round(Math.min(width, height) * 0.06));
}

function fittedSize(
  ctx: TextContext,
  text: string,
  font: string,
  cap: number,
  width: number,
  height: number,
  face: { weight: number; italic: boolean }
): number {
  const maximum = Math.min(cap, height / 1.2);
  if (!(maximum > 0) || !(width > 0)) return 0;

  let cache = fittingCaches.get(ctx);
  if (!cache) {
    cache = new Map();
    fittingCaches.set(ctx, cache);
  }
  const key = `${face.italic ? 'i' : 'n'}\0${face.weight}\0${font}\0${cap}\0${width}\0${height}\0${text}`;
  const cached = cache.get(key);
  if (cached !== undefined) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }

  const fits = (size: number) => {
    ctx.font = certificateFontShorthand(size, font, face);
    return ctx.measureText(text).width <= width;
  };

  let size = maximum;
  if (!fits(maximum)) {
    let low = 0;
    let high = maximum;
    // Fractional sizes keep narrow boxes usable even on very small artwork.
    while (high - low > 0.25) {
      const candidate = (low + high) / 2;
      if (fits(candidate)) low = candidate;
      else high = candidate;
    }
    size = Math.max(Math.min(maximum, 0.25), low);
  }

  if (cache.size >= MAX_FITTING_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
  cache.set(key, size);
  return size;
}

function placeText(ctx: TextContext, text: string, box: TextBox, font: string) {
  const paddingX = Math.min(5, box.w / 8);
  const paddingBottom = Math.min(8, box.h / 8);
  const width = box.w - paddingX * 2;
  const height = box.h - paddingBottom;

  const face = storedFontFace(box);
  const size = fittedSize(ctx, text, font, box.fontSize, width, height, face);
  ctx.font = certificateFontShorthand(size, font, face);
  ctx.textAlign = box.hAlign || 'center';
  ctx.textBaseline = 'alphabetic';

  const x = box.x + (ctx.textAlign === 'left' ? paddingX
    : ctx.textAlign === 'right' ? box.w - paddingX : box.w / 2);
  const y = box.y + (box.vAlign === 'top' ? size
    : box.vAlign === 'middle' ? (box.h + size) / 2 - Math.min(2, paddingBottom) : box.h - paddingBottom);

  return { x, y, size, width };
}

export function drawCertificateText(ctx: TextContext, text: string, box: TextBox, font: string) {
  if (!text.trim() || !(box.w > 0 && box.h > 0 && box.fontSize > 0)) return;

  ctx.save();
  try {
    const { x, y, size, width } = placeText(ctx, text, box, font);
    ctx.fillStyle = box.fontColor;

    ctx.fillText(text, x, y, width);
    if (storedFontFace(box).underline) {
      const metrics = ctx.measureText(text);
      const visualWidth = width > 0 && metrics.width > width ? width : metrics.width;
      const align = ctx.textAlign;
      const start = align === 'right' || align === 'end' ? x - visualWidth
        : align === 'left' || align === 'start' ? x
        : x - visualWidth / 2;
      ctx.beginPath();
      ctx.strokeStyle = box.fontColor;
      ctx.lineWidth = Math.max(1, size / 14);
      const yLine = y + Math.max(1, size * 0.15);
      ctx.moveTo(start, yLine);
      ctx.lineTo(start + visualWidth, yLine);
      ctx.stroke();
    }
  } finally {
    ctx.restore();
  }
}

/** Measures the same fitted type, alignment and baseline used by the renderer. */
export function inspectCertificateText(ctx: TextContext, text: string, box: TextBox, font: string,
  canvasWidth: number, canvasHeight: number) {
  if (!(box.w > 0 && box.h > 0 && box.fontSize > 0)) return { status: 'overflow' as const, size: 0 };
  ctx.save();
  try {
    const { x, y, size, width } = placeText(ctx, text, box, font);
    const metrics = ctx.measureText(text);
    // fillText compresses horizontally when the fitted font still exceeds maxWidth.
    const scale = metrics.width > width && width > 0 ? width / metrics.width : 1;
    const left = x - metrics.actualBoundingBoxLeft * scale;
    const right = x + metrics.actualBoundingBoxRight * scale;
    const top = y - metrics.actualBoundingBoxAscent;
    const bottom = y + metrics.actualBoundingBoxDescent;
    const overflow = left < Math.max(0, box.x) - 0.5 || right > Math.min(canvasWidth, box.x + box.w) + 0.5
      || top < Math.max(0, box.y) - 0.5 || bottom > Math.min(canvasHeight, box.y + box.h) + 0.5;
    const status = overflow ? 'overflow' : size < box.fontSize * 0.8 || metrics.width >= width * 0.95 ? 'tight' : 'fits';
    return { status, size };
  } finally {
    ctx.restore();
  }
}
