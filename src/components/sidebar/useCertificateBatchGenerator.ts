'use client';

import { useState, useRef, useCallback, useEffect } from 'react';
import { downloadZip } from 'client-zip';
import { useAppStore } from '../../store/useAppStore';
import {
  downloadBlob,
  downloadErrorReport,
  sanitizeFilename,
  hasFileSystemAccess,
  resolveFieldValue,
} from '../../lib/utils';
import { generateCertificate } from '../../lib/certificate-engine';
import { collectFontFaces } from '../../lib/font-face';
import { requireFontsLoaded, loadFontsForWorker, type WorkerFontData } from '../../lib/font-loader';
import { templateImageToBlob } from '../../lib/render-service';
import { buildVerifyUrlFor } from '../../lib/verification-links';
import {
  CertificateWorkerPool,
  type OutputFormat,
  type WorkerTask,
} from '../../lib/worker-pool';
import { createRafScheduler } from '../../lib/raf-scheduler';
import type { CsvRow, CertificateGenerationRecord, ExportFormats } from '../../types';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One archive entry to feed into client-zip. */
interface ZipEntry {
  name: string;
  lastModified: Date;
  input: Blob;
}

/**
 * Bounded producer/consumer queue feeding client-zip's async-iterable input.
 * Generation pushes finished certificate files; the ZIP stream (piping to a
 * File System Access writable) pulls them. Backpressure keeps only a handful
 * of entries resident, so a 2000-certificate batch never holds every blob in
 * memory at once.
 */
class BoundedZipQueue implements AsyncIterable<ZipEntry> {
  private items: ZipEntry[] = [];
  private itemWaiters: Array<(result: IteratorResult<ZipEntry>) => void> = [];
  private drainWaiters: Array<() => void> = [];
  private closed = false;

  push(entry: ZipEntry): void {
    if (this.closed) return;
    const waiter = this.itemWaiters.shift();
    if (waiter) waiter({ value: entry, done: false });
    else this.items.push(entry);
  }

  pushAll(entries: ZipEntry[]): void {
    for (const entry of entries) this.push(entry);
  }

