/**
 * Application Store for WeCertify™ Next.js Workspace
 */

import { create } from 'zustand';
import { defaultCertificateFontSize } from '../lib/certificate-text';
import { cleanCsvRows, type CsvReviewMetadata } from '../lib/csv-parser';
import type {
  Font,
  CsvRow,
  ViewMode,
  EmailSettings,
  EmailProgress,
  TextBox,
  QrZone,
  ImageElement,
  ExportFormats,
} from '../types';

export type { QrZone };

const DEFAULT_EMAIL_SETTINGS: EmailSettings = {
  subject: 'Your Certificate is Ready! 🎉',
  bodyPlain: `Hi {{name}},

Congratulations on your achievement!

Please find your certificate attached to this email.

Best regards,
The Team`,
  bodyHtml: '',
  attachPdf: true,
  attachJpg: false,
  attachPng: true,
};

const DEFAULT_EMAIL_PROGRESS: EmailProgress = {
  current: 0,
  total: 0,
  currentRecipient: '',
  status: 'idle',
  errors: [],
  sent: [],
  records: [],
};

function generateElementId(prefix: 'box' | 'img' | 'qr'): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
}

const SELECTION_CLEAR = {
  activeBoxId: null as string | null,
  activeImageId: null as string | null,
  activeQrId: null as string | null,
  isPlacingQr: false,
};

const RESET_TEMPLATE_STATE = {
  ...SELECTION_CLEAR,
  boxes: [] as TextBox[],
  images: [] as ImageElement[],
  qrZones: [] as QrZone[],
  registrationEventId: null as string | null,
  issuanceStarted: false,
  isBatchRegistered: false,
  registeredCertIds: new Map<number, string>(),
  verificationOrigin: null as string | null,
  registeredAt: null as string | null,
  isBatchRegistering: false,
  batchRegistrationError: null as string | null,
  registrationDirty: false,
};

function eventUpdate(state: AppStore, eventName: string) {
  const index = state.boxes.findIndex(box => box.id === 'starter-event' && box.kind === 'static' && box.staticText === state.eventName);
  if (index < 0) return { eventName };
  const boxes = [...state.boxes];
  boxes[index] = { ...boxes[index], staticText: eventName };
  return { eventName, boxes };
}

interface AppStore {
  // Template State
  templateFile: File | null;
  templateImage: HTMLImageElement | null;
  templateInfo: string;
  setTemplate: (file: File, image: HTMLImageElement, info: string) => void;
  clearTemplate: () => void;

  // Text Boxes State
  boxes: TextBox[];
  activeBoxId: string | null;
  addBox: (box: Omit<TextBox, 'id' | 'field' | 'fontSize' | 'fontColor' | 'fontFamily' | 'hAlign' | 'vAlign'>) => void;
  updateBox: (id: string, updates: Partial<TextBox>) => void;
  deleteBox: (id: string) => void;
  setActiveBox: (id: string | null) => void;
  setBoxes: (boxes: TextBox[]) => void;

  // Static text boxes reuse the TextBox shape with kind='static'
  addStaticTextBox: (box: Omit<TextBox, 'id' | 'field' | 'fontSize' | 'fontColor' | 'fontFamily' | 'hAlign' | 'vAlign' | 'kind' | 'staticText'>) => void;

  // Decorative image elements (logos, signatures, seals)
  images: ImageElement[];
  activeImageId: string | null;
  addImage: (image: Omit<ImageElement, 'id'>) => void;
  updateImage: (id: string, updates: Partial<ImageElement>) => void;
  deleteImage: (id: string) => void;
  setActiveImage: (id: string | null) => void;
  setImages: (images: ImageElement[]) => void;

  // QR Verification Zones (supports multiple QR codes)
  qrZones: QrZone[];
  activeQrId: string | null;
  isPlacingQr: boolean;
  setIsPlacingQr: (isPlacing: boolean) => void;
  addQrZone: (x: number, y: number, size?: number) => string;
  updateQrZone: (id: string, updates: Partial<QrZone>) => void;
  deleteQrZone: (id: string) => void;
  setActiveQrId: (id: string | null) => void;
  setQrZones: (zones: QrZone[]) => void;
  clearQrZones: () => void;

