/**
 * Server-side draft workspaces (client helper).
 *
 * Debounced autosave of the editor session (layout, roster, email copy,
 * event name) to the account's draft row, plus recovery. The template
 * artwork is not stored in the draft — drafts reference it by file name and
 * the matching saved template is restored on recovery (best effort).
 */
import { apiFetch } from './api-client';
import type { TextBox, QrZone, ImageElement, EmailSettings } from '../types';
import type { CsvReviewMetadata } from './csv-parser';

export interface DraftState {
  savedAt: string;
  nameColumn?: string;
  emailColumn?: string;
  issuanceEventId?: string;
  eventName: string;
  eventLabel?: string;
  csvHeaders: string[];
  csvRows: Array<Record<string, string>>;
  csvReview?: CsvReviewMetadata;
  csvFileName: string | null;
  boxes: TextBox[];
  qrZones: QrZone[];
  images: ImageElement[];
  emailSettings: EmailSettings;
  defaultFont?: string;
  defaultFontSize?: number;
  defaultFontColor?: string;
  templateRef: { fileName: string; width: number; height: number; imageHash?: string } | null;
}

interface DraftResponse {
  revision: string | null;
  issuanceEventId: string | null;
  draft: { state: DraftState; updatedAt: string } | null;
}

export function isDraftState(value: unknown): value is DraftState {
  if (!value || typeof value !== 'object') return false;
  const draft = value as Partial<DraftState>;
  return typeof draft.savedAt === 'string'
    && Number.isFinite(Date.parse(draft.savedAt))
    && typeof draft.eventName === 'string'
    && Array.isArray(draft.csvHeaders)
    && draft.csvHeaders.every((header) => typeof header === 'string')
    && Array.isArray(draft.csvRows)
    && draft.csvRows.every((row) => row && typeof row === 'object' && !Array.isArray(row) && Object.values(row).every(v => typeof v === 'string'))
    && Array.isArray(draft.boxes)
    && draft.boxes.every(b => b && (typeof b.field === 'string' || b.kind === 'static'))
    && Array.isArray(draft.qrZones) && draft.qrZones.every(q => q && Number.isFinite(q.size))
    && Array.isArray(draft.images) && draft.images.every(i => i && typeof i.src === 'string')
    && (!draft.templateRef || typeof draft.templateRef.fileName === 'string');
}

export class WorkspaceDraftSession {
  private revision: string | null = null;
  private queue = Promise.resolve();
  constructor(readonly owner: string) {}

  async read(): Promise<DraftResponse> {
    const response = await apiFetch('/api/workspace-draft', { headers: { 'X-Certify-Account': this.owner }, cache: 'no-store' });
    if (!response.ok) throw new Error('Could not load the workspace draft.');
    const data: DraftResponse = await response.json();
    this.revision = data.revision;
    return data;
  }

  write(value: { state: Omit<DraftState, 'savedAt'> } | { issuanceEventId: string } | null) {
    const operation = this.queue.then(async () => {
      const response = await apiFetch('/api/workspace-draft', {
        method: value ? 'PUT' : 'DELETE',
        headers: { 'Content-Type': 'application/json', 'X-Certify-Account': this.owner, 'If-Match': this.revision ?? '*' },
        body: value ? JSON.stringify('state' in value ? { state: { ...value.state, savedAt: new Date().toISOString() } } : value) : undefined,
      });
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.detail || 'Could not save this workspace.');
      this.revision = (await response.json()).revision;
    });
    this.queue = operation.catch(() => {});
    return operation;
  }
}
