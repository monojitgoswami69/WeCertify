'use client';

import { useCallback, useEffect, useRef } from 'react';
import { Upload } from 'lucide-react';
import { extractImageDimensions, hasImageMagicBytes, isWithinImagePixelBudget, MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS, MAX_TEMPLATE_BYTES, type SupportedImageType } from '../../lib/image-validation';
import { useAppStore } from '../../store/useAppStore';

function createSampleTemplate(): Promise<{ file: File; img: HTMLImageElement; info: string }> {
  return new Promise((resolve) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1920;
    canvas.height = 1080;
    const ctx = canvas.getContext('2d')!;

    // Elegant certificate background
    const bgGrad = ctx.createLinearGradient(0, 0, 1920, 1080);
    bgGrad.addColorStop(0, '#fdfbf7');
    bgGrad.addColorStop(1, '#f4efe6');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, 1920, 1080);

    // Ornate gold/slate border
    ctx.strokeStyle = '#c79d4c';
    ctx.lineWidth = 14;
    ctx.strokeRect(36, 36, 1920 - 72, 1080 - 72);

    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 3;
    ctx.strokeRect(54, 54, 1920 - 108, 1080 - 108);

    // Certificate Header
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 54px Georgia, serif';
    ctx.textAlign = 'center';
    ctx.fillText('CERTIFICATE OF ACHIEVEMENT', 960, 220);

    ctx.font = '22px system-ui, sans-serif';
    ctx.fillStyle = '#64748b';
    ctx.fillText('THIS CERTIFICATE IS PROUDLY PRESENTED TO', 960, 310);

    // Placeholder line for Name
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(480, 520);
    ctx.lineTo(1440, 520);
    ctx.stroke();

    ctx.font = '20px system-ui, sans-serif';
    ctx.fillStyle = '#64748b';
    ctx.fillText('for exceptional performance and active participation in the event.', 960, 600);

    // Signature lines
    ctx.beginPath();
    ctx.moveTo(320, 880);
    ctx.lineTo(680, 880);
    ctx.moveTo(1240, 880);
    ctx.lineTo(1600, 880);
    ctx.stroke();

    ctx.font = '16px system-ui, sans-serif';
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('ORGANIZER SIGNATURE', 500, 915);
    ctx.fillText('VERIFIED CREDENTIAL', 1420, 915);

    canvas.toBlob((blob) => {
      if (!blob) return;
      const file = new File([blob], 'sample-certificate.png', { type: 'image/png' });
      const img = new Image();
      img.onload = () => {
        resolve({
          file,
          img,
          info: `sample-certificate.png (${img.width}×${img.height})`,
        });
      };
      img.src = canvas.toDataURL('image/png');
    }, 'image/png');
  });
}

const ALLOWED_TEMPLATE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

export function TemplateUpload() {
  const { setTemplate, setError } = useAppStore();
  const selection = useRef(0);

  const handleFile = useCallback(
    async (file: File) => {
      if (!file) return;
      const request = ++selection.current;
      const isAllowedType = file.type
        ? ALLOWED_TEMPLATE_TYPES.includes(file.type)
        : /\.(png|jpe?g|webp)$/i.test(file.name);
      if (!isAllowedType) {
        setError('Template must be a PNG, JPEG or WebP image.');
        return;
      }
      if (file.size > MAX_TEMPLATE_BYTES) {
        setError(`Template image is too large (max ${MAX_TEMPLATE_BYTES / (1024 * 1024)} MB).`);
        return;
      }

      let normalizedFile: File;
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (request !== selection.current) return;
        const formats: SupportedImageType[] = ['png', 'jpeg', 'webp'];
        const format = formats.find((type) => hasImageMagicBytes(bytes, type));
        const dimensions = format ? extractImageDimensions(bytes, format) : null;
        if (!format || !dimensions) throw new Error('Could not read this image. It may be corrupted.');
        if (!isWithinImagePixelBudget(dimensions.width, dimensions.height)) {
          throw new Error(`Template dimensions (${dimensions.width}×${dimensions.height}) exceed the safe limit of ${MAX_IMAGE_EDGE.toLocaleString()}px per side or 48MP.`);
        }
        const mime = `image/${format}`;
        normalizedFile = file.type === mime ? file : new File([file], file.name, { type: mime });
      } catch (error) {
        if (request === selection.current) {
          setError(error instanceof Error ? error.message : 'Could not read this image.');
        }
        return;
      }
      const objectUrl = URL.createObjectURL(normalizedFile);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(objectUrl);
        if (request !== selection.current) return;
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (w <= 0 || h <= 0 || w > MAX_IMAGE_EDGE || h > MAX_IMAGE_EDGE || w * h > MAX_IMAGE_PIXELS) {
          setError(
            `Template dimensions (${w}×${h}) exceed the safe limit of ${MAX_IMAGE_EDGE.toLocaleString()}px per side or 48MP.`
          );
          return;
        }
        const info = `${file.name} (${w}×${h})`;
        setError(null);
        setTemplate(normalizedFile, img, info);
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        if (request === selection.current) setError('Could not read this image. It may be corrupted.');
      };
      img.src = objectUrl;
    },
    [setTemplate, setError]
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      const file = e.dataTransfer.files[0];
      if (file) void handleFile(file);
    },
    [handleFile]
  );

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) void handleFile(file);
      e.target.value = '';
    },
    [handleFile]
  );

  const handleUseSample = useCallback(async () => {
    const request = ++selection.current;
    const { file, img, info } = await createSampleTemplate();
    if (request === selection.current) setTemplate(file, img, info);
  }, [setTemplate]);

  // Expose as an internal function on window for programmatic testing
  useEffect(() => {
    if (typeof window !== 'undefined') {
      (window as unknown as { __loadSampleTemplate?: () => Promise<void> }).__loadSampleTemplate = handleUseSample;
    }
    return () => {
      if (typeof window !== 'undefined') {
        delete (window as unknown as { __loadSampleTemplate?: () => Promise<void> }).__loadSampleTemplate;
      }
    };
  }, [handleUseSample]);

  return (
    <label
      className="flex flex-col items-center justify-center gap-3 p-6 border-2 border-dashed border-slate-300 rounded-xl cursor-pointer hover:border-primary-400 hover:bg-primary-50/20 transition-colors"
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleDrop}
    >
      <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={handleChange} />
      <Upload className="w-8 h-8 text-slate-400" />
      <div className="text-center">
        <p className="text-sm text-slate-600">
          Drag & drop or <span className="text-primary-600 font-medium">browse</span>
        </p>
        <p className="text-xs text-slate-400 mt-1">Supports JPG, PNG, WebP (max {MAX_TEMPLATE_BYTES / (1024 * 1024)} MB)</p>
      </div>
    </label>
  );
}