  // CSV Data & Dedicated Event Name
  csvFile: File | null;
  csvHeaders: string[];
  csvData: CsvRow[];
  csvReview: CsvReviewMetadata;
  eventName: string;
  eventLabel: string;
  registrationEventId: string | null;
  issuanceStarted: boolean;
  setEventLabel: (label: string) => void;
  setEventName: (name: string) => void;
  setCsvData: (file: File, headers: string[], data: CsvRow[], review?: CsvReviewMetadata) => void;
  clearCsvData: () => void;

  // Email Column Selection
  emailColumn: string;
  nameColumn: string;
  setEmailColumn: (column: string) => void;

  // Defaults for new boxes
  defaultFont: string;
  defaultFontSize: number;
  defaultFontColor: string;
  setDefaultFont: (font: string) => void;
  setDefaultFontSize: (size: number) => void;
  setDefaultFontColor: (color: string) => void;

  // Preview & Font Hover
  previewEnabled: boolean;
  setPreviewEnabled: (enabled: boolean) => void;
  fontPreview: { boxId: string; fontFamily: string } | null;
  setFontPreview: (preview: { boxId: string; fontFamily: string } | null) => void;

  // UI State
  viewMode: ViewMode;
  error: string | null;
  sidebarWidth: number;
  setViewMode: (mode: ViewMode) => void;
  setError: (error: string | null) => void;
  setSidebarWidth: (width: number) => void;

  // Fonts
  fonts: Font[];
  setFonts: (fonts: Font[]) => void;

  // Email Mode State
  emailSettings: EmailSettings;
  emailProgress: EmailProgress;
  setEmailSettings: (settings: Partial<EmailSettings>) => void;
  setEmailProgress: (progress: Partial<EmailProgress>) => void;
  resetEmailProgress: () => void;

  // Connected Google Account State
  connectedGoogleAccount: { email: string; name?: string; picture?: string } | null;
  setConnectedGoogleAccount: (account: { email: string; name?: string; picture?: string } | null) => void;

  // Direct Certificate Export Formats
  exportFormats: ExportFormats;
  setExportFormats: (formats: Partial<ExportFormats>) => void;

  // Batch Registration State
  isBatchRegistered: boolean;
  registeredCertIds: Map<number, string>;
  verificationOrigin: string | null;
  registeredAt: string | null;
  isBatchRegistering: boolean;
  batchRegistrationError: string | null;
  registrationDirty: boolean;
  setBatchRegistered: (registered: boolean, ids?: Map<number, string>) => void;
  setIsBatchRegistering: (isRegistering: boolean) => void;
  setBatchRegistrationError: (error: string | null) => void;
  setRegistrationDirty: (dirty: boolean) => void;

  // Global Reset Actions
  reset: () => void;
  resetToDownload: () => void;
}

const initialState = {
  templateFile: null,
  templateImage: null,
  templateInfo: '',
  boxes: [] as TextBox[],
  activeBoxId: null as string | null,
  images: [] as ImageElement[],
  activeImageId: null as string | null,
  qrZones: [] as QrZone[],
  activeQrId: null as string | null,
  isPlacingQr: false,
  csvFile: null,
  csvHeaders: [] as string[],
  csvData: [] as CsvRow[],
  csvReview: { numbers: [], ignored: [] } as CsvReviewMetadata,
  eventName: '',
  eventLabel: '',
  registrationEventId: null,
  issuanceStarted: false,
  emailColumn: '',
  nameColumn: '',
  defaultFont: '',
  defaultFontSize: 60,
  defaultFontColor: '#000000',
  previewEnabled: true,
  fontPreview: null,
  viewMode: 'certificate' as ViewMode,
  sidebarWidth: 420,
  error: null,
  fonts: [] as Font[],
  exportFormats: {
    png: false,
    jpg: false,
    pdf: false,
  } as ExportFormats,
  emailSettings: DEFAULT_EMAIL_SETTINGS,
  emailProgress: DEFAULT_EMAIL_PROGRESS,
  connectedGoogleAccount: null,
  isBatchRegistered: false,
  registeredCertIds: new Map<number, string>(),
  verificationOrigin: null,
  registeredAt: null as string | null,
  isBatchRegistering: false,
  batchRegistrationError: null as string | null,
  registrationDirty: false,
};

