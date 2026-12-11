'use client';

import { createContext } from 'react';
import type { WorkspaceDraftSession } from '../../lib/draft-autosave';
export const DraftSessionContext = createContext<WorkspaceDraftSession | null>(null);

import { useAppStore } from '../../store/useAppStore';
import { ensureCertificateIds } from '../../lib/cert-registration';
import { fetchEventDesign, fetchEventParticipants } from '../../lib/api-client';
import { decodeArtworkBlob } from '../../lib/workspace-loader';
import { imageSourceToBlob } from '../../lib/utils';
import { prepareIssuedDesign } from '../../lib/template-autosave';
import { selectRecipientName } from '../../lib/batch-review';

export function useBatchRegistration() {
  const { templateImage, csvData, isBatchRegistered, isBatchRegistering, batchRegistrationError,
    registeredCertIds, registeredAt, registrationDirty, qrZones } = useAppStore();
  const isReadyToRegister = Boolean(templateImage && csvData.length > 0);
  return {
    isBatchRegistered, isBatchRegistering, batchRegistrationError, registeredCertIds, registeredAt, registrationDirty,
    needsRegistration: qrZones.length > 0, isReadyToRegister,
    canExport: isReadyToRegister && isBatchRegistered && !registrationDirty,
  };
}

export async function registerReviewedBatch(reviewed: ReturnType<typeof useAppStore.getState>, selected: Set<number>, session: WorkspaceDraftSession) {
  const draft = useAppStore.getState();
  const { templateImage, templateFile, boxes, qrZones, images, defaultFont, defaultFontSize, defaultFontColor } = draft;
  if (draft.isBatchRegistering || draft.isBatchRegistered || !templateImage
    || draft.csvData !== reviewed.csvData || draft.csvReview !== reviewed.csvReview
    || templateImage !== reviewed.templateImage || boxes !== reviewed.boxes || images !== reviewed.images || qrZones !== reviewed.qrZones
     || draft.nameColumn !== reviewed.nameColumn || draft.emailColumn !== reviewed.emailColumn || draft.eventName !== reviewed.eventName || draft.eventLabel !== reviewed.eventLabel) {
    throw new Error('The roster or design changed. Close the review and open it again.');
  }

  const records = draft.csvData.map((row, index) => ({ rowIndex: draft.csvReview.numbers[index], row }))
    .filter(({ rowIndex }) => selected.has(rowIndex) || draft.registeredCertIds.has(rowIndex));
  const id = draft.registrationEventId ?? crypto.randomUUID();
  const applyRoster = () => {
    if (records.length !== draft.csvData.length) {
      useAppStore.setState({
        csvData: records.map(({ row }) => row),
        csvReview: { ...draft.csvReview, numbers: records.map(({ rowIndex }) => rowIndex) },
      });
    }
  };

  useAppStore.setState({ registrationEventId: id, isBatchRegistering: true, batchRegistrationError: null });
  try {
    const design = draft.issuanceStarted ? undefined : await prepareIssuedDesign({
      templateImage, templateFile, boxes, qrZones, images, defaultFont, defaultFontSize, defaultFontColor,
    }, { includePreview: true });
    await session.write({ issuanceEventId: id });
    const ids = await ensureCertificateIds({
      owner: session.owner,
      records, existingIds: draft.registeredCertIds,
      getDisplayName: (row) => selectRecipientName(row, draft.nameColumn),
      getEmail: (row) => (row[draft.emailColumn] ?? '').trim(),
      eventId: id, eventName: draft.eventName.trim() || 'General Event', label: draft.eventLabel.trim(),
      design, mailPreferences: draft.emailSettings,
      onIssued: (partialIds, verificationOrigin) => {
        if (useAppStore.getState().registrationEventId === id) {
          useAppStore.setState({ issuanceStarted: partialIds.size > 0, registeredCertIds: partialIds, verificationOrigin });
        }
      },
    });
    const [locked, roster] = await Promise.all([fetchEventDesign(id), fetchEventParticipants(id)]);
    if (!locked.design || !locked.event.designLocked) throw new Error('Could not reload the issued design. Open the event from the dashboard.');
    const byId = new Map(roster.map(recipient => [recipient.id, recipient]));
    const csvData = records.map(({ rowIndex }) => {
      const recipient = byId.get(ids.get(rowIndex)!);
      if (!recipient?.renderFields) throw new Error('Issued recipient data is unavailable. Open the event from the dashboard.');
      return { ...recipient.rowData, ...recipient.renderFields };
    });
    const artwork = await imageSourceToBlob(locked.design.imageData);
    const image = await decodeArtworkBlob(artwork);
    const current = useAppStore.getState();
    if (current.registrationEventId !== id || current.csvData !== draft.csvData || current.templateImage !== templateImage) {
      throw new Error('The workspace changed during issuance. Open the event from the dashboard to review it.');
    }
    useAppStore.setState({
      csvData, csvReview: { ...draft.csvReview, numbers: records.map(record => record.rowIndex) },
      templateImage: image, templateFile: new File([artwork], templateFile?.name ?? 'certificate', { type: artwork.type }),
      boxes: locked.design.layoutConfig.boxes, qrZones: locked.design.layoutConfig.qrZones ?? [], images: locked.design.layoutConfig.images ?? [],
    });
    current.setBatchRegistered(true, ids);
    current.setRegistrationDirty(false);
  } catch (error) {
    const current = useAppStore.getState();
    if (current.registrationEventId === id) {
      if (current.issuanceStarted && current.csvData === draft.csvData) applyRoster();
      draft.setBatchRegistrationError(error instanceof Error ? error.message : 'Could not issue certificates.');
    }
    throw error;
  } finally {
    if (useAppStore.getState().registrationEventId === id) draft.setIsBatchRegistering(false);
  }
}
