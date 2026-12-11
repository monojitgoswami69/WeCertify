/**
 * TypeScript Interfaces & Types for WeCertify™ Next.js
 */

export type HorizontalAlign = 'left' | 'center' | 'right';
export type VerticalAlign = 'top' | 'middle' | 'bottom';

export interface TextBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** CSV column this box prints. Empty for static boxes. */
  field: string;
  fontSize: number;
  fontColor: string;
  fontFamily: string;
  fontAsset?: { url: string; sha256: string };
  /** CSS weight 100–900. Missing means 400. */
  fontWeight?: number;
  /** Italic cut of fontWeight. Missing means roman. */
  italic?: boolean;
  /** Drawn under the baseline. Missing means off. Available for every family. */
  underline?: boolean;
  hAlign: HorizontalAlign;
  vAlign: VerticalAlign;
  /** 'field' (default) prints the CSV column; 'static' prints fixed text. */
  kind?: 'field' | 'static';
  /** Fixed text when kind === 'static'. */
  staticText?: string;
}

/**
 * Decorative bitmap element placed on the template (logo, signature, seal).
 * Serialized into layoutConfig.images as a self-contained data URL.
 */
export interface ImageElement {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Self-contained data URL (png/jpeg/webp). */
  src: string;
  /** 0..1, defaults to 1. */
  opacity?: number;
}

export type FontCategory = 'serif' | 'sans-serif' | 'display' | 'handwriting' | 'monospace';

export interface Font {
  family: string;
  category: FontCategory;
  /** Available weights, such as "400" and "700". */
  variants: string[];
  /** Weights that have an italic cut. Missing metadata means none are known. */
  italicVariants?: string[];
  popularity: number;
}

export interface CsvRow {
  [key: string]: string;
}

export type ViewMode = 'certificate' | 'email';

export interface EmailSettings {
  subject: string;
  bodyPlain: string;
  bodyHtml: string;
  attachPdf: boolean;
  attachJpg: boolean;
  attachPng?: boolean;
}

export type PersistedMailStatus = 'pending' | 'sending' | 'accepted' | 'failed' | 'unknown';

export type MailBatchStatus =
  | 'awaiting_auth'
  | 'queued'
  | 'running'
  | 'paused_auth'
  | 'paused_rate_limit'
  | 'cancelling'
  | 'cancelled'
  | 'completed'
  | 'failed';

export type MailBatchItemStatus =
  | 'queued'
  | 'rendering'
  | 'sending'
  | 'accepted'
  | 'failed'
  | 'unknown'
  | 'skipped'
  | 'cancelled';

export type EmailDeliveryStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'skipped' | 'unconfirmed' | 'in_flight';

export interface EmailDeliveryRecord {
  rowIndex: number;
  name: string;
  email: string;
  status: EmailDeliveryStatus;
  timestamp?: string;
  error?: string;
}

export interface EmailProgress {
  current: number;
  total: number;
  currentRecipient: string;
  status: 'idle' | 'sending' | 'paused' | 'completed' | 'error';
  errors: Array<{
    rowIndex: number;
    name: string;
    email: string;
    error: string;
    failedAt?: string;
  }>;
  sent: Array<{
    rowIndex: number;
    name: string;
    email: string;
    sentAt?: string;
  }>;
  records?: EmailDeliveryRecord[];
}

export type QrBodyShape =
  | 'square'
  | 'rounded-connected'
  | 'smooth'
  | 'dots'
  | 'extra-rounded'
  | 'classy'
  | 'classy-rounded'
  | 'horizontal'
  | 'vertical'
  | 'diamond'
  | 'star'
  | 'hexagon'
  | 'mosaic'
  | 'leaf'
  | 'rounded';
export type QrEyeFrameShape =
  | 'square'
  | 'rounded'
  | 'extra-rounded'
  | 'circle'
  | 'leaf'
  | 'leaf-inverted'
  | 'pointed-leaf'
  | 'diamond'
  | 'shield';
export type QrEyeDotShape =
  | 'square'
  | 'dot'
  | 'rounded'
  | 'diamond'
  | 'star'
  | 'cross'
  | 'leaf'
  | 'ring';
export type QrCenterShape = 'square' | 'circle' | 'rounded' | 'shield' | 'diamond';

export interface QrStyleConfig {
  quietZone?: boolean;
  bodyShape?: QrBodyShape;
  eyeFrameShape?: QrEyeFrameShape;
  eyeDotShape?: QrEyeDotShape;
  patternColor?: string;
  eyeFrameColor?: string;
  eyeDotColor?: string;
  backgroundColor?: string;
  logo?: string;
  centerShape?: QrCenterShape;
}

export interface QrZone {
  id: string;
  x: number;
  y: number;
  size: number;
  style?: QrStyleConfig;
}

export type CertificateGenerationStatus = 'pending' | 'generating' | 'generated' | 'failed';

export interface CertificateGenerationRecord {
  rowIndex: number;
  name: string;
  filename: string;
  status: CertificateGenerationStatus;
  formats: string[];
  certId?: string;
  verificationUrl?: string;
  timestamp?: string;
  error?: string;
}

export interface ExportFormats {
  png: boolean;
  jpg: boolean;
  pdf: boolean;
}