  /** Producer waits until the buffered item count falls back under `bound`. */
  async waitForDrain(bound: number): Promise<void> {
    while (!this.closed && this.items.length > bound) {
      await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.wakeDrainWaiters();
    for (const waiter of this.itemWaiters) waiter({ value: undefined, done: true });
    this.itemWaiters = [];
  }

  next(): Promise<IteratorResult<ZipEntry>> {
    const item = this.items.shift();
    if (item) {
      this.wakeDrainWaiters();
      return Promise.resolve({ value: item, done: false });
    }
    if (this.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise<IteratorResult<ZipEntry>>((resolve) => this.itemWaiters.push(resolve));
  }

  private wakeDrainWaiters(): void {
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const resolve of waiters) resolve();
  }

  [Symbol.asyncIterator](): AsyncIterator<ZipEntry> {
    return this;
  }
}

type SaveWritable = WritableStream<Uint8Array> & { abort?: (reason?: unknown) => Promise<void> };

interface SavePickerHandle {
  createWritable: () => Promise<SaveWritable>;
}

/**
 * Opens the save picker BEFORE generation starts (so the ZIP can stream while
 * certificates render). A browser without a usable disk writer falls back to ZIP parts.
 */
async function openSavePicker(filename: string): Promise<SaveWritable | null> {
  if (!hasFileSystemAccess()) return null;
  type ShowPicker = (opts: unknown) => Promise<SavePickerHandle>;
  const picker = (window as unknown as { showSaveFilePicker?: ShowPicker }).showSaveFilePicker;
  if (!picker) return null;
  try {
    const handle = await picker({
      suggestedName: filename,
      types: [{ description: 'ZIP archive', accept: { 'application/zip': ['.zip'] } }],
    });
    return await handle.createWritable();
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    console.warn('[Streamed ZIP] picker failed, falling back to in-memory archive:', err);
    return null;
  }
}

function buildZipFilename(eventName: string | undefined): string {
  const safeEvent = eventName ? `${sanitizeFilename(eventName)}_` : '';
  return `certificates_${safeEvent}${new Date().toISOString().split('T')[0]}.zip`;
}

function certZipEntries(
  cert: { filename: string; pngBlob?: Blob; jpgBlob?: Blob; pdfBlob?: Blob },
  formats: ExportFormats,
  timestamp: Date
): ZipEntry[] {
  const entries: ZipEntry[] = [];
  if (formats.png && cert.pngBlob) {
    entries.push({ name: `png/${cert.filename}.png`, lastModified: timestamp, input: cert.pngBlob });
  }
  if (formats.jpg && cert.jpgBlob) {
    entries.push({ name: `jpg/${cert.filename}.jpg`, lastModified: timestamp, input: cert.jpgBlob });
  }
  if (formats.pdf && cert.pdfBlob) {
    entries.push({ name: `pdf/${cert.filename}.pdf`, lastModified: timestamp, input: cert.pdfBlob });
  }
  return entries;
}

export interface FailedRecord {
  rowIndex: number;
  name: string;
  row: CsvRow;
  error: string;
}

export interface GenerateLogs {
  firstGenerated: Date | null;
  lastGenerated: Date | null;
  totalElapsed: number;
}

export interface GenerateProgress {
  current: number;
  total: number;
  currentName: string;
  status: 'idle' | 'generating' | 'paused' | 'completed' | 'zipping' | 'loading-fonts';
  errors: FailedRecord[];
  generated: number;
  workerCount?: number;
  speed?: string;
}

interface GeneratedCertItem {
  rowIndex: number;
  filename: string;
  pngBlob?: Blob;
  jpgBlob?: Blob;
  pdfBlob?: Blob;
}

const DEFAULT_PROGRESS: GenerateProgress = {
  current: 0,
  total: 0,
  currentName: '',
  status: 'idle',
  errors: [],
  generated: 0,
  speed: undefined,
};

const DEFAULT_LOGS: GenerateLogs = {
  firstGenerated: null,
  lastGenerated: null,
  totalElapsed: 0,
};

export function useCertificateBatchGenerator() {
  const {
    templateImage,
    templateFile,
    csvData,
    boxes,
    qrZones,
    images,
    eventName,
    emailColumn,
    defaultFont,
    defaultFontSize,
    defaultFontColor,
    exportFormats,
    setExportFormats,
    setError,
    isBatchRegistered,
  } = useAppStore();


  const [progress, setProgress] = useState<GenerateProgress>(DEFAULT_PROGRESS);
  const [logs, setLogs] = useState<GenerateLogs>(DEFAULT_LOGS);
  const [retryQueue, setRetryQueue] = useState<FailedRecord[]>([]);
  const [generationRecords, setGenerationRecords] = useState<CertificateGenerationRecord[]>([]);
  const [zipBlob, setZipBlob] = useState<Blob | null>(null);
  const [archiveNotice, setArchiveNotice] = useState('');
  const [isReportOpen, setIsReportOpen] = useState(false);

  const pauseRef = useRef(false);
  const abortRef = useRef(false);
  // Synchronous busy flag: double-clicking Generate must not run two pools
  // over the same batch (the second run would wipe the first run's results).
  const generateInFlightRef = useRef(false);
  const [localPaused, setLocalPaused] = useState(false);
  const workerPoolRef = useRef<CertificateWorkerPool | null>(null);
  const streamController = useRef<AbortController | null>(null);

  // Accumulated successful certificates across initial run and retries
  const successfulCertsRef = useRef<Map<number, GeneratedCertItem>>(new Map());

  // Failure tracking during generation (for error logs and final report assembly)
  const failedMapRef = useRef<Map<number, { error: string; timestamp: string }>>(new Map());
  const errorsRef = useRef<FailedRecord[]>([]);

  const validBoxes = boxes.filter((b) => b.field || b.kind === 'static');
  const useQr = qrZones.length > 0;
  const isReady = Boolean(
    templateImage &&
      csvData.length > 0 &&
      (validBoxes.length > 0 || useQr) &&
      (!useQr || isBatchRegistered)
  );

  // Clean up workers on unmount
  useEffect(() => {
    return () => {
      abortRef.current = true;
      pauseRef.current = false;
      streamController.current?.abort();
      if (workerPoolRef.current) {
        workerPoolRef.current.terminate();
        workerPoolRef.current = null;
      }
    };
  }, []);

  const getFilenameBasis = useCallback(
    (row: CsvRow) => {
      for (const box of boxes) {
        const val = resolveFieldValue(box.field, row);
        if (val.trim()) {
          return val.trim();
        }
      }
      return 'Certificate';
    },
    [boxes]
  );

  /**
   * Package certificates into a streaming ZIP archive using client-zip.
   * Direct disk streaming via File System Access API avoids in-memory heap spikes.
   * Entries without blobs (already streamed to disk during generation) are skipped.
   */
  const buildZipAndDownload = useCallback(
    async (certs: GeneratedCertItem[], formats: ExportFormats) => {
      const zipFiles: ZipEntry[] = [];
      const timestamp = new Date();

      for (const cert of certs) {
        zipFiles.push(...certZipEntries(cert, formats, timestamp));
      }

      if (zipFiles.length === 0) return null;
      const zipFilename = buildZipFilename(eventName);

      const finalBlob = await downloadZip(zipFiles).blob();
      downloadBlob(finalBlob, zipFilename);
      setZipBlob(finalBlob);
      return finalBlob;
    },
    [eventName]
  );

  const generateBatch = useCallback(
    async (records: Array<{ rowIndex: number; row: CsvRow }>, isRetry: boolean = false) => {
      if (generateInFlightRef.current) return;
      if (!templateImage || records.length === 0) return;

      const activeFormatsList = [
        exportFormats.png && 'png',
        exportFormats.jpg && 'jpg',
        exportFormats.pdf && 'pdf',
      ].filter(Boolean) as OutputFormat[];

      if (activeFormatsList.length === 0) {
        setError('Please select at least one format (PNG, JPG, or PDF) to export.');
        return;
      }

      // Read registration at call time: registering does not re-create this callback
      const { isBatchRegistered, registeredCertIds, verificationOrigin, registrationDirty } = useAppStore.getState();
      if (useQr && (!isBatchRegistered || registrationDirty)) {
        setError('Batch is not registered or has changed since registration. Please register certificates to activate QR verification before generating.');
        return;
      }

      abortRef.current = false;
      pauseRef.current = false;
      generateInFlightRef.current = true;
      try {
      setLocalPaused(false);
      setError(null);
      setArchiveNotice('');
      setIsReportOpen(false);

      const startTime = Date.now();

      const activeFormatsDisplay = [
        exportFormats.png && 'PNG',
        exportFormats.jpg && 'JPG',
        exportFormats.pdf && 'PDF',
      ].filter(Boolean) as string[];

      if (!isRetry) {
        successfulCertsRef.current = new Map();
        failedMapRef.current = new Map();
        errorsRef.current = [];
        setZipBlob(null);
        setGenerationRecords([]);
      } else {
        // Clear previous failure entries for the records being retried
        for (const { rowIndex } of records) {
          failedMapRef.current.delete(rowIndex);
        }
        errorsRef.current = errorsRef.current.filter(
          (e) => !records.some((r) => r.rowIndex === e.rowIndex)
        );
      }

      // ---------------------------------------------------------------
      // Streaming ZIP sink (worker path, first run, FSA browsers): the save
      // picker opens now and finished certificates stream into the archive as
      // they render, so peak memory stays bounded regardless of batch size.
      // Retries, pool fallback and non-FSA browsers use the accumulate path.
      // ---------------------------------------------------------------
      let zipQueue: BoundedZipQueue | null = null;
      let zipWritable: SaveWritable | null = null;
      let zipPipe: Promise<void> | null = null;
      let zipStreamError: unknown = null;
      const streamAbort = new AbortController();
      streamController.current = streamAbort;
      streamAbort.signal.addEventListener('abort', () => zipQueue?.close(), { once: true });
      const streamedRowIndexes = new Set<number>();
      const streamTimestamp = new Date();
      let part = 0;
      let partBytes = 0;
      let partItems: GeneratedCertItem[] = [];
      const remember = (cert: GeneratedCertItem) => {
        successfulCertsRef.current.set(cert.rowIndex,cert);
        partItems.push(cert);
        partBytes += (cert.pngBlob?.size ?? 0) + (cert.pdfBlob?.size ?? 0) + (cert.jpgBlob?.size ?? 0);
      };
      const flushPart = async (last: boolean) => {
        if (!partItems.length || (partBytes < 64 * 1024 * 1024 && !(last && part))) return;
        const entries = partItems.flatMap(cert => certZipEntries(cert, exportFormats, streamTimestamp));
        const blob = await downloadZip(entries).blob();
        const name = buildZipFilename(eventName).replace(/\.zip$/, `_part-${++part}.zip`);
        downloadBlob(blob,name);
        for (const cert of partItems) successfulCertsRef.current.set(cert.rowIndex,{ rowIndex:cert.rowIndex,filename:cert.filename });
        partItems = [];
        partBytes = 0;
      };

      const revertStreamedRows = () => {
        // Forget rows whose blobs were already streamed so the accumulate
        // path (or a retry) regenerates them from scratch.
        for (const rowIndex of streamedRowIndexes) {
          successfulCertsRef.current.delete(rowIndex);
        }
        streamedRowIndexes.clear();
      };
      const discardStream = async () => {
        zipQueue?.close();
        streamAbort.abort();
        await zipPipe;
        zipQueue = null;
        if (zipWritable) {
          const discarded = zipWritable.abort?.('discarded');
          await discarded?.catch(() => undefined);
        }
        zipWritable = null;
        zipPipe = null;
        zipStreamError = null;
      };

      if (!isRetry && CertificateWorkerPool.isSupported()) {
        const writable = await openSavePicker(buildZipFilename(eventName));
        if (writable) {
          zipWritable = writable;
          zipQueue = new BoundedZipQueue();
          const zipResponse = downloadZip(zipQueue);
          zipPipe = (
            zipResponse.body
              ? zipResponse.body.pipeTo(writable, {signal:streamAbort.signal})
              : Promise.reject(new Error('ZIP stream unavailable'))
          ).catch((err: unknown) => {
            zipStreamError = err;
            zipQueue?.close();
          });
        }
      }

      // Step 1: Preload web fonts for both DOM and Web Workers
      setProgress({
        current: 0,
        total: records.length,
        currentName: 'Loading fonts...',
        status: 'loading-fonts',
        errors: [],
        generated: successfulCertsRef.current.size,
      });

      const fontFaces = collectFontFaces(validBoxes);

      let workerFonts: WorkerFontData[] = [];
      try {
        const [loadedWorkerFonts] = await Promise.all([
          loadFontsForWorker(fontFaces),
          requireFontsLoaded(fontFaces),
        ]);
        workerFonts = loadedWorkerFonts;
      } catch (fontErr) {
        await discardStream();
        setError(fontErr instanceof Error ? fontErr.message : 'Certificate fonts are unavailable.');
        setProgress(DEFAULT_PROGRESS);
        return;
      }

      if (!isRetry) {
        setLogs({ firstGenerated: new Date(), lastGenerated: null, totalElapsed: 0 });
      }

      // Step 2: Prepare tasks for worker pool. With QR enabled, a row without a registered
      // ID must fail loudly instead of silently producing a certificate with a blank QR.
      const rowByIndex = new Map(records.map((rec) => [rec.rowIndex, rec.row]));
      const tasks: WorkerTask[] = [];
      records.forEach(({ rowIndex, row }, i) => {
        const name = getFilenameBasis(row);
        const certId = registeredCertIds.get(rowIndex);
        if (useQr && !certId) {
          const errorMsg = 'No registered certificate ID for this row. Re-register the batch.';
          failedMapRef.current.set(rowIndex, { error: errorMsg, timestamp: new Date().toLocaleTimeString() });
          errorsRef.current.push({ rowIndex, name, row, error: errorMsg });
          return;
        }
        tasks.push({
          id: i,
          rowIndex,
          row,
          filename: `${sanitizeFilename(name)}_${rowIndex}`,
          verificationUrl: useQr && certId ? buildVerifyUrlFor(certId, verificationOrigin) : undefined,
        });
      });

      // Scheduler for lightweight progress UI updates (counters + failure logs)
      const progressScheduler = createRafScheduler<GenerateProgress>(setProgress);

      let pureGenDurationMs = 0;
      let workerExecutionSucceeded = false;

      // Step 4: Multi-Threaded Generation via Worker Pool (core - 1)
      if (CertificateWorkerPool.isSupported()) {
        const pool = new CertificateWorkerPool();
        workerPoolRef.current = pool;

        try {
          // Obtain template Blob reference (zero-copy transfer across workers)
          const templateBlob = templateImage ? await templateImageToBlob(templateImage, templateFile) : null;

          if (!templateBlob) throw new Error('Template graphic data is missing');

          const workerCount = await pool.initialize(
            templateBlob,
            templateImage.naturalWidth || templateImage.width,
            templateImage.naturalHeight || templateImage.height,
            validBoxes,
            qrZones,
            activeFormatsList,
            workerFonts,
            records.length,
            images
          );

          progressScheduler.schedule({
            current: 0,
            total: records.length,
            currentName: `Generating with ${workerCount} parallel workers...`,
            status: 'generating',
            errors: [],
            generated: successfulCertsRef.current.size,
            workerCount,
          });
          const genStartTime = performance.now();

          let totalCompleted = 0;
          const SUB_BATCH_SIZE = zipQueue ? Math.max(workerCount * 2, 8) : Math.max(1,Math.min(workerCount, Math.floor(64*1024*1024 / (templateImage.width*templateImage.height*4*activeFormatsList.length))));

          for (let chunkIdx = 0; chunkIdx < tasks.length; chunkIdx += SUB_BATCH_SIZE) {
            if (abortRef.current) break;

            while (pauseRef.current && !abortRef.current) {
              await delay(100);
            }

            if (abortRef.current) break;

            const currentSubTasks = tasks.slice(chunkIdx, chunkIdx + SUB_BATCH_SIZE);
            await pool.processChunk(currentSubTasks, (result) => {
              if (abortRef.current) return;
              totalCompleted++;
              if (result.blobs && activeFormatsList.some(format => !result.blobs?.[format])) {
                result.error = 'The renderer did not produce every requested file.';
              }
              if (result.blobs && !result.error) {
                const certItem: GeneratedCertItem = {
                  rowIndex: result.rowIndex,
                  filename: result.filename,
                  pngBlob: result.blobs.png,
                  jpgBlob: result.blobs.jpg,
                  pdfBlob: result.blobs.pdf,
                };
                if (zipQueue) {
                  // Streamed straight to disk: keep the row for the report and
                  // retry bookkeeping, but drop the blob references immediately.
                  zipQueue.pushAll(certZipEntries(certItem, exportFormats, streamTimestamp));
                  streamedRowIndexes.add(result.rowIndex);
                  successfulCertsRef.current.set(result.rowIndex, {
                    rowIndex: result.rowIndex,
                    filename: result.filename,
                  });
                } else {
                  // Store successful blob in memory - do NOT stream success log records to React state
                  remember(certItem);
                }
              } else {
                // Only track and stream failure logs
                const errorMsg = result.error || 'Generation failed';
                const rowObj = rowByIndex.get(result.rowIndex) || {};
                const timestamp = new Date().toLocaleTimeString();

                failedMapRef.current.set(result.rowIndex, {
                  error: errorMsg,
                  timestamp,
                });

                errorsRef.current.push({
                  rowIndex: result.rowIndex,
                  name: result.filename,
                  row: rowObj,
                  error: errorMsg,
                });
              }

              const elapsedSec = (performance.now() - genStartTime) / 1000;
              const speed = elapsedSec > 0.2 ? (totalCompleted / elapsedSec).toFixed(1) : undefined;

              // Stream failure logs, live generation speed, and lightweight counters; no success log records
              progressScheduler.schedule({
                current: totalCompleted,
                total: records.length,
                currentName: result.filename,
                status: pauseRef.current ? 'paused' : 'generating',
                errors: [...errorsRef.current],
                generated: successfulCertsRef.current.size,
                workerCount,
                speed,
              });
            });

            // Backpressure: let the ZIP stream drain before rendering more.
            if (zipQueue) await zipQueue.waitForDrain(SUB_BATCH_SIZE * 3);
            else await flushPart(false);
            if (zipStreamError) {
              // Disk/stream failure mid-run: regenerate everything already
              // streamed via the accumulate path instead.
              throw zipStreamError;
            }
          }

          // Finalize the streaming archive.
          if (zipQueue) {
            if (abortRef.current) {
              // Match non-streaming behavior: an aborted run leaves no archive.
              await discardStream();
              revertStreamedRows();
            } else {
              zipQueue.close();
              if (zipPipe) await zipPipe;
              if (zipStreamError) throw zipStreamError;
            }
            zipQueue = null;
            zipWritable = null;
          }

          pureGenDurationMs = performance.now() - genStartTime;
          workerExecutionSucceeded = true;
        } catch (poolErr) {
          console.warn('[Worker Pool Warning, seamlessly falling back to main thread]:', poolErr);
          // The stream may already hold some files; discard the partial archive
          // and let the main-thread fallback regenerate every pending row.
          revertStreamedRows();
          await discardStream();
        } finally {
          pool.terminate();
          workerPoolRef.current = null;
        }
      }

      if (!workerExecutionSucceeded) {
        // Fallback to main-thread rendering if Web Workers / OffscreenCanvas are unsupported or failed
        const pendingRowIndexes = new Set(tasks.map((t) => t.rowIndex));
        const remainingRecords = records.filter(
          (rec) => pendingRowIndexes.has(rec.rowIndex) && !successfulCertsRef.current.has(rec.rowIndex)
        );
        for (const rec of remainingRecords) {
          // A crashed worker may have recorded these rows as failed; the fallback gets a clean retry
          if (failedMapRef.current.delete(rec.rowIndex)) {
            errorsRef.current = errorsRef.current.filter((e) => e.rowIndex !== rec.rowIndex);
          }
        }
        const fallbackStartTime = performance.now();
        const fallbackCanvas = document.createElement('canvas');
        for (let i = 0; i < remainingRecords.length; i++) {
          if (abortRef.current) break;

          while (pauseRef.current && !abortRef.current) {
            await delay(100);
          }

          if (abortRef.current) break;

          const { rowIndex, row } = remainingRecords[i];
          const filenameBasis = getFilenameBasis(row);
          const filename = `${sanitizeFilename(filenameBasis)}_${rowIndex}`;

          try {
            const certId = registeredCertIds.get(rowIndex);
            const verificationUrl = useQr && certId ? buildVerifyUrlFor(certId, verificationOrigin) : undefined;

            const cert = await generateCertificate({
              templateImage,
              boxes: validBoxes,
              row,
              filename,
              includePng: exportFormats.png,
              includeJpg: exportFormats.jpg,
              includePdf: exportFormats.pdf,
              qrZones: useQr ? qrZones : undefined,
              images,
              verificationUrl,
              canvas: fallbackCanvas,
            });

            remember({
              rowIndex,
              filename,
              pngBlob: cert.pngBlob,
              jpgBlob: cert.jpgBlob,
              pdfBlob: cert.pdfBlob,
            });
            await flushPart(false);
          } catch (err) {
            const errorMsg = err instanceof Error ? err.message : 'Generation failed';
            const timestamp = new Date().toLocaleTimeString();

            failedMapRef.current.set(rowIndex, {
              error: errorMsg,
              timestamp,
            });

            errorsRef.current.push({
              rowIndex,
              name: filenameBasis,
              row,
              error: errorMsg,
            });
          }

          const elapsedSec = (performance.now() - fallbackStartTime) / 1000;
          const speed = elapsedSec > 0.2 ? ((i + 1) / elapsedSec).toFixed(1) : undefined;

          progressScheduler.schedule({
            current: successfulCertsRef.current.size + errorsRef.current.length,
            total: records.length,
            currentName: filenameBasis,
            status: pauseRef.current ? 'paused' : 'generating',
            errors: [...errorsRef.current],
            generated: successfulCertsRef.current.size,
            speed,
          });
        }
        pureGenDurationMs += performance.now() - fallbackStartTime;
      }

      progressScheduler.flush();

      // Step 5: Assemble the full report at the end of generation (all - failed = succeeded)
      const failedMap = failedMapRef.current;
      const completionTimestamp = new Date().toLocaleTimeString();

      const assembledRecords: CertificateGenerationRecord[] = records.map(({ rowIndex, row }) => {
        const name = getFilenameBasis(row);
        const filename = `${sanitizeFilename(name)}_${rowIndex}`;
        const failedInfo = failedMap.get(rowIndex);

        if (failedInfo) {
          return {
            rowIndex,
            name,
            filename,
            status: 'failed',
            error: failedInfo.error,
            timestamp: failedInfo.timestamp,
            formats: activeFormatsDisplay,
          };
        }

        if (successfulCertsRef.current.has(rowIndex)) {
          const certId = registeredCertIds.get(rowIndex);
          const verificationUrl = useQr && certId ? buildVerifyUrlFor(certId, verificationOrigin) : undefined;
          return {
            rowIndex,
            name,
            filename,
            status: 'generated',
            certId,
            verificationUrl,
            timestamp: completionTimestamp,
            formats: activeFormatsDisplay,
          };
        }

        return {
          rowIndex,
          name,
          filename,
          status: 'pending',
          formats: activeFormatsDisplay,
        };
      });

      if (isRetry) {
        setGenerationRecords((prev) => {
          const patchMap = new Map(assembledRecords.map((r) => [r.rowIndex, r]));
          return prev.map((old) => patchMap.get(old.rowIndex) || old);
        });
      } else {
        setGenerationRecords(assembledRecords);
      }

      // Step 6: Build ZIP Archive via client-zip (skipped when the streaming
      // archive already delivered every file straight to disk).
      const allSuccessfulCerts = Array.from(successfulCertsRef.current.values());
      if (!abortRef.current) await flushPart(true);
      const streamedArchiveDelivered = streamedRowIndexes.size > 0 && !abortRef.current;
      if (part) setArchiveNotice(`Large export downloaded in ${part} numbered ZIP part${part === 1 ? '' : 's'}.`);
      if (!part && allSuccessfulCerts.length > 0 && !abortRef.current && !streamedArchiveDelivered) {
        setProgress((prev) => ({
          ...prev,
          status: 'zipping',
          currentName: 'Building ZIP archive...',
        }));

        await buildZipAndDownload(allSuccessfulCerts, exportFormats);

        // The archive is on disk; drop the blob references so the completed
        // state doesn't pin the whole batch in heap until the user closes it.
        for (const cert of successfulCertsRef.current.values()) {
          cert.pngBlob = undefined;
          cert.jpgBlob = undefined;
          cert.pdfBlob = undefined;
        }
      }

      const totalElapsed = Date.now() - startTime;
      setLogs((prev) => ({ ...prev, totalElapsed, lastGenerated: new Date() }));

      const currentErrors = [...errorsRef.current];
      const pureGenSec = pureGenDurationMs / 1000;
      const finalSpeed =
        pureGenSec > 0.05 && allSuccessfulCerts.length > 0
          ? (allSuccessfulCerts.length / pureGenSec).toFixed(1)
          : undefined;

      setProgress({
        current: records.length,
        total: records.length,
        currentName: '',
        status: 'completed',
        errors: currentErrors,
        generated: allSuccessfulCerts.length,
        speed: finalSpeed,
      });

      setRetryQueue(currentErrors);

      } catch (error) {
        if (!(error instanceof Error && error.name === 'AbortError')) setError(error instanceof Error ? error.message : 'Could not finish the ZIP archive.');
        setProgress(DEFAULT_PROGRESS);
      } finally {
        streamController.current = null;
        generateInFlightRef.current = false;
      }
    },
    [
      templateImage,
      templateFile,
      boxes,
      validBoxes,
      qrZones,
      images,
      eventName,
      emailColumn,
      defaultFont,
      defaultFontSize,
      defaultFontColor,
      exportFormats,
      setError,
      getFilenameBasis,
      buildZipAndDownload,
    ]
  );

  const handleGenerate = useCallback(async () => {
    setIsReportOpen(false);
    const { csvReview } = useAppStore.getState();
    const records = csvData.map((row, i) => ({ rowIndex: csvReview.numbers[i] ?? i + 1, row }));
    await generateBatch(records, false);
  }, [csvData, generateBatch]);

  const handleRetry = useCallback(async () => {
    setIsReportOpen(false);
    const records = retryQueue.map((err) => ({ rowIndex: err.rowIndex, row: err.row }));
    await generateBatch(records, true);
  }, [retryQueue, generateBatch]);

  const handlePauseResume = () => {
    pauseRef.current = !pauseRef.current;
    setLocalPaused(pauseRef.current);
    setProgress((prev) => ({
      ...prev,
      status: pauseRef.current ? 'paused' : 'generating',
    }));
  };

  const handleStop = () => {
    abortRef.current = true;
    pauseRef.current = false;
    streamController.current?.abort();
    setLocalPaused(false);
    setIsReportOpen(false);
    if (workerPoolRef.current) {
      workerPoolRef.current.terminate();
      workerPoolRef.current = null;
    }
  };

  const handleDone = () => {
    setProgress(DEFAULT_PROGRESS);
    setLogs(DEFAULT_LOGS);
    setRetryQueue([]);
    successfulCertsRef.current = new Map();
    failedMapRef.current = new Map();
    errorsRef.current = [];
    setZipBlob(null);
    setIsReportOpen(false);
  };

  const handleDownloadErrorReport = () => {
    downloadErrorReport(progress.errors, 'generation');
  };

  const handleDownloadZipArchive = useCallback(async () => {
    if (zipBlob) {
      const safeEvent = eventName ? `${sanitizeFilename(eventName)}_` : '';
      const dateStr = new Date().toISOString().split('T')[0];
      downloadBlob(zipBlob, `certificates_${safeEvent}${dateStr}.zip`);
      return;
    }
    const allSuccessfulCerts = Array.from(successfulCertsRef.current.values());
    if (allSuccessfulCerts.length > 0) {
      await buildZipAndDownload(allSuccessfulCerts, exportFormats);
    }
  }, [zipBlob, eventName, buildZipAndDownload, exportFormats]);

  return {
    progress,
    archiveNotice,
    logs,
    retryQueue,
    localPaused,
    isReady,
    generationRecords,
    zipBlob,
    isReportOpen,
    setIsReportOpen,
    exportFormats,
    setExportFormats,
    handleGenerate,
    handleRetry,
    handlePauseResume,
    handleStop,
    handleDone,
    handleDownloadErrorReport,
    handleDownloadZip: handleDownloadZipArchive,
    hasZipArchive: Boolean(zipBlob || Array.from(successfulCertsRef.current.values()).some(cert => cert.pdfBlob || cert.jpgBlob || cert.pngBlob)),
  };
}
