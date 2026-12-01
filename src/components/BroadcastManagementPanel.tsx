import React, { useEffect, useMemo, useState } from 'react';
import type {
  BroadcastAuditEntry,
  BroadcastPriority,
  BroadcastStatus,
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
  Edit3,
  Eye,
  FileText,
  History,
  Megaphone,
  Plus,
  Send,
  ShieldAlert,
  XCircle,
} from 'lucide-react';

interface BroadcastManagementPanelProps {
  userRole: UserRole;
  incidents: IngestedNewsItem[];
  departments: DepartmentGroup[];
  broadcasts: InternalBroadcast[];
  loading: boolean;
  error: string | null;
  onCreateDepartment: (payload: { code: string; name: string; description?: string }) => Promise<void>;
  onUpdateDepartment: (
    id: number,
    payload: { name?: string; description?: string; isActive?: boolean }
  ) => Promise<void>;
  onCreateBroadcast: (payload: {
    linkedIncidentId: string;
    title: string;
    message: string;
    priority: BroadcastPriority;
    departmentIds: number[];
    publishImmediately?: boolean;
  }) => Promise<void>;
  onUpdateDraftBroadcast: (
    id: string,
    payload: {
      title?: string;
      message?: string;
      priority?: BroadcastPriority;
      departmentIds?: number[];
    }
  ) => Promise<void>;
  onPublishBroadcast: (id: string) => Promise<void>;
  onCancelBroadcast: (id: string, reason?: string) => Promise<void>;
  onFetchAuditLogs: (id: string) => Promise<BroadcastAuditEntry[]>;
  preselectedIncidentId?: string | null;
}

