import type { EventLayout, IssuedEventDesign } from './event-design';
import {
  isWithinImagePixelBudget,
  matchesImageDimensions,
  MAX_INLINE_TEMPLATE_BYTES,
  MAX_TEMPLATE_DATA_URL_LENGTH,
  parseImageDataUrl,
} from './image-validation';
import { isAllowedR2TemplateUrl } from './r2-storage';
import { PRESET_EMBLEMS } from './qr-renderer';
import { z } from 'zod';

const color = z.string().max(80);
const coordinate = z.number().finite();
const dimension = coordinate.positive();
const boxSchema = z.object({
  id: z.string().max(200).optional(), x: coordinate, y: coordinate, w: dimension, h: dimension,
  kind: z.enum(['field','static']).optional(), field: z.string().optional(), staticText: z.string().optional(),
  fontFamily: z.string().max(200).optional(), fontSize: dimension.max(10000).optional(), fontColor: color.optional(),
  hAlign: z.enum(['left','center','right']).optional(), vAlign: z.enum(['top','middle','bottom']).optional(),
  fontWeight: z.number().int().min(100).max(900).optional(), italic: z.boolean().optional(), underline: z.boolean().optional(),
});
const qrStyle = z.object({
  quietZone: z.boolean().optional(),
  bodyShape: z.enum(['square','rounded-connected','smooth','dots','extra-rounded','classy','classy-rounded','horizontal','vertical','diamond','star','hexagon','mosaic','leaf','rounded']).optional(),
  eyeFrameShape: z.enum(['square','rounded','extra-rounded','circle','leaf','leaf-inverted','pointed-leaf','diamond','shield']).optional(),
  eyeDotShape: z.enum(['square','dot','rounded','diamond','star','cross','leaf','ring']).optional(),
  centerShape: z.enum(['square','circle','rounded','shield','diamond']).optional(),
  patternColor: color.optional(), eyeFrameColor: color.optional(), eyeDotColor: color.optional(), backgroundColor: color.optional(), logo: z.string().optional(),
});
const zoneSchema = z.object({ id: z.string().max(200).optional(), x: coordinate, y: coordinate, size: dimension, style: qrStyle.optional() });
const imageSchema = z.object({ id: z.string().max(200).optional(), x: coordinate, y: coordinate, w: dimension, h: dimension, src: z.string(), opacity: z.number().min(0).max(1).optional() });
const layoutSchema = z.object({ boxes: z.array(boxSchema), qrZones: z.array(zoneSchema).optional(), images: z.array(imageSchema).max(30).optional(), defaultFont: z.string().max(200).optional(), defaultFontSize: dimension.optional(), defaultFontColor: color.optional() });

const MAX_LAYOUT_JSON_LENGTH = 1024 * 1024;
const MAX_PREVIEW_IMAGE_EDGE = 1400;
const MAX_PREVIEW_DATA_LENGTH = 2 * 1024 * 1024;

/**
 * Shared validator for `EventLayout` objects persisted by both `/api/templates`
 * and `/api/certificates/register`. Rejects invalid boxes, malformed QR configs,
 * oversized/unverified embedded images, and non-finite geometry.
 */
export function validateEventLayout(input: unknown): EventLayout | null {
  if (!input || JSON.stringify(input).length > MAX_LAYOUT_JSON_LENGTH) return null;
  const result = layoutSchema.safeParse(input);
  if (!result.success) return null;
  const layout = result.data;
  if (layout.boxes.some(box => box.kind !== 'static' && typeof box.field !== 'string')) return null;

  let pixels = 0;
  const logos = new Set(layout.qrZones?.map(zone => zone.style?.logo).filter((src): src is string => !!src));
  for (const src of [...(layout.images ?? []).map(image => image.src), ...logos]) {
    if (PRESET_EMBLEMS.some(p => p.svgDataUri === src)) continue;
    const dimensions = parseImageDataUrl(src)?.dimensions;
    if (!dimensions) return null;
    pixels += dimensions.width * dimensions.height;
    if (pixels > 8_000_000) return null;
  }
  return layout as EventLayout;
}

