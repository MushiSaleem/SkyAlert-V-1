import React, { useMemo, useState } from 'react';
import type {
  DepartmentGroup,
  IngestedNewsItem,
  InternalBroadcast,
  UserRole,
} from '../types/alert';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Clock,
  Eye,
  Inbox,
  ShieldCheck,
} from 'lucide-react';

interface DepartmentResponsePanelProps {
  userRole: UserRole;
  departments: DepartmentGroup[];
  broadcasts: InternalBroadcast[];
  incidents: IngestedNewsItem[];
  onMarkViewed: (broadcastId: string, departmentId: number) => Promise<void>;
  onAcknowledge: (
    broadcastId: string,
    payload: { departmentId: number; responseNote?: string; markCompleted?: boolean }
  ) => Promise<void>;
}

function formatUtc(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

export const DepartmentResponsePanel: React.FC<DepartmentResponsePanelProps> = ({
  userRole,
  departments,
  broadcasts,
  incidents,
  onMarkViewed,
  onAcknowledge,
}) => {
  const canRespond = userRole === 'ADMIN' || userRole === 'OPERATOR';
  const activeDepartments = useMemo(
    () => departments.filter((d) => d.isActive),
    [departments]
  );

  const [selectedDeptId, setSelectedDeptId] = useState<number | 'ALL'>('ALL');
  const [viewMode, setViewMode] = useState<'ACTION_REQUIRED' | 'HISTORY'>('ACTION_REQUIRED');
  const [expandedIncidentIds, setExpandedIncidentIds] = useState<Record<string, boolean>>({});
  const [notesByKey, setNotesByKey] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const visibleEntries = useMemo(() => {
    const entries: Array<{
      broadcast: InternalBroadcast;
      recipient: InternalBroadcast['recipients'][number];
    }> = [];

    for (const bc of broadcasts) {
      if (bc.status === 'DRAFT') continue;
      for (const rec of bc.recipients) {
        if (selectedDeptId !== 'ALL' && rec.departmentId !== selectedDeptId) continue;

        const isPendingAction =
          bc.status === 'PUBLISHED' && rec.ackStatus !== 'COMPLETED';
        if (viewMode === 'ACTION_REQUIRED' && !isPendingAction) continue;
        if (viewMode === 'HISTORY' && isPendingAction) continue;

        entries.push({ broadcast: bc, recipient: rec });
      }
    }
    return entries;
  }, [broadcasts, selectedDeptId, viewMode]);

  const handleAction = async (
    key: string,
    fn: () => Promise<void>
  ) => {
    setBusyKey(key);
    setActionError(null);
    try {
      await fn();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'Unable to record department response.');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Department Selector & Mode Header */}
      <div className="rounded-xl border border-slate-800 bg-[#0d1523] p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white flex items-center gap-2">
            <Inbox className="w-5 h-5 text-sky-400" />
            <span>Department Response Inbox</span>
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            {canRespond
              ? 'Review incident instructions addressed to your department, inspect linked disruption details, and submit verified acknowledgements.'
              : 'Read-only department instruction view. Sign in as Operator or Admin to submit acknowledgements.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <Building2 className="w-4 h-4 text-slate-400" />
            <select
              aria-label="Filter by Department"
              value={selectedDeptId}
              onChange={(e) =>
                setSelectedDeptId(e.target.value === 'ALL' ? 'ALL' : Number(e.target.value))
              }
              className="px-3 py-1.5 rounded-lg bg-[#09101b] border border-slate-700 text-xs text-white focus:outline-none focus:border-sky-400"
            >
              <option value="ALL">All Configured Departments</option>
              {activeDepartments.map((dept) => (
                <option key={dept.id} value={dept.id}>
                  {dept.name} ({dept.code})
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-1 p-1 rounded-lg bg-[#09101b] border border-slate-800 text-xs">
            <button
              type="button"
              onClick={() => setViewMode('ACTION_REQUIRED')}
              className={`px-3 py-1 rounded-md font-medium transition-colors ${
                viewMode === 'ACTION_REQUIRED'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Active Instructions
            </button>
            <button
              type="button"
              onClick={() => setViewMode('HISTORY')}
              className={`px-3 py-1 rounded-lg font-medium transition-colors ${
                viewMode === 'HISTORY'
                  ? 'bg-white/[0.12] text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Previous Acknowledgements
            </button>
          </div>
        </div>
      </div>

      {actionError && (
        <div className="rounded-xl border border-red-500/40 bg-red-950/30 p-3 text-xs text-red-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 text-red-400" />
          <span>{actionError}</span>
        </div>
      )}

      {visibleEntries.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-[#0d1523] p-10 text-center space-y-2">
          <ShieldCheck className="w-8 h-8 text-emerald-400 mx-auto" />
          <div className="text-sm font-semibold text-white">
            {viewMode === 'ACTION_REQUIRED'
              ? 'No Pending Department Instructions'
              : 'No Previous Acknowledgements Recorded'}
          </div>
          <p className="text-xs text-slate-400">
            {viewMode === 'ACTION_REQUIRED'
              ? 'All published instructions for the selected department scope have been completed or none have been issued.'
              : 'Completed or cancelled instruction history will appear here.'}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {visibleEntries.map(({ broadcast: bc, recipient: rec }) => {
            const key = `${bc.id}:${rec.departmentId}`;
            const isBusy = busyKey === key;
            const liveIncident = incidents.find((i) => i.id === bc.linkedIncidentId) || null;
            const isExpanded = Boolean(expandedIncidentIds[key]);

            return (
              <article
                key={key}
                className="rounded-xl border border-slate-800 bg-[#0d1523] p-5 space-y-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                      <span className="px-2 py-0.5 rounded border border-cyan-500/30 bg-cyan-950/30 text-cyan-200 font-semibold">
                        {rec.departmentName} ({rec.departmentCode})
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded border font-semibold ${
                          bc.priority === 'CRITICAL'
                            ? 'border-red-500/40 bg-red-950/40 text-red-200'
                            : bc.priority === 'HIGH'
                            ? 'border-amber-500/40 bg-amber-950/40 text-amber-200'
                            : 'border-sky-500/40 bg-sky-950/30 text-sky-200'
                        }`}
                      >
                        {bc.priority}
                      </span>
                      <span className="text-slate-400">{bc.id}</span>
                    </div>
                    <h3 className="text-base font-semibold text-white">{bc.title}</h3>
                    <div className="text-xs text-slate-400">
                      Published {formatUtc(bc.publishedAt)} · Incident:{' '}
                      <span className="text-slate-200">
                        [{bc.linkedIncidentSeverity}] {bc.linkedIncidentHeadline}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <span
                      className={`px-2.5 py-1 rounded-lg border text-xs font-semibold ${
                        rec.ackStatus === 'COMPLETED'
                          ? 'border-indigo-500/40 bg-indigo-950/40 text-indigo-200'
                          : rec.ackStatus === 'ACKNOWLEDGED'
                          ? 'border-emerald-500/40 bg-emerald-950/40 text-emerald-200'
                          : rec.deliveryStatus === 'VIEWED'
                          ? 'border-sky-500/40 bg-sky-950/30 text-sky-200'
                          : 'border-amber-500/40 bg-amber-950/30 text-amber-200'
                      }`}
                    >
                      {rec.ackStatus === 'COMPLETED'
                        ? 'RESPONSE COMPLETED'
                        : rec.ackStatus === 'ACKNOWLEDGED'
                        ? 'ACKNOWLEDGED'
                        : rec.deliveryStatus === 'VIEWED'
                        ? 'VIEWED · NOT ACKNOWLEDGED'
                        : 'PUBLISHED · UNREAD'}
                    </span>

                    <button
                      type="button"
                      onClick={() =>
                        setExpandedIncidentIds((prev) => ({ ...prev, [key]: !prev[key] }))
                      }
                      className="px-2.5 py-1 rounded-lg border border-white/[0.12] bg-white/[0.04] hover:bg-white/[0.08] text-xs text-slate-200"
                    >
                      {isExpanded ? 'Hide Incident Details' : 'Incident Details'}
                    </button>
                  </div>
                </div>

                <p className="text-xs sm:text-sm text-slate-200 whitespace-pre-wrap leading-relaxed bg-black/30 border border-white/[0.06] rounded-xl p-3.5">
                  {bc.message}
                </p>

                {isExpanded && (
                  <div className="rounded-xl border border-white/[0.08] bg-black/40 p-3.5 text-xs space-y-1.5">
                    <div className="font-semibold text-white">
                      Linked Incident Snapshot ({bc.linkedIncidentId})
                    </div>
                    <div className="text-slate-300">
                      Severity: {bc.linkedIncidentSeverity} · Airports:{' '}
                      {bc.linkedIncidentAirports.join(', ') || 'Regional / Unspecified'}
                    </div>
                    {liveIncident ? (
                      <>
                        <div className="text-slate-300">{liveIncident.summary}</div>
                        <div className="text-slate-400">
                          Source: {liveIncident.source} · Status: {liveIncident.status || 'ACTIVE'}
                        </div>
                      </>
                    ) : (
                      <div className="text-slate-400">
                        Live feed stream cleared or restarted; immutable incident snapshot preserved in Cloud SQL.
                      </div>
                    )}
                  </div>
                )}

                {rec.acknowledgedAt && (
                  <div className="rounded-xl border border-emerald-500/20 bg-emerald-950/20 p-3 text-xs text-emerald-200 space-y-1">
                    <div className="flex items-center gap-1.5 font-medium">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                      <span>
                        Acknowledged {formatUtc(rec.acknowledgedAt)}
                        {rec.acknowledgedBy ? ` by ${rec.acknowledgedBy}` : ''}
                      </span>
                    </div>
                    {rec.completedAt && (
                      <div className="text-indigo-200">
                        Response Completed {formatUtc(rec.completedAt)}
                        {rec.completedBy ? ` by ${rec.completedBy}` : ''}
                      </div>
                    )}
                    {rec.responseNote && (
                      <div className="text-slate-200">Note: {rec.responseNote}</div>
                    )}
                  </div>
                )}

                {canRespond && bc.status === 'PUBLISHED' && rec.ackStatus !== 'COMPLETED' && (
                  <div className="pt-2 border-t border-white/[0.06] space-y-3">
                    <div className="flex flex-wrap items-center gap-2">
                      {rec.deliveryStatus === 'PUBLISHED' && rec.ackStatus === 'PENDING' && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void handleAction(key, () => onMarkViewed(bc.id, rec.departmentId))
                          }
                          className="px-3 py-1.5 rounded-xl border border-sky-500/30 bg-sky-950/30 hover:bg-sky-950/50 text-sky-200 text-xs font-medium flex items-center gap-1.5 disabled:opacity-50"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>Mark Viewed</span>
                        </button>
                      )}

                      <input
                        type="text"
                        value={notesByKey[key] ?? ''}
                        onChange={(e) =>
                          setNotesByKey((prev) => ({ ...prev, [key]: e.target.value }))
                        }
                        placeholder="Optional department response note (e.g. staffing assigned, desk open)"
                        className="flex-1 min-w-[220px] px-3 py-1.5 rounded-xl bg-black/50 border border-white/[0.12] text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-400"
                      />

                      {rec.ackStatus === 'PENDING' && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void handleAction(key, () =>
                              onAcknowledge(bc.id, {
                                departmentId: rec.departmentId,
                                responseNote: notesByKey[key]?.trim() || undefined,
                                markCompleted: false,
                              })
                            )
                          }
                          className="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium flex items-center gap-1.5 disabled:opacity-50"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Acknowledge</span>
                        </button>
                      )}

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          void handleAction(key, () =>
                            onAcknowledge(bc.id, {
                              departmentId: rec.departmentId,
                              responseNote: notesByKey[key]?.trim() || undefined,
                              markCompleted: true,
                            })
                          )
                        }
                        className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center gap-1.5 disabled:opacity-50"
                      >
                        <Clock className="w-3.5 h-3.5" />
                        <span>
                          {rec.ackStatus === 'ACKNOWLEDGED'
                            ? 'Mark Response Completed'
                            : 'Acknowledge & Complete'}
                        </span>
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
