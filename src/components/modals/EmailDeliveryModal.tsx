'use client';
import { dialogFocus } from '../ui/dialog-focus';
import { usePresence } from '../ui/Presence';

import { useState, useMemo, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  Clock,
  Download,
  Search,
  RefreshCw,
  Mail,
  FileSpreadsheet,
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import type { EmailDeliveryRecord, EmailDeliveryStatus } from '../../types';
import { downloadFullDeliveryReport, downloadErrorReport } from '../../lib/utils';

type DeliveryFilter = 'all' | Exclude<EmailDeliveryStatus, 'sending' | 'in_flight'>;

const deliveryFilters: { id: DeliveryFilter; label: string; color: string }[] = [
  { id: 'all', label: 'All', color: 'text-slate-900' },
  { id: 'sent', label: 'Accepted by Gmail', color: 'text-emerald-700' },
  { id: 'failed', label: 'Failed', color: 'text-red-700' },
  { id: 'pending', label: 'Pending / in flight', color: 'text-slate-700' },
  { id: 'unconfirmed', label: 'Unconfirmed', color: 'text-amber-700' },
  { id: 'skipped', label: 'Skipped', color: 'text-slate-600' },
];

function filterForStatus(status: EmailDeliveryStatus): Exclude<DeliveryFilter, 'all'> {
  return status === 'sending' || status === 'in_flight' ? 'pending' : status;
}

interface EmailDeliveryModalProps {
  isOpen: boolean;
  onClose: () => void;
  records: EmailDeliveryRecord[];
  eventName?: string;
  onRetryFailed?: () => void;
  isSending?: boolean;
}

export function EmailDeliveryModal({
  isOpen,
  onClose,
  records,
  eventName,
  onRetryFailed,
  isSending = false,
}: EmailDeliveryModalProps) {
  const [mounted, setMounted] = useState(false);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<DeliveryFilter>('all');

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const stats = useMemo(() => {
    const counts = { all: records.length, sent: 0, failed: 0, pending: 0, unconfirmed: 0, skipped: 0 };
    for (const record of records) counts[filterForStatus(record.status)]++;
    return counts;
  }, [records]);

  const filteredRecords = useMemo(() => {
    const q = search.trim().toLowerCase();
    return records.filter((r) => {
      if (statusFilter !== 'all' && filterForStatus(r.status) !== statusFilter) return false;
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        r.email.toLowerCase().includes(q) ||
        (r.error && r.error.toLowerCase().includes(q)) ||
        r.rowIndex.toString().includes(q)
      );
    });
  }, [records, search, statusFilter]);

  const [currentPage, setCurrentPage] = useState(1);
  const PAGE_SIZE = 50;

  useEffect(() => {
    setCurrentPage(1);
  }, [search, statusFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredRecords.length / PAGE_SIZE));
  const effectivePage = Math.min(currentPage, totalPages);
  const startIndex = (effectivePage - 1) * PAGE_SIZE;
  const pageRecords = filteredRecords.slice(startIndex, startIndex + PAGE_SIZE);

  const presence = usePresence(isOpen && mounted);
  if (!presence) return null;

  const handleDownloadFull = () => {
    downloadFullDeliveryReport(records, eventName);
  };

  const handleDownloadFailed = () => {
    const failedRecords = records
      .filter((r) => r.status === 'failed')
      .map((r) => ({
        rowIndex: r.rowIndex,
        name: r.name,
        email: r.email,
        error: r.error || 'Failed to deliver',
      }));
    downloadErrorReport(failedRecords, 'email');
  };

  const formatTime = (iso?: string) => {
    if (!iso) return '—';
    try {
      const date = new Date(iso);
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch {
      return iso;
    }
  };

  return createPortal(
    <div
      {...presence}
      className="ui-overlay fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-6 bg-slate-900/50"
      onClick={onClose}
      role="dialog"
      ref={dialogFocus}
      aria-modal="true"
      aria-labelledby="email-delivery-modal-title"
    >
      <div
        className="ui-dialog relative bg-white border border-slate-200 w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-white">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-primary-100 flex items-center justify-center text-primary-600 shadow-sm">
              <Mail className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 id="email-delivery-modal-title" className="text-lg font-bold text-slate-900 tracking-tight">
                  Mailing Delivery Log & Audit
                </h2>
                {eventName && (
                  <span className="hidden sm:inline-block px-2.5 py-0.5 text-xs font-semibold text-primary-700 bg-primary-50 rounded-full border border-primary-200">
                    {eventName}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500">
                Submission status for each certificate email
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition-colors"
            title="Close modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <dl className="flex flex-wrap gap-x-8 gap-y-3 border-b border-slate-200 px-6 py-4">
          {deliveryFilters.filter(({ id }) => id !== 'skipped' || stats.skipped > 0).map(({ id, label, color }) => (
            <div key={id}>
              <dt className="text-xs font-medium text-slate-600">{id === 'all' ? 'Total' : label}</dt>
              <dd className={`text-xl font-semibold tabular-nums ${color}`}>{stats[id]}</dd>
            </div>
          ))}
        </dl>

        {/* Search, Filter Tabs & Export Actions Bar */}
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 p-4 border-b border-slate-200 bg-white">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 sm:w-64">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label="Search the delivery log"
                placeholder="Search recipient, email, error…"
                className="w-full pl-9 pr-8 py-1.5 text-xs bg-slate-50 border border-slate-300 rounded-lg focus:bg-white focus:outline-none focus:ring-0 focus:border-slate-400"
              />
              {search && (
                <button
                  aria-label="Clear search"
                  onClick={() => setSearch('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div role="group" aria-label="Filter by delivery status" className="flex flex-wrap items-center gap-x-1 text-xs font-medium">
              {deliveryFilters.filter(({ id }) => id !== 'skipped' || stats.skipped > 0 || statusFilter === id).map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={statusFilter === id}
                  onClick={() => setStatusFilter(id)}
                  className={`px-2 py-1 hover:text-slate-900 ${statusFilter === id ? 'font-semibold text-slate-900 underline underline-offset-4' : 'text-slate-600'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Export and Action Buttons */}
          <div className="flex items-center gap-2">
            <button
              onClick={handleDownloadFull}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-300 rounded-lg transition-colors shadow-xs"
              title="Download full CSV report of all records"
            >
              <FileSpreadsheet className="w-3.5 h-3.5 text-slate-500" />
              <span>Export Full Report</span>
            </button>

            {stats.failed > 0 && (
              <button
                onClick={handleDownloadFailed}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded-lg transition-colors shadow-xs"
                title="Download CSV of failed records only"
              >
                <Download className="w-3.5 h-3.5 text-red-600" />
                <span>Export Failed Only</span>
              </button>
            )}

            {stats.failed > 0 && onRetryFailed && !isSending && (
              <button
                onClick={onRetryFailed}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors shadow-xs"
                title="Retry sending failed records"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Retry Failed</span>
              </button>
            )}
          </div>
        </div>

        {/* Records Table */}
        <div className="flex-1 overflow-auto">
          {filteredRecords.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-center text-slate-400">
              <Mail className="w-10 h-10 mb-2 stroke-[1.5]" />
              <p className="text-sm font-medium text-slate-600">No records match the current filter</p>
              <p className="text-xs text-slate-400 mt-0.5">
                Try searching for a different name, email, or resetting filters.
              </p>
            </div>
          ) : (
            <table className="w-full text-left border-collapse text-xs">
              <thead className="sticky top-0 bg-slate-100 border-b border-slate-200 text-slate-600 font-semibold uppercase tracking-wider z-10">
                <tr>
                  <th className="px-4 py-2.5 w-16">Row</th>
                  <th className="px-4 py-2.5">Recipient Name</th>
                  <th className="px-4 py-2.5">Email Address</th>
                  <th className="px-4 py-2.5 w-28">Status</th>
                  <th className="px-4 py-2.5 w-24">Time</th>
                  <th className="px-4 py-2.5">Diagnostics / Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-normal">
                {pageRecords.map((record) => {
                  let badge = null;
                  if (record.status === 'sent') {
                    badge = (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                        Accepted
                      </span>
                    );
                  } else if (record.status === 'failed') {
                    badge = (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-red-50 text-red-700 border border-red-200">
                        <AlertTriangle className="w-3 h-3 text-red-600" />
                        Failed
                      </span>
                    );
                  } else if (record.status === 'sending') {
                    badge = (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-blue-50 text-blue-700 border border-blue-200">
                        <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
                        Sending
                      </span>
                    );
                  } else if (record.status === 'unconfirmed') {
                    badge = <span className="text-xs font-semibold text-amber-700">Unconfirmed</span>;
                  } else if (record.status === 'in_flight') {
                    badge = <span className="text-xs font-semibold text-blue-700">In flight</span>;
                  } else if (record.status === 'skipped') {
                    badge = (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-600 border border-slate-200">
                        Skipped
                      </span>
                    );
                  } else {
                    badge = (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-50 text-slate-500 border border-slate-200">
                        <Clock className="w-3 h-3 text-slate-400" />
                        Pending
                      </span>
                    );
                  }

                  return (
                    <tr
                      key={record.rowIndex}
                      className={`hover:bg-slate-50/70 transition-colors ${
                        record.status === 'failed' ? 'bg-red-50/20' : ''
                      }`}
                    >
                      <td className="px-4 py-2 font-mono text-slate-400">{record.rowIndex}</td>
                      <td className="px-4 py-2 font-semibold text-slate-800 break-words">
                        {record.name}
                      </td>
                      <td className="px-4 py-2 font-mono text-slate-700 break-all">
                        {record.email || <span className="text-slate-400 italic">none</span>}
                      </td>
                      <td className="px-4 py-2">{badge}</td>
                      <td className="px-4 py-2 text-slate-500 font-mono text-[11px]">
                        {formatTime(record.timestamp)}
                      </td>
                      <td className="px-4 py-2">
                        {record.status === 'sent' ? (
                          <span className="text-emerald-600 font-medium">Accepted by Gmail</span>
                        ) : record.error ? (
                          <span className={`font-medium break-words ${record.status === 'failed' ? 'text-red-700' : record.status === 'unconfirmed' ? 'text-amber-700' : 'text-slate-600'}`} title={record.error}>
                            {record.error}
                          </span>
                        ) : record.status === 'sending' ? (
                          <span className="text-blue-600">Submitting to Gmail…</span>
                        ) : record.status === 'in_flight' ? (
                          <span className="text-blue-700">Another send is in progress</span>
                        ) : record.status === 'skipped' ? (
                          <span className="text-slate-500">Skipped</span>
                        ) : (
                          <span className="text-slate-400 italic">Waiting in queue</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Modal Footer & Pagination */}
        <div className="flex flex-col sm:flex-row items-center justify-between px-6 py-3 border-t border-slate-200 bg-slate-50 text-xs text-slate-500 gap-2">
          <span>
            Showing <span className="font-semibold text-slate-700">{filteredRecords.length === 0 ? 0 : startIndex + 1}</span>–<span className="font-semibold text-slate-700">{Math.min(startIndex + PAGE_SIZE, filteredRecords.length)}</span> of <span className="font-semibold text-slate-700">{filteredRecords.length}</span> records
            {records.length !== filteredRecords.length && ` (filtered from ${records.length})`}
          </span>

          <div className="flex items-center gap-3">
            {totalPages > 1 && (
              <div className="flex items-center gap-1.5 select-none">
                <button
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  disabled={effectivePage <= 1}
                  className="p-1 rounded border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 disabled:pointer-events-none transition-colors cursor-pointer"
                  title="Previous Page"
                  aria-label="Previous Page"
                >
                  <ChevronLeft className="w-4 h-4 text-slate-600" />
                </button>
                <span className="px-2 font-mono text-[11px] font-semibold text-slate-700">
                  {effectivePage} / {totalPages}
                </span>
                <button
                  onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                  disabled={effectivePage >= totalPages}
                  className="p-1 rounded border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 disabled:pointer-events-none transition-colors cursor-pointer"
                  title="Next Page"
                  aria-label="Next Page"
                >
                  <ChevronRight className="w-4 h-4 text-slate-600" />
                </button>
              </div>
            )}

            <button
              onClick={onClose}
              className="px-4 py-1.5 bg-slate-800 hover:bg-slate-900 text-white font-medium rounded-lg transition-colors cursor-pointer"
            >
              Close Log
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