export function publicLayout(layout: EventLayout): EventLayout | null {
  const boxes = layout.boxes.flatMap(box => {
    const parsed = boxSchema.safeParse(box);
    if (!parsed.success) return [];
    const pinned = box.fontAsset;
    return [{ ...parsed.data, ...(pinned && /^https:\/\/fonts\.gstatic\.com\/s\/[\w./%-]+$/.test(pinned.url) && /^[a-f0-9]{64}$/.test(pinned.sha256)
      ? { fontAsset: { url: pinned.url, sha256: pinned.sha256 } } : {}) }];
  });
  const qrZones = (layout.qrZones ?? []).flatMap(zone => {
    const parsed = zoneSchema.safeParse(zone);
    if (!parsed.success) return [];
    const style = parsed.data.style;
    if (style?.logo && !/^data:image\/(png|jpe?g|webp|svg\+xml)[;,]/.test(style.logo)) return [];
    return [parsed.data];
  });
  const images = (layout.images ?? []).flatMap(img => {
    const parsed = imageSchema.safeParse(img);
    return parsed.success && /^data:image\/(png|jpe?g|webp);base64,/.test(parsed.data.src) ? [parsed.data] : [];
  });
  if (boxes.length !== layout.boxes.length || qrZones.length !== (layout.qrZones?.length ?? 0) || images.length !== (layout.images?.length ?? 0)) return null;
  return { boxes, qrZones, images } as EventLayout;
}

export function readIssuedDesign(input: unknown): IssuedEventDesign | null {
  if (!input || typeof input !== 'object') return null;
  const {
    imageData,
    previewImageData,
    previewWidth,
    previewHeight,
    width,
    height,
    layoutConfig,
  } = input as Partial<IssuedEventDesign>;
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !isWithinImagePixelBudget(width, height) ||
    typeof imageData !== 'string'
  ) {
    return null;
  }

  const imageIsR2 = isAllowedR2TemplateUrl(imageData, 'full');
  if (!imageIsR2) {
    if (imageData.length > MAX_TEMPLATE_DATA_URL_LENGTH) return null;
    const parsedImage = parseImageDataUrl(imageData);
    if (
      !parsedImage ||
      parsedImage.bytes.byteLength > MAX_INLINE_TEMPLATE_BYTES ||
      !matchesImageDimensions(parsedImage.dimensions, width, height)
    ) {
      return null;
    }
  }

  const validatedLayout = validateEventLayout(layoutConfig);
  if (!validatedLayout) return null;

  const hasAnyPreviewField =
    previewImageData !== undefined || previewWidth !== undefined || previewHeight !== undefined;
  if (!hasAnyPreviewField) {
    return { imageData, width, height, layoutConfig: validatedLayout };
  }

  if (
    typeof previewImageData !== 'string' ||
    typeof previewWidth !== 'number' ||
    typeof previewHeight !== 'number' ||
    !Number.isInteger(previewWidth) ||
    !Number.isInteger(previewHeight) ||
    previewWidth <= 0 ||
    previewHeight <= 0 ||
    Math.max(previewWidth, previewHeight) > MAX_PREVIEW_IMAGE_EDGE ||
    !isWithinImagePixelBudget(previewWidth, previewHeight) ||
    Math.abs(previewWidth * height - previewHeight * width) > Math.max(width, height)
  ) {
    return null;
  }

  const previewIsR2 = isAllowedR2TemplateUrl(previewImageData, 'preview');
  if (!previewIsR2) {
    if (previewImageData.length > MAX_PREVIEW_DATA_LENGTH) return null;
    const parsedPreview = parseImageDataUrl(previewImageData);
    if (!matchesImageDimensions(parsedPreview?.dimensions, previewWidth, previewHeight)) {
      return null;
    }
  }

  return {
    imageData,
    previewImageData,
    previewWidth,
    previewHeight,
    width,
    height,
    layoutConfig: validatedLayout,
  };
}