function formatUtc(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function priorityClass(priority: BroadcastPriority): string {
  switch (priority) {
    case 'CRITICAL':
      return 'border-red-500/40 bg-red-950/50 text-red-200';
    case 'HIGH':
      return 'border-amber-500/40 bg-amber-950/50 text-amber-200';
    case 'NORMAL':
    default:
      return 'border-sky-500/40 bg-sky-950/40 text-sky-200';
  }
}

function statusClass(status: BroadcastStatus): string {
  switch (status) {
    case 'PUBLISHED':
      return 'border-emerald-500/40 bg-emerald-950/40 text-emerald-200';
    case 'COMPLETED':
      return 'border-indigo-500/40 bg-indigo-950/40 text-indigo-200';
    case 'CANCELLED':
      return 'border-slate-600 bg-slate-900 text-slate-400';
    case 'DRAFT':
    default:
      return 'border-amber-500/40 bg-amber-950/30 text-amber-200';
  }
}

export const BroadcastManagementPanel: React.FC<BroadcastManagementPanelProps> = ({
  userRole,
  incidents,
  departments,
  broadcasts,
  loading,
  error,
  onCreateDepartment,
  onUpdateDepartment,
  onCreateBroadcast,
  onUpdateDraftBroadcast,
  onPublishBroadcast,
  onCancelBroadcast,
  onFetchAuditLogs,
  preselectedIncidentId,
}) => {
  const isAdmin = userRole === 'ADMIN';
  const canOperate = userRole === 'ADMIN' || userRole === 'OPERATOR';

  const eligibleIncidents = useMemo(
    () =>
      incidents.filter(
        (i) => !i.isFilteredOut && !i.isDuplicateDropped && i.status !== 'RESOLVED'
      ),
    [incidents]
  );

  const activeDepartments = useMemo(
    () => departments.filter((d) => d.isActive),
    [departments]
  );

  // Composer State
  const [editingDraftId, setEditingDraftId] = useState<string | null>(null);
  const [linkedIncidentId, setLinkedIncidentId] = useState<string>(preselectedIncidentId || '');

  useEffect(() => {
    if (preselectedIncidentId) {
      setLinkedIncidentId(preselectedIncidentId);
    }
  }, [preselectedIncidentId]);
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [priority, setPriority] = useState<BroadcastPriority>('HIGH');
  const [selectedDeptIds, setSelectedDeptIds] = useState<number[]>([]);
  const [showPreview, setShowPreview] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Department Admin State
  const [showDeptManager, setShowDeptManager] = useState(false);
  const [deptCode, setDeptCode] = useState('');
  const [deptName, setDeptName] = useState('');
  const [deptDesc, setDeptDesc] = useState('');
  const [deptError, setDeptError] = useState<string | null>(null);
  const [deptSaving, setDeptSaving] = useState(false);

  // Broadcast History & Audit State
  const [statusFilter, setStatusFilter] = useState<'ALL' | BroadcastStatus>('ALL');
  const [busyBroadcastId, setBusyBroadcastId] = useState<string | null>(null);
  const [cancelTargetId, setCancelTargetId] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [auditOpenId, setAuditOpenId] = useState<string | null>(null);
  const [auditLogsById, setAuditLogsById] = useState<Record<string, BroadcastAuditEntry[]>>({});
  const [auditLoadingId, setAuditLoadingId] = useState<string | null>(null);

  const resolvedIncidentId = linkedIncidentId || eligibleIncidents[0]?.id || '';
  const selectedIncident = useMemo(
    () => eligibleIncidents.find((i) => i.id === resolvedIncidentId) || null,
    [eligibleIncidents, resolvedIncidentId]
  );

  const filteredBroadcasts = useMemo(() => {
    if (statusFilter === 'ALL') return broadcasts;
    return broadcasts.filter((b) => b.status === statusFilter);
  }, [broadcasts, statusFilter]);

  const toggleDept = (id: number) => {
    setSelectedDeptIds((prev) =>
      prev.includes(id) ? prev.filter((d) => d !== id) : [...prev, id]
    );
  };

  const resetComposer = () => {
    setEditingDraftId(null);
    setTitle('');
    setMessage('');
    setPriority('HIGH');
    setSelectedDeptIds([]);
    setShowPreview(false);
    setFormError(null);
  };

  const handleLoadDraftIntoComposer = (bc: InternalBroadcast) => {
    setEditingDraftId(bc.id);
    setLinkedIncidentId(bc.linkedIncidentId);
    setTitle(bc.title);
    setMessage(bc.message);
    setPriority(bc.priority);
    setSelectedDeptIds(bc.recipients.map((r) => r.departmentId));
    setShowPreview(false);
    setFormError(null);
  };

  const validateComposer = (): boolean => {
    setFormError(null);
    if (!editingDraftId && !resolvedIncidentId) {
      setFormError('Select an active SkyAlert disruption incident before creating a broadcast.');
      return false;
    }
    if (title.trim().length < 3) {
      setFormError('Instruction title must be at least 3 characters.');
      return false;
    }
    if (message.trim().length < 5) {
      setFormError('Instruction message must be at least 5 characters.');
      return false;
    }
    if (selectedDeptIds.length === 0) {
      setFormError('Select at least one target department or recipient group.');
      return false;
    }
    return true;
  };

  const handleSaveBroadcast = async (publishImmediately: boolean) => {
    if (!validateComposer()) return;
    setSubmitting(true);
    setFormError(null);
    try {
      if (editingDraftId) {
        await onUpdateDraftBroadcast(editingDraftId, {
          title: title.trim(),
          message: message.trim(),
          priority,
          departmentIds: selectedDeptIds,
        });
        if (publishImmediately) {
          await onPublishBroadcast(editingDraftId);
        }
      } else {
        await onCreateBroadcast({
          linkedIncidentId: resolvedIncidentId,
          title: title.trim(),
          message: message.trim(),
          priority,
          departmentIds: selectedDeptIds,
          publishImmediately,
        });
      }
      resetComposer();
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : 'Unable to save broadcast.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreateDeptSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setDeptError(null);
    if (!deptCode.trim() || !deptName.trim()) {
      setDeptError('Department code and name are required.');
      return;
    }
    setDeptSaving(true);
    try {
      await onCreateDepartment({
        code: deptCode.trim().toUpperCase(),
        name: deptName.trim(),
        description: deptDesc.trim() || undefined,
      });
      setDeptCode('');
      setDeptName('');
      setDeptDesc('');
    } catch (err: unknown) {
      setDeptError(err instanceof Error ? err.message : 'Unable to create department group.');
    } finally {
      setDeptSaving(false);
    }
  };

  const handleToggleAudit = async (id: string) => {
    if (auditOpenId === id) {
      setAuditOpenId(null);
      return;
    }
    setAuditOpenId(id);
    setAuditLoadingId(id);
    try {
      const logs = await onFetchAuditLogs(id);
      setAuditLogsById((prev) => ({ ...prev, [id]: logs }));
    } catch {
      // Handled by parent toast/error state
    } finally {
      setAuditLoadingId(null);
    }
  };

  const selectedDeptNames = activeDepartments
    .filter((d) => selectedDeptIds.includes(d.id))
    .map((d) => `${d.name} (${d.code})`);

  return (
    <div className="space-y-6">
      {/* Header & Department Directory Toggle */}
      <div className="rounded-xl border border-slate-800 bg-[#0d1523] p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white flex items-center gap-2">
            <Megaphone className="w-5 h-5 text-sky-400" />
            <span>Internal Incident Broadcast Management</span>
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Issue authenticated operational instructions to internal departments, monitor acknowledgements, and review durable PostgreSQL audit history.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="px-2.5 py-1 rounded-lg border border-slate-800 bg-[#09101b] text-xs font-mono text-slate-300">
            {activeDepartments.length} active group(s) · {broadcasts.filter((b) => b.status === 'PUBLISHED').length} published
          </span>
          <button
            type="button"
            onClick={() => setShowDeptManager((v) => !v)}
            className="px-3 py-1.5 rounded-lg border border-slate-700 bg-[#111b2d] hover:bg-[#17253d] text-xs font-medium text-slate-200 flex items-center gap-1.5 transition-colors"
          >
            <Building2 className="w-3.5 h-3.5 text-sky-400" />
            <span>{isAdmin ? 'Configure Recipient Groups' : 'View Recipient Groups'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-red-600/50 bg-red-950/35 p-3 text-xs text-red-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 text-red-400" />
          <span>{error}</span>
        </div>
      )}

      {/* Recipient Groups / Departments Panel */}
      {showDeptManager && (
        <div className="rounded-xl border border-sky-800/60 bg-[#0d1523] p-5 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-white">Department &amp; Recipient Groups</h3>
              <p className="text-xs text-slate-400">
                {isAdmin
                  ? 'Add or manage internal BCD operational recipient groups.'
                  : 'Read-only directory of configured internal recipient groups (Admin role required to modify).'}
              </p>
            </div>
          </div>

          {isAdmin && (
            <form onSubmit={handleCreateDeptSubmit} className="grid grid-cols-1 md:grid-cols-12 gap-3">
              <input
                type="text"
                placeholder="Code (e.g. OPS_CTRL)"
                value={deptCode}
                onChange={(e) => setDeptCode(e.target.value)}
                className="md:col-span-3 px-3 py-2 rounded-xl bg-black/50 border border-white/[0.12] text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-400"
              />
              <input
                type="text"
                placeholder="Department / Group Name"
                value={deptName}
                onChange={(e) => setDeptName(e.target.value)}
                className="md:col-span-4 px-3 py-2 rounded-xl bg-black/50 border border-white/[0.12] text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-400"
              />
              <input
                type="text"
                placeholder="Scope / Description (optional)"
                value={deptDesc}
                onChange={(e) => setDeptDesc(e.target.value)}
                className="md:col-span-3 px-3 py-2 rounded-xl bg-black/50 border border-white/[0.12] text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-400"
              />
              <button
                type="submit"
                disabled={deptSaving}
                className="md:col-span-2 px-3 py-2 rounded-xl bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-200 text-xs font-medium flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Group</span>
              </button>
            </form>
          )}

          {deptError && (
            <div className="text-xs text-red-300 bg-red-950/30 border border-red-500/30 rounded-lg px-3 py-2">
              {deptError}
            </div>
          )}

          {departments.length === 0 ? (
            <div className="rounded-xl border border-white/[0.08] bg-black/30 p-4 text-xs text-slate-400">
              No recipient groups configured yet. {isAdmin ? 'Create your operational departments above before issuing broadcasts.' : 'Ask an Administrator to configure recipient groups.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {departments.map((dept) => (
                <div
                  key={dept.id}
                  className={`rounded-xl border p-3 flex items-start justify-between gap-3 ${
                    dept.isActive
                      ? 'border-white/[0.08] bg-black/30'
                      : 'border-slate-800 bg-black/20 opacity-60'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-mono text-cyan-300">{dept.code}</div>
                    <div className="text-sm font-medium text-white truncate">{dept.name}</div>
                    {dept.description && (
                      <div className="text-[11px] text-slate-400 mt-0.5 line-clamp-2">
                        {dept.description}
                      </div>
                    )}
                  </div>
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={() => void onUpdateDepartment(dept.id, { isActive: !dept.isActive })}
                      className={`px-2 py-1 rounded-lg text-[11px] border shrink-0 ${
                        dept.isActive
                          ? 'border-emerald-500/30 bg-emerald-950/30 text-emerald-300 hover:bg-emerald-950/60'
                          : 'border-slate-700 bg-slate-900 text-slate-300 hover:text-white'
                      }`}
                    >
                      {dept.isActive ? 'Active' : 'Inactive'}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Main Split: Composer (Operator/Admin) + Broadcast History */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {canOperate && (
          <section
            aria-label="Create Internal Broadcast"
            className="lg:col-span-5 rounded-xl border border-slate-800 bg-[#0d1523] p-5 space-y-4"
          >
            <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                <FileText className="w-4 h-4 text-sky-400" />
                <span>{editingDraftId ? `Edit Draft ${editingDraftId}` : 'Create Internal Instruction'}</span>
              </h3>
              {editingDraftId && (
                <button
                  type="button"
                  onClick={resetComposer}
                  className="text-xs text-slate-400 hover:text-white"
                >
                  Cancel Edit
                </button>
              )}
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">Linked Disruption Incident</label>
                {editingDraftId ? (
                  <div className="px-3 py-2 rounded-xl bg-black/40 border border-white/[0.08] text-xs text-slate-300">
                    {broadcasts.find((b) => b.id === editingDraftId)?.linkedIncidentHeadline || resolvedIncidentId}
                  </div>
                ) : eligibleIncidents.length === 0 ? (
                  <div className="px-3 py-2 rounded-xl bg-amber-950/20 border border-amber-500/30 text-xs text-amber-200">
                    No active operational disruptions in the current stream. Fetch or ingest an incident first.
                  </div>
                ) : (
                  <select
                    value={resolvedIncidentId}
                    onChange={(e) => setLinkedIncidentId(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-black/50 border border-white/[0.12] text-xs text-white focus:outline-none focus:border-indigo-400"
                  >
                    {eligibleIncidents.map((inc) => (
                      <option key={inc.id} value={inc.id}>
                        [{inc.severity}] {inc.impactedAirports?.join(', ') || 'Global'} — {inc.headline.slice(0, 75)}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs text-slate-400 mb-1">Instruction Title</label>
                  <input
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g. Activate hub disruption desk protocol"
                    className="w-full px-3 py-2 rounded-xl bg-black/50 border border-white/[0.12] text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-400"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Priority</label>
                  <select
                    value={priority}
                    onChange={(e) => setPriority(e.target.value as BroadcastPriority)}
                    className="w-full px-3 py-2 rounded-xl bg-black/50 border border-white/[0.12] text-xs text-white focus:outline-none focus:border-indigo-400"
                  >
                    <option value="CRITICAL">Critical</option>
                    <option value="HIGH">High</option>
                    <option value="NORMAL">Normal</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">Operational Instruction</label>
                <textarea
                  rows={4}
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  placeholder="Provide clear departmental coordination actions, escalation thresholds, and reporting expectations..."
                  className="w-full px-3 py-2 rounded-xl bg-black/50 border border-white/[0.12] text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-400"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-xs text-slate-400">Target Departments / Recipient Groups</label>
                  {activeDepartments.length > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedDeptIds(
                          selectedDeptIds.length === activeDepartments.length
                            ? []
                            : activeDepartments.map((d) => d.id)
                        )
                      }
                      className="text-[11px] text-indigo-300 hover:text-indigo-200"
                    >
                      {selectedDeptIds.length === activeDepartments.length ? 'Clear All' : 'Select All Active'}
                    </button>
                  )}
                </div>

                {activeDepartments.length === 0 ? (
                  <div className="p-3 rounded-xl border border-white/[0.08] bg-black/30 text-xs text-slate-400">
                    No active recipient groups available. Click &ldquo;Configure Recipient Groups&rdquo; above to add departments.
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto pr-1">
                    {activeDepartments.map((dept) => {
                      const checked = selectedDeptIds.includes(dept.id);
                      return (
                        <label
                          key={dept.id}
                          className={`flex items-start gap-2 p-2.5 rounded-xl border text-xs cursor-pointer transition-colors ${
                            checked
                              ? 'border-indigo-500/50 bg-indigo-950/30 text-white'
                              : 'border-white/[0.08] bg-black/30 text-slate-300 hover:bg-white/[0.04]'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleDept(dept.id)}
                            className="mt-0.5 rounded border-slate-600"
                          />
                          <div className="min-w-0">
                            <div className="font-medium truncate">{dept.name}</div>
                            <div className="text-[10px] font-mono text-slate-400">{dept.code}</div>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              {formError && (
                <div className="rounded-xl border border-red-500/40 bg-red-950/30 p-2.5 text-xs text-red-200">
                  {formError}
                </div>
              )}

              {showPreview && (
                <div className="rounded-xl border border-indigo-500/30 bg-indigo-950/20 p-3.5 space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-indigo-200">Pre-Publication Review</span>
                    <span className={`px-2 py-0.5 rounded border font-mono text-[10px] ${priorityClass(priority)}`}>
                      {priority}
                    </span>
                  </div>
                  <div className="font-semibold text-white">{title || 'Untitled Instruction'}</div>
                  <p className="text-slate-300 whitespace-pre-wrap">{message}</p>
                  <div className="text-[11px] text-slate-400">
                    Incident: {selectedIncident?.headline || resolvedIncidentId}
                  </div>
                  <div className="text-[11px] text-slate-300">
                    Recipients ({selectedDeptNames.length}): {selectedDeptNames.join(', ') || 'None'}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    if (validateComposer()) setShowPreview((p) => !p);
                  }}
                  className="px-3 py-2 rounded-xl border border-white/[0.12] bg-white/[0.04] hover:bg-white/[0.08] text-xs font-medium text-slate-200 flex items-center gap-1.5"
                >
                  <Eye className="w-3.5 h-3.5" />
                  <span>{showPreview ? 'Hide Preview' : 'Review Preview'}</span>
                </button>

                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleSaveBroadcast(false)}
                  className="px-3.5 py-2 rounded-xl border border-amber-500/40 bg-amber-950/30 hover:bg-amber-950/50 text-amber-200 text-xs font-medium disabled:opacity-50"
                >
                  {editingDraftId ? 'Update Draft' : 'Save Draft'}
                </button>

                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleSaveBroadcast(true)}
                  className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center gap-1.5 disabled:opacity-50 ml-auto"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Publish Instruction</span>
                </button>
              </div>
            </div>
          </section>
        )}

        {/* Broadcast History & Acknowledgement Progress */}
        <section
          aria-label="Internal Broadcast History"
          className={`${canOperate ? 'lg:col-span-7' : 'lg:col-span-12'} space-y-4`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-white">Broadcast Tracker &amp; History</h3>
            <div className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-[#0d1523] border border-slate-800 text-xs">
              {(['ALL', 'PUBLISHED', 'DRAFT', 'COMPLETED', 'CANCELLED'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setStatusFilter(tab)}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                    statusFilter === tab
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tab}
                </button>
              ))}
            </div>
          </div>

          {loading && broadcasts.length === 0 ? (
            <div className="rounded-xl border border-slate-800 bg-[#0d1523] p-6 text-xs text-slate-400 text-center">
              Loading internal broadcasts from Cloud SQL...
            </div>
          ) : filteredBroadcasts.length === 0 ? (
            <div className="rounded-xl border border-slate-800 bg-[#0d1523] p-8 text-center space-y-2">
              <Megaphone className="w-7 h-7 text-slate-500 mx-auto" />
              <div className="text-sm font-medium text-slate-200">No broadcasts in this view</div>
              <p className="text-xs text-slate-400">
                {canOperate
                  ? 'Create an internal incident instruction to coordinate departmental responses.'
                  : 'No published internal broadcasts are currently available.'}
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {filteredBroadcasts.map((bc) => {
                const isBusy = busyBroadcastId === bc.id;
                const progressPct =
                  bc.summary.totalRecipients > 0
                    ? Math.round((bc.summary.acknowledgedCount / bc.summary.totalRecipients) * 100)
                    : 0;

                return (
                  <article
                    key={bc.id}
                    className="rounded-xl border border-slate-800 bg-[#0d1523] p-5 space-y-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                          <span className="text-slate-400">{bc.id}</span>
                          <span className={`px-2 py-0.5 rounded border font-semibold ${priorityClass(bc.priority)}`}>
                            {bc.priority}
                          </span>
                          <span className={`px-2 py-0.5 rounded border font-semibold ${statusClass(bc.status)}`}>
                            {bc.status}
                          </span>
                        </div>
                        <h4 className="text-base font-semibold text-white">{bc.title}</h4>
                        <div className="text-xs text-slate-400">
                          Linked Incident:{' '}
                          <span className="text-slate-200 font-medium">
                            [{bc.linkedIncidentSeverity}] {bc.linkedIncidentHeadline}
                          </span>
                          {bc.linkedIncidentAirports.length > 0 && (
                            <span className="ml-1.5 font-mono text-sky-300">
                              ({bc.linkedIncidentAirports.join(', ')})
                            </span>
                          )}
                        </div>
                      </div>

                      {canOperate && (
                        <div className="flex flex-wrap items-center gap-2">
                          {bc.status === 'DRAFT' && (
                            <>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleLoadDraftIntoComposer(bc)}
                                className="px-2.5 py-1.5 rounded-lg border border-white/[0.12] bg-white/[0.04] hover:bg-white/[0.08] text-xs text-slate-200 flex items-center gap-1"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                                <span>Edit</span>
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={async () => {
                                  setBusyBroadcastId(bc.id);
                                  try {
                                    await onPublishBroadcast(bc.id);
                                  } finally {
                                    setBusyBroadcastId(null);
                                  }
                                }}
                                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium flex items-center gap-1 disabled:opacity-50"
                              >
                                <Send className="w-3.5 h-3.5" />
                                <span>Publish</span>
                              </button>
                            </>
                          )}

                          {(bc.status === 'DRAFT' || bc.status === 'PUBLISHED') && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setCancelTargetId(cancelTargetId === bc.id ? null : bc.id);
                                setCancelReason('');
                              }}
                              className="px-2.5 py-1.5 rounded-lg border border-red-500/30 bg-red-950/30 hover:bg-red-950/60 text-red-200 text-xs flex items-center gap-1"
                            >
                              <XCircle className="w-3.5 h-3.5" />
                              <span>Cancel</span>
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => void handleToggleAudit(bc.id)}
                            className="px-2.5 py-1.5 rounded-lg border border-white/[0.12] bg-white/[0.04] hover:bg-white/[0.08] text-xs text-slate-200 flex items-center gap-1"
                          >
                            <History className="w-3.5 h-3.5 text-cyan-400" />
                            <span>Audit</span>
                          </button>
                        </div>
                      )}
                    </div>

                    <p className="text-xs sm:text-sm text-slate-300 whitespace-pre-wrap leading-relaxed bg-black/30 border border-white/[0.06] rounded-xl p-3">
                      {bc.message}
                    </p>

                    {cancelTargetId === bc.id && (
                      <div className="rounded-xl border border-red-500/30 bg-red-950/20 p-3 flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          value={cancelReason}
                          onChange={(e) => setCancelReason(e.target.value)}
                          placeholder="Cancellation reason (recorded in audit history)"
                          className="flex-1 min-w-[200px] px-3 py-1.5 rounded-lg bg-black/50 border border-white/[0.12] text-xs text-white"
                        />
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={async () => {
                            setBusyBroadcastId(bc.id);
                            try {
                              await onCancelBroadcast(bc.id, cancelReason.trim() || undefined);
                              setCancelTargetId(null);
                            } finally {
                              setBusyBroadcastId(null);
                            }
                          }}
                          className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-medium"
                        >
                          Confirm Cancel
                        </button>
                      </div>
                    )}

                    {/* Progress Bar + Outstanding */}
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="text-slate-300 font-medium">
                          Acknowledgement Progress: {bc.summary.acknowledgedCount} / {bc.summary.totalRecipients} acknowledged ({bc.summary.completedCount} response completed)
                        </span>
                        <span className="font-mono text-slate-400">
                          {bc.summary.outstandingCount > 0
                            ? `Outstanding: ${bc.summary.outstandingDepartments.join(', ')}`
                            : 'All departments acknowledged'}
                        </span>
                      </div>
                      <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
                        <div
                          className="h-full bg-emerald-500 transition-all"
                          style={{ width: `${progressPct}%` }}
                        />
                      </div>
                    </div>

                    {/* Per-Department Status Grid */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                      {bc.recipients.map((rec) => (
                        <div
                          key={rec.id}
                          className="rounded-xl border border-white/[0.07] bg-black/30 p-3 text-xs space-y-1"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-white">
                              {rec.departmentName}{' '}
                              <span className="font-mono text-[10px] text-slate-400">({rec.departmentCode})</span>
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded border text-[10px] font-semibold ${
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
                                ? 'VIEWED · UNACKNOWLEDGED'
                                : rec.deliveryStatus}
                            </span>
                          </div>

                          {rec.acknowledgedAt ? (
                            <div className="text-[11px] text-slate-300 flex items-center gap-1">
                              <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                              <span>
                                Acknowledged {formatUtc(rec.acknowledgedAt)}
                                {rec.acknowledgedBy ? ` by ${rec.acknowledgedBy}` : ''}
                              </span>
                            </div>
                          ) : (
                            <div className="text-[11px] text-slate-400 flex items-center gap-1">
                              <Clock className="w-3 h-3 text-amber-400 shrink-0" />
                              <span>
                                {rec.deliveryStatus === 'VIEWED'
                                  ? `Viewed ${formatUtc(rec.viewedAt)} — awaiting acknowledgement`
                                  : 'Awaiting department acknowledgement'}
                              </span>
                            </div>
                          )}

                          {rec.responseNote && (
                            <div className="text-[11px] text-slate-200 bg-white/[0.03] border border-white/[0.06] rounded-lg px-2 py-1 mt-1">
                              Note: {rec.responseNote}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>

                    {/* Metadata Footer */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/[0.06] text-[11px] text-slate-400 font-mono">
                      <span>
                        Issued by {bc.createdBy} · Created {formatUtc(bc.createdAt)}
                      </span>
                      <span>
                        {bc.publishedAt
                          ? `Published ${formatUtc(bc.publishedAt)}`
                          : bc.cancelledAt
                          ? `Cancelled ${formatUtc(bc.cancelledAt)}`
                          : `Updated ${formatUtc(bc.updatedAt)}`}
                      </span>
                    </div>

                    {/* Audit History Drawer */}
                    {auditOpenId === bc.id && canOperate && (
                      <div className="rounded-xl border border-cyan-500/20 bg-black/50 p-3.5 space-y-2">
                        <div className="text-xs font-semibold text-cyan-300 flex items-center gap-1.5">
                          <ShieldAlert className="w-3.5 h-3.5" />
                          <span>Immutable Audit History ({bc.id})</span>
                        </div>
                        {auditLoadingId === bc.id ? (
                          <div className="text-xs text-slate-400">Loading audit trail...</div>
                        ) : (auditLogsById[bc.id] || []).length === 0 ? (
                          <div className="text-xs text-slate-400">No audit entries recorded.</div>
                        ) : (
                          <div className="space-y-1.5 max-h-52 overflow-y-auto">
                            {(auditLogsById[bc.id] || []).map((entry) => (
                              <div
                                key={entry.id}
                                className="text-[11px] border-l-2 border-cyan-500/40 pl-2.5 py-0.5 text-slate-300"
                              >
                                <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-slate-400">
                                  <span className="text-cyan-300 font-semibold">{entry.action}</span>
                                  <span>· {entry.actorUsername} ({entry.actorRole})</span>
                                  <span>· {formatUtc(entry.createdAt)}</span>
                                </div>
                                <div>{entry.details}</div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