function editLayout(update: (state: AppStore) => Partial<AppStore>) {
  return (state: AppStore) => state.issuanceStarted || state.isBatchRegistering ? state : {
    ...update(state), registrationDirty: state.isBatchRegistered || state.registrationDirty,
  };
}

export const useAppStore = create<AppStore>((set, get) => ({
  ...initialState,

  setSidebarWidth: (width) => set({ sidebarWidth: width }),

  setConnectedGoogleAccount: (account) => set({ connectedGoogleAccount: account }),

  setTemplate: (file, image, info) =>
    set({
      ...RESET_TEMPLATE_STATE,
      templateFile: file,
      templateImage: image,
      templateInfo: info,
      defaultFontSize: defaultCertificateFontSize(image.naturalWidth || image.width, image.naturalHeight || image.height),
    }),

  clearTemplate: () =>
    set({
      ...RESET_TEMPLATE_STATE,
      templateFile: null,
      templateImage: null,
      templateInfo: '',
    }),

  addBox: (boxData) => {
    const { defaultFont, defaultFontSize, defaultFontColor, csvHeaders } = get();
    const newBox: TextBox = {
      id: generateElementId('box'),
      ...boxData,
      field: csvHeaders[0] || '',
      fontSize: defaultFontSize,
      fontColor: defaultFontColor,
      fontFamily: defaultFont || 'Inter',
      hAlign: 'center',
      vAlign: 'bottom',
    };
    set(editLayout((state) => ({
      boxes: [...state.boxes, newBox],
      ...SELECTION_CLEAR,
      activeBoxId: newBox.id,
    })));
  },

  updateBox: (id, updates) =>
    set(editLayout((state) => ({
      boxes: state.boxes.map((box) => (box.id === id ? { ...box, ...updates } : box)),
    }))),

  deleteBox: (id) =>
    set(editLayout((state) => ({
      boxes: state.boxes.filter((box) => box.id !== id),
      activeBoxId: state.activeBoxId === id ? null : state.activeBoxId,
    }))),

  setActiveBox: (activeBoxId) =>
    set(() => (activeBoxId ? { ...SELECTION_CLEAR, activeBoxId } : { activeBoxId: null })),

  setBoxes: (boxes) => set(editLayout(() => ({ boxes }))),

  addStaticTextBox: (boxData) => {
    const { defaultFont, defaultFontSize, defaultFontColor } = get();
    const newBox: TextBox = {
      id: generateElementId('box'),
      ...boxData,
      field: '',
      kind: 'static',
      staticText: 'Text',
      fontSize: defaultFontSize,
      fontColor: defaultFontColor,
      fontFamily: defaultFont || 'Inter',
      hAlign: 'center',
      vAlign: 'bottom',
    };
    set(editLayout((state) => ({
      boxes: [...state.boxes, newBox],
      ...SELECTION_CLEAR,
      activeBoxId: newBox.id,
    })));
  },

  addImage: (imageData) => {
    const newImage: ImageElement = { id: generateElementId('img'), ...imageData };
    set(editLayout((state) => ({
      images: [...state.images, newImage],
      ...SELECTION_CLEAR,
      activeImageId: newImage.id,
    })));
  },

  updateImage: (id, updates) =>
    set(editLayout((state) => ({
      images: state.images.map((img) => (img.id === id ? { ...img, ...updates } : img)),
    }))),

  deleteImage: (id) =>
    set(editLayout((state) => ({
      images: state.images.filter((img) => img.id !== id),
      activeImageId: state.activeImageId === id ? null : state.activeImageId,
    }))),

  setActiveImage: (activeImageId) =>
    set(() => (activeImageId ? { ...SELECTION_CLEAR, activeImageId } : { activeImageId: null })),

  setImages: (images) => set(editLayout(() => ({ images }))),

  setIsPlacingQr: (isPlacingQr) =>
    set(() => (isPlacingQr ? { ...SELECTION_CLEAR, isPlacingQr: true } : { isPlacingQr: false })),

  addQrZone: (x, y, size) => {
    const { templateImage, qrZones } = get();
    const defaultSize =
      size ||
      (templateImage
        ? Math.round(Math.min(templateImage.width, templateImage.height) * 0.15)
        : 180);
    const id = generateElementId('qr');
    const newZone: QrZone = {
      id,
      x: Math.max(0, Math.round(x)),
      y: Math.max(0, Math.round(y)),
      size: defaultSize,
      style: {
        bodyShape: 'smooth',
        quietZone: true,
        eyeFrameShape: 'rounded',
        eyeDotShape: 'rounded',
        patternColor: '#000000',
        backgroundColor: '#ffffff',
        centerShape: 'rounded',
      },
    };
    const updated = [...qrZones, newZone];
    set(editLayout(() => ({
      qrZones: updated,
      ...SELECTION_CLEAR,
      activeQrId: id,
    })));
    return id;
  },

  updateQrZone: (id, updates) =>
    set(editLayout((state) => ({
      qrZones: state.qrZones.map((zone) =>
        zone.id === id ? { ...zone, ...updates } : zone
      ),
    }))),

  deleteQrZone: (id) =>
    set(editLayout((state) => ({
      qrZones: state.qrZones.filter((zone) => zone.id !== id),
      activeQrId: state.activeQrId === id ? null : state.activeQrId,
    }))),

  setActiveQrId: (activeQrId) =>
    set(() => (activeQrId ? { ...SELECTION_CLEAR, activeQrId } : { activeQrId: null })),

  setQrZones: (qrZones) => set(editLayout(() => ({ qrZones }))),

  clearQrZones: () =>
    set(editLayout(() => ({
      qrZones: [],
      activeQrId: null,
      isPlacingQr: false,
    }))),

  setCsvData: (file, headers, data, review) => {
    if (get().issuanceStarted || get().isBatchRegistering) return;
    const cleaned = Array.isArray(review?.numbers) && review.numbers.length === data.length
      && review.numbers.every((number, index, numbers) => Number.isSafeInteger(number) && number > (numbers[index - 1] ?? 1))
      && Array.isArray(review.ignored) ? { data, review } : cleanCsvRows(data);
    const lower = (h: string) => h.trim().toLowerCase();
    const emailCol =
      headers.find((h) => ['email', 'e-mail', 'email address'].includes(lower(h))) ||
      headers.find((h) => lower(h).includes('email')) ||
      headers.find((h) => lower(h).includes('mail')) ||
      '';

    // Prefer exact recipient-name headers; skip look-alikes such as "Filename" or "Event Name"
    const nameCol =
      headers.find((h) => ['name', 'fullname', 'recipientname', 'participantname', 'studentname', 'candidatename', 'membername'].includes(lower(h).replace(/[\s_-]/g, '')));

    set((state) => {
      const newEmailSettings = { ...state.emailSettings };
      if (
        nameCol &&
        (newEmailSettings.bodyPlain.includes('{{name}}') ||
          newEmailSettings.bodyPlain.includes('{{Name}}'))
      ) {
        if (nameCol !== 'name') {
          newEmailSettings.bodyPlain = newEmailSettings.bodyPlain.replace(
            /{{name}}/gi,
            `{{${nameCol}}}`
          );
          newEmailSettings.bodyHtml = newEmailSettings.bodyHtml.replace(
            /{{name}}/gi,
            `{{${nameCol}}}`
          );
        }
      }

      const defaultEventName = file.name
        ? file.name.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim().replace(/\b\w/g, (l) => l.toUpperCase())
        : '';

      return {
        csvFile: file,
        csvHeaders: headers,
        csvData: cleaned.data,
        csvReview: cleaned.review,
        ...eventUpdate(state, state.eventName || defaultEventName || 'General Event'),
        emailColumn: emailCol,
        nameColumn: nameCol || '',
        emailSettings: newEmailSettings,
        isBatchRegistered: false,
        registeredCertIds: new Map<number, string>(),
        verificationOrigin: null,
        registeredAt: null,
        isBatchRegistering: false,
        batchRegistrationError: null,
        registrationDirty: false,
      };
    });
  },

  setEventLabel: (eventLabel) => set(editLayout(() => ({ eventLabel }))),

  setEventName: (eventName) => set(editLayout(state => eventUpdate(state, eventName))),

  clearCsvData: () =>
    set((state) => state.issuanceStarted || state.isBatchRegistering ? state : ({
      csvFile: null,
      csvHeaders: [],
      csvData: [],
      csvReview: { numbers: [], ignored: [] },
      ...eventUpdate(state, ''),
      emailColumn: '',
      registrationEventId: null,
      isBatchRegistered: false,
      registeredCertIds: new Map<number, string>(),
      verificationOrigin: null,
      registeredAt: null,
      isBatchRegistering: false,
      batchRegistrationError: null,
      registrationDirty: false,
    })),

  setEmailColumn: (emailColumn) =>
    set((state) => state.issuanceStarted || state.isBatchRegistering ? state : ({
      emailColumn,
      registrationDirty:
        state.isBatchRegistered && emailColumn !== state.emailColumn ? true : state.registrationDirty,
    })),

  setDefaultFont: (defaultFont) => set({ defaultFont }),
  setDefaultFontSize: (defaultFontSize) => set({ defaultFontSize }),
  setDefaultFontColor: (defaultFontColor) => set({ defaultFontColor }),

  setPreviewEnabled: (previewEnabled) => set({ previewEnabled }),
  setFontPreview: (fontPreview) => set({ fontPreview }),

  setViewMode: (viewMode) => set({ viewMode }),
  setError: (error) => set({ error }),

  setFonts: (fonts) => {
    set((state) => {
      if (state.issuanceStarted || state.isBatchRegistering) return { fonts };
      // Preserve current defaultFont if valid; otherwise default to 'Inter' or first font
      const preferred =
        state.defaultFont && fonts.some((f) => f.family === state.defaultFont)
          ? state.defaultFont
          : fonts.some((f) => f.family === 'Inter')
          ? 'Inter'
          : fonts[0]?.family || 'Inter';

      return {
        fonts,
        defaultFont: preferred,
        boxes: state.boxes.map((box) =>
          !box.fontFamily ? { ...box, fontFamily: preferred } : box
        ),
      };
    });
  },

  setEmailSettings: (settings) =>
    set((state) => ({
      emailSettings: { ...state.emailSettings, ...settings, attachJpg: false },
    })),

  setEmailProgress: (progress) =>
    set((state) => ({
      emailProgress: { ...state.emailProgress, ...progress },
    })),

  resetEmailProgress: () => set({ emailProgress: DEFAULT_EMAIL_PROGRESS }),

  setExportFormats: (formats) =>
    set((state) => ({
      exportFormats: { ...state.exportFormats, ...formats },
    })),

  setBatchRegistered: (isBatchRegistered, ids) =>
    set((state) => ({
      isBatchRegistered,
      registeredCertIds: ids !== undefined ? new Map(ids) : state.registeredCertIds,
      registeredAt: isBatchRegistered ? new Date().toISOString() : null,
      registrationDirty: false,
      batchRegistrationError: null,
    })),

  setIsBatchRegistering: (isBatchRegistering) => set({ isBatchRegistering }),

  setBatchRegistrationError: (batchRegistrationError) => set({ batchRegistrationError }),

  setRegistrationDirty: (registrationDirty) => set({ registrationDirty }),

  reset: () =>
    set((state) => ({
      ...initialState,
      fonts: state.fonts.length > 0 ? state.fonts : initialState.fonts,
      sidebarWidth: state.sidebarWidth || initialState.sidebarWidth,
      connectedGoogleAccount: state.connectedGoogleAccount,
    })),

  resetToDownload: () =>
    set({
      viewMode: 'certificate',
      emailProgress: DEFAULT_EMAIL_PROGRESS,
    }),
}));
