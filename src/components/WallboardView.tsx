import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Maximize2,
  Minimize2,
  RefreshCw,
  ShieldAlert,
  LogIn,
  LogOut,
  SlidersHorizontal,
  Megaphone,
  Plane,
  MapPin,
  Clock,
} from 'lucide-react';
import type {
  WallboardBroadcastSummary,
  WallboardIncident,
  WallboardPayload,
  WallboardVerificationState,
} from '../types/alert';
import {
  computeWallboardOverview,
  sortManagementAttentionIncidents,
} from '../utils/wallboardUtils';
import { DisruptionHeatMap, type HeatMapIncident } from './DisruptionHeatMap';

interface WallboardViewProps {
  payload: WallboardPayload | null;
  loading: boolean;
  error: string | null;
  lastClientSyncAt: string | null;
  canAccessConsole: boolean;
  isAuthenticated?: boolean;
  onRefresh: () => void;
  onNavigateToConsole: () => void;
  onLogout: () => void;
}

type WallboardFilterTab = 'ACTIVE' | 'CONFIRMED' | 'RESOLVED' | 'ALL';

interface WallboardHeatMapItem extends HeatMapIncident {
  incident: WallboardIncident;
}

function formatUtcTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Not yet verified';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Not yet verified';
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function formatUtcShort(iso: string | null | undefined): string {
  if (!iso) return 'Not yet verified';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Not yet verified';
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function formatUtcClock(date: Date): string {
  return date.toISOString().slice(11, 19) + ' UTC';
}

function verificationBadgeLabel(state: WallboardVerificationState): string {
  switch (state) {
    case 'CONFIRMED':
      return 'CONFIRMED';
    case 'REPORTED':
      return 'REPORTED';
    case 'UNDER_VERIFICATION':
      return 'UNDER VERIFICATION';
    case 'RESOLVED':
      return 'RESOLVED';
  }
}

function verificationBadgeClass(state: WallboardVerificationState): string {
  switch (state) {
    case 'CONFIRMED':
      return 'border-emerald-600/70 bg-emerald-950/50 text-emerald-200';
    case 'REPORTED':
      return 'border-dashed border-sky-500/70 bg-sky-950/40 text-sky-200';
    case 'UNDER_VERIFICATION':
      return 'border-dashed border-amber-500/75 bg-amber-950/45 text-amber-200';
    case 'RESOLVED':
      return 'border-emerald-600/70 bg-emerald-950/50 text-emerald-200';
  }
}

function severityBadgeClass(severity: WallboardIncident['severity'], resolved: boolean): string {
  if (resolved) {
    return 'border-emerald-700/70 bg-emerald-950/45 text-emerald-200';
  }
  switch (severity) {
    case 'CRITICAL':
      return 'border-red-600/85 bg-red-950/75 text-red-100';
    case 'HIGH':
      return 'border-amber-600/80 bg-amber-950/65 text-amber-100';
    case 'MEDIUM':
      return 'border-sky-600/70 bg-sky-950/50 text-sky-200';
    case 'LOW':
    default:
      return 'border-slate-700 bg-slate-900 text-slate-300';
  }
}

function cardSurfaceClass(incident: WallboardIncident, isSelected: boolean): string {
  const isResolved = incident.incidentStatus === 'RESOLVED';
  const topAccent = isResolved
    ? 'border-t-2 border-t-emerald-500/80'
    : incident.severity === 'CRITICAL'
    ? 'border-t-2 border-t-red-500'
    : incident.severity === 'HIGH'
    ? 'border-t-2 border-t-amber-500'
    : incident.severity === 'MEDIUM'
    ? 'border-t-2 border-t-sky-500'
    : 'border-t-2 border-t-slate-600';

  if (isSelected) {
    return `${topAccent} border-sky-500/70 bg-[#131e31]`;
  }
  if (isResolved) {
    return `${topAccent} border-slate-800 bg-[#0b1320]`;
  }
  if (incident.severity === 'CRITICAL') {
    return `${topAccent} border-red-900/50 bg-[#0f1625] hover:border-red-800/70`;
  }
  if (incident.severity === 'HIGH') {
    return `${topAccent} border-amber-900/45 bg-[#0e1625] hover:border-amber-800/60`;
  }
  return `${topAccent} border-slate-800 bg-[#0d1523] hover:border-slate-700`;
}

export const WallboardView: React.FC<WallboardViewProps> = ({
  payload,
  loading,
  error,
  lastClientSyncAt,
  canAccessConsole,
  isAuthenticated = true,
  onRefresh,
  onNavigateToConsole,
  onLogout,
}) => {
  const [now, setNow] = useState<Date>(() => new Date());
  const [filterTab, setFilterTab] = useState<WallboardFilterTab>('ACTIVE');
  const [selectedIncidentId, setSelectedIncidentId] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [fullscreenNotice, setFullscreenNotice] = useState<string | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  const handleToggleFullscreen = async () => {
    setFullscreenNotice(null);
    try {
      if (!document.fullscreenElement) {
        if (document.documentElement.requestFullscreen) {
          await document.documentElement.requestFullscreen();
        } else {
          setFullscreenNotice('Full-screen mode is not supported by this browser.');
        }
      } else if (document.exitFullscreen) {
        await document.exitFullscreen();
      }
    } catch {
      setFullscreenNotice('Full-screen mode could not be activated in this window context.');
    }
  };

  const incidents = payload?.incidents ?? [];
  const publishedBroadcasts = payload?.broadcasts ?? [];
  const overview = useMemo(() => computeWallboardOverview(incidents), [incidents]);
  const managementAttention = useMemo(
    () => sortManagementAttentionIncidents(incidents).slice(0, 4),
    [incidents]
  );

  const broadcastsByIncidentId = useMemo(() => {
    const map = new Map<string, WallboardBroadcastSummary[]>();
    for (const bc of publishedBroadcasts) {
      const existing = map.get(bc.linkedIncidentId) ?? [];
      existing.push(bc);
      map.set(bc.linkedIncidentId, existing);
    }
    return map;
  }, [publishedBroadcasts]);

  const heatMapItems: WallboardHeatMapItem[] = useMemo(
    () =>
      incidents.map((inc) => ({
        id: inc.id,
        severity: inc.severity,
        status: inc.incidentStatus,
        isFilteredOut: false,
        isDuplicateDropped: false,
        autoResolved: inc.incidentStatus === 'RESOLVED',
        impactedAirports: inc.affectedAirports.map((a) => a.code),
        estimatedDelayedFlights: inc.estimatedDelayedFlights ?? 0,
        estimatedCancelledFlights: inc.estimatedCancelledFlights ?? 0,
        telemetrySource: inc.delayCancellationVerified ? 'HEADLINE_REPORTED' : 'UNVERIFIED',
        incident: inc,
      })),
    [incidents]
  );

  const selectedHeatMapItem = useMemo(
    () => heatMapItems.find((item) => item.id === selectedIncidentId) || heatMapItems[0] || null,
    [heatMapItems, selectedIncidentId]
  );

  const activeIncidents = useMemo(
    () => sortManagementAttentionIncidents(incidents),
    [incidents]
  );
  const confirmedIncidents = useMemo(
    () => incidents.filter((i) => i.verificationState === 'CONFIRMED'),
    [incidents]
  );
  const resolvedIncidents = useMemo(
    () => incidents.filter((i) => i.incidentStatus === 'RESOLVED'),
    [incidents]
  );

  const filteredIncidents = useMemo(() => {
    switch (filterTab) {
      case 'ACTIVE':
        return activeIncidents;
      case 'CONFIRMED':
        return confirmedIncidents;
      case 'RESOLVED':
        return resolvedIncidents;
      case 'ALL':
      default:
        return [...activeIncidents, ...resolvedIncidents];
    }
  }, [filterTab, activeIncidents, confirmedIncidents, resolvedIncidents]);

  const clientSyncAgeMs = lastClientSyncAt ? now.getTime() - Date.parse(lastClientSyncAt) : null;
  const isClientSyncStale =
    clientSyncAgeMs !== null && !Number.isNaN(clientSyncAgeMs) && clientSyncAgeMs > 60_000;

  const isDataStale = Boolean(payload?.isStale || isClientSyncStale || error);
  const degradedFeeds = payload?.degradedFeeds ?? [];
  const hasAnyError = Boolean(error || payload?.lastScanError || degradedFeeds.length > 0);

  const freshnessStatus = error
    ? { label: 'SYNC ERROR', className: 'border-red-700/80 bg-red-950/60 text-red-200' }
    : payload && !payload.systemArmed
    ? { label: 'POLLING PAUSED', className: 'border-amber-700/80 bg-amber-950/50 text-amber-200' }
    : isDataStale
    ? { label: 'STALE DATA', className: 'border-amber-700/80 bg-amber-950/50 text-amber-200' }
    : { label: 'LIVE', className: 'border-emerald-700/80 bg-emerald-950/50 text-emerald-200' };

  const totalAckedDepts = publishedBroadcasts.reduce((sum, b) => sum + b.acknowledgedCount, 0);
  const totalTargetDepts = publishedBroadcasts.reduce((sum, b) => sum + b.totalDepartments, 0);

  return (
    <div className="min-h-screen bg-[#070d17] text-slate-100 flex flex-col font-sans overflow-x-hidden">
      {/* Wallboard Operations Top Bar */}
      <header className="border-b border-slate-800 bg-[#0a111e] px-3 sm:px-6 xl:px-8 py-3">
        <div className="max-w-[1860px] mx-auto flex flex-wrap items-center justify-between gap-3">
          {/* Brand */}
          <div className="flex items-center gap-3 min-w-0">
            <div className="text-lg sm:text-xl font-bold tracking-tight text-white whitespace-nowrap">
              BCD Global Operations
            </div>
            <span className="hidden sm:inline text-slate-700" aria-hidden="true">
              /
            </span>
            <div className="hidden sm:block text-sm text-slate-300 truncate">
              SkyAlert · Disruption Management Wallboard
            </div>
          </div>

          {/* Refresh Telemetry & Controls */}
          <div className="flex flex-wrap items-center gap-2.5 sm:gap-3 text-xs sm:text-sm">
            <div className="flex flex-wrap items-center gap-2.5 font-mono tabular-nums text-slate-300">
              <span className="text-white font-semibold">{formatUtcClock(now)}</span>
              <span className="text-slate-700 hidden sm:inline" aria-hidden="true">·</span>
              <span className="hidden md:inline text-slate-400">
                Refresh:{' '}
                <strong className="text-slate-100 font-medium">
                  {payload?.lastSuccessfulRefreshAt
                    ? formatUtcTimestamp(payload.lastSuccessfulRefreshAt)
                    : 'Awaiting initial scan'}
                </strong>
              </span>
              <span
                className={`px-2 py-0.5 rounded border text-xs font-semibold tracking-wide whitespace-nowrap ${freshnessStatus.className}`}
              >
                {freshnessStatus.label}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 shrink-0">
              <button
                type="button"
                onClick={onRefresh}
                disabled={loading}
                className="px-2.5 sm:px-3 py-1.5 rounded-lg border border-slate-700 bg-[#0f1726] hover:bg-slate-800 text-slate-200 text-xs font-medium flex items-center gap-1.5 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                title="Refresh read-only wallboard data"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>

              <button
                type="button"
                onClick={handleToggleFullscreen}
                className="px-2.5 sm:px-3 py-1.5 rounded-lg border border-slate-700 bg-[#0f1726] hover:bg-slate-800 text-slate-200 text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                title={isFullscreen ? 'Exit Full Screen' : 'Enter Full Screen TV Mode'}
              >
                {isFullscreen ? (
                  <>
                    <Minimize2 className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Exit Full Screen</span>
                  </>
                ) : (
                  <>
                    <Maximize2 className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Full Screen</span>
                  </>
                )}
              </button>

              {isAuthenticated && canAccessConsole && (
                <button
                  type="button"
                  onClick={onNavigateToConsole}
                  className="px-2.5 sm:px-3 py-1.5 rounded-lg border border-slate-700 bg-[#0f1726] hover:bg-slate-800 text-slate-200 text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5 text-sky-400" />
                  <span className="hidden sm:inline">Console</span>
                </button>
              )}

              {isAuthenticated ? (
                <button
                  type="button"
                  onClick={onLogout}
                  className="px-2.5 sm:px-3 py-1.5 rounded-lg border border-slate-700 bg-[#0f1726] hover:bg-red-950/60 hover:border-red-800 text-slate-300 hover:text-red-200 text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                  title="Sign Out"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Sign Out</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onNavigateToConsole}
                  className="px-2.5 sm:px-3 py-1.5 rounded-lg border border-sky-700/70 bg-sky-950/50 hover:bg-sky-900/60 text-sky-100 text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                  title="Sign in with your operations PIN to open the console"
                >
                  <LogIn className="w-3.5 h-3.5 text-sky-300" />
                  <span>Operations Sign In</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-[1860px] w-full mx-auto px-3 sm:px-6 xl:px-8 py-4 space-y-4">
        {/* Stale / Unavailable / Error Banner */}
        {(hasAnyError || isDataStale || fullscreenNotice) && (
          <div
            role="status"
            className={`rounded-xl border px-4 py-2.5 text-sm flex flex-wrap items-center justify-between gap-3 ${
              error
                ? 'border-red-700/80 bg-red-950/40 text-red-100'
                : 'border-amber-700/80 bg-amber-950/35 text-amber-100'
            }`}
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <div className="font-semibold text-xs sm:text-sm">
                  {error
                    ? 'Wallboard Telemetry Sync Failed'
                    : payload && !payload.systemArmed
                    ? 'Live Feed Polling Paused'
                    : payload?.lastScanError
                    ? 'Latest Feed Scan Reported an Error'
                    : degradedFeeds.length > 0 && !isDataStale
                    ? 'Partial Feed Degradation Detected'
                    : 'Feed Refresh Overdue — Displaying Last Known State'}
                </div>
                <div className="text-xs opacity-90">
                  {error ||
                    payload?.lastScanError ||
                    fullscreenNotice ||
                    (degradedFeeds.length > 0 && !isDataStale
                      ? `Feed issue reported for: ${degradedFeeds.join(', ')}. Active confirmed alerts remain preserved until verified clear.`
                      : payload?.lastSuccessfulRefreshAt
                      ? `Last successful feed refresh: ${formatUtcTimestamp(payload.lastSuccessfulRefreshAt)}. Verify feed health before relying on counts.`
                      : 'No completed live feed scan has been recorded yet since server startup.')}
                </div>
              </div>
            </div>

            {lastClientSyncAt && (
              <div className="text-xs font-mono tabular-nums opacity-80">
                Sync: {formatUtcShort(lastClientSyncAt)}
              </div>
            )}
          </div>
        )}

        {/* Section A: Compact 5-Column Operational KPI Strip */}
        <section
          aria-label="Global Disruption Summary"
          className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 rounded-xl border border-slate-800 bg-[#0d1523] divide-y lg:divide-y-0 sm:divide-x divide-slate-800"
        >
          <div className="px-4 py-3.5">
            <div className="text-xs font-medium text-slate-400">Critical Incidents</div>
            <div
              className={`mt-1 text-3xl xl:text-4xl font-bold font-mono tabular-nums ${
                overview.criticalCount > 0 ? 'text-red-400' : 'text-white'
              }`}
            >
              {loading && !payload ? '—' : overview.criticalCount}
            </div>
            <div className="mt-1 text-xs text-slate-400">
              {overview.criticalCount > 0 ? 'Immediate oversight' : 'None active'}
            </div>
          </div>

          <div className="px-4 py-3.5">
            <div className="text-xs font-medium text-slate-400">High Incidents</div>
            <div
              className={`mt-1 text-3xl xl:text-4xl font-bold font-mono tabular-nums ${
                overview.highCount > 0 ? 'text-amber-300' : 'text-white'
              }`}
            >
              {loading && !payload ? '—' : overview.highCount}
            </div>
            <div className="mt-1 text-xs text-slate-400">
              {overview.highCount > 0 ? 'Active escalation' : 'None active'}
            </div>
          </div>

          <div className="px-4 py-3.5">
            <div className="text-xs font-medium text-slate-400">Affected Airports</div>
            {loading && !payload ? (
              <div className="mt-1 text-3xl xl:text-4xl font-bold font-mono tabular-nums text-white">—</div>
            ) : overview.affectedAirportCodes.length > 0 ? (
              <>
                <div className="mt-1 text-3xl xl:text-4xl font-bold font-mono tabular-nums text-white">
                  {overview.affectedAirportCodes.length}
                </div>
                <div
                  className="mt-1 text-xs font-mono text-sky-300 truncate"
                  title={overview.affectedAirportCodes.join(', ')}
                >
                  {overview.affectedAirportCodes.slice(0, 6).join(', ')}
                  {overview.affectedAirportCodes.length > 6
                    ? ` +${overview.affectedAirportCodes.length - 6}`
                    : ''}
                </div>
              </>
            ) : (
              <>
                <div className="mt-1.5 text-base xl:text-lg font-semibold text-amber-200/90">
                  {overview.activeCount > 0 ? 'Not yet verified' : 'None active'}
                </div>
                <div className="mt-1 text-xs text-slate-500">
                  {overview.activeCount > 0 ? 'Regional or hub-pending' : 'All hubs nominal'}
                </div>
              </>
            )}
          </div>

          <div className="px-4 py-3.5">
            <div className="text-xs font-medium text-slate-400">Affected Airlines</div>
            {loading && !payload ? (
              <div className="mt-1 text-3xl xl:text-4xl font-bold font-mono tabular-nums text-white">—</div>
            ) : overview.affectedAirlines.length > 0 ? (
              <>
                <div className="mt-1 text-3xl xl:text-4xl font-bold font-mono tabular-nums text-white">
                  {overview.affectedAirlines.length}
                </div>
                <div
                  className="mt-1 text-xs text-slate-200 truncate"
                  title={overview.affectedAirlines.join(', ')}
                >
                  {overview.affectedAirlines.slice(0, 2).join(', ')}
                  {overview.affectedAirlines.length > 2
                    ? ` +${overview.affectedAirlines.length - 2}`
                    : ''}
                </div>
              </>
            ) : (
              <>
                <div className="mt-1.5 text-base xl:text-lg font-semibold text-amber-200/90">
                  {overview.activeCount > 0 ? 'Not yet verified' : 'None active'}
                </div>
                <div className="mt-1 text-xs text-slate-500">
                  {overview.activeCount > 0 ? 'Carrier scope unconfirmed' : 'No carrier advisories'}
                </div>
              </>
            )}
          </div>

          <div className="px-4 py-3.5 col-span-2 sm:col-span-1">
            <div className="text-xs font-medium text-slate-400">Internal Instructions</div>
            <div className="mt-1 text-3xl xl:text-4xl font-bold font-mono tabular-nums text-sky-300">
              {publishedBroadcasts.length}
            </div>
            <div className="mt-1 text-xs font-mono tabular-nums text-slate-300 truncate">
              {publishedBroadcasts.length > 0
                ? `${totalAckedDepts}/${totalTargetDepts} depts acknowledged`
                : 'No active instructions'}
            </div>
          </div>
        </section>

        {/* Situational Split: Global Heatmap (Left) + Management Attention & Internal Instructions (Right) */}
        <section
          aria-label="Global Disruption Heatmap and Management Attention"
          className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-stretch"
        >
          {/* Left: Global Heatmap */}
          <div className="xl:col-span-6 flex flex-col">
            <DisruptionHeatMap
              newsItems={heatMapItems}
              selectedItem={selectedHeatMapItem}
              onSelectItem={(item) => setSelectedIncidentId(item.id)}
              variant="wallboard"
            />
          </div>

          {/* Right: Management Attention + Internal Management Instructions */}
          <div className="xl:col-span-6 flex flex-col gap-4">
            <aside
              aria-label="Management Attention"
              className="rounded-xl border border-slate-800 bg-[#0d1523] p-4 flex-1 flex flex-col justify-between"
            >
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-3 border-b border-slate-800 pb-2.5">
                  <div>
                    <h2 className="text-base xl:text-lg font-semibold text-white tracking-tight flex items-center gap-2">
                      <ShieldAlert className="w-4 h-4 text-amber-300 shrink-0" />
                      <span>Management Attention</span>
                    </h2>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Prioritized by severity, verification status &amp; verified disruption impact
                    </p>
                  </div>
                  <div className="text-xs sm:text-sm font-mono tabular-nums text-slate-200 whitespace-nowrap">
                    {overview.activeCount} active · {overview.resolvedCount} resolved
                  </div>
                </div>

                {loading && !payload ? (
                  <div className="space-y-2.5" aria-label="Loading prioritized incidents">
                    {[1, 2, 3].map((slot) => (
                      <div
                        key={slot}
                        className="rounded-lg border border-slate-800 bg-[#0a111d] p-3.5 space-y-2 animate-pulse"
                      >
                        <div className="h-3.5 w-1/3 bg-slate-800 rounded" />
                        <div className="h-4 w-5/6 bg-slate-800 rounded" />
                        <div className="h-3 w-2/3 bg-slate-800 rounded" />
                      </div>
                    ))}
                  </div>
                ) : managementAttention.length === 0 ? (
                  <div className="rounded-lg border border-emerald-900/60 bg-emerald-950/20 p-5 text-center space-y-1.5">
                    <CheckCircle2 className="w-6 h-6 text-emerald-400 mx-auto" />
                    <div className="text-base font-semibold text-emerald-200">
                      Operations Stable
                    </div>
                    <p className="text-xs sm:text-sm text-slate-300">
                      No active Critical or High disruptions currently require management escalation.
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-2.5">
                    {managementAttention.map((inc, index) => {
                      const isSelected = selectedIncidentId === inc.id;
                      const airportSummary =
                        inc.affectedAirports.length > 0
                          ? inc.affectedAirports.map((a) => a.code).slice(0, 4).join(', ')
                          : inc.impactedFIRs[0] || 'Multi-Region';
                      const accentBar =
                        inc.severity === 'CRITICAL'
                          ? 'border-l-4 border-l-red-500'
                          : inc.severity === 'HIGH'
                          ? 'border-l-4 border-l-amber-500'
                          : 'border-l-4 border-l-sky-500';

                      return (
                        <button
                          key={inc.id}
                          type="button"
                          onClick={() => setSelectedIncidentId(inc.id)}
                          className={`w-full text-left rounded-lg border ${accentBar} p-3 transition-colors space-y-1.5 ${
                            isSelected
                              ? 'border-sky-500/70 bg-[#131e31]'
                              : 'border-slate-800 bg-[#0a111d] hover:bg-[#101a2c]'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="flex items-center gap-2 font-mono">
                              <span className="text-slate-400 tabular-nums">0{index + 1}</span>
                              <span
                                className={`px-2 py-0.5 rounded border font-bold ${severityBadgeClass(
                                  inc.severity,
                                  false
                                )}`}
                              >
                                {inc.severity}
                              </span>
                              <span
                                className={`px-2 py-0.5 rounded border font-medium ${verificationBadgeClass(
                                  inc.verificationState
                                )}`}
                              >
                                {verificationBadgeLabel(inc.verificationState)}
                              </span>
                            </div>
                            <span className="font-mono text-sm text-sky-300 font-bold">
                              {airportSummary}
                            </span>
                          </div>

                          <div className="text-sm xl:text-base font-semibold text-white leading-snug line-clamp-1">
                            {inc.headline}
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300">
                            <span
                              className={`truncate max-w-[65%] ${
                                inc.delayCancellationSummary === 'Not yet verified'
                                  ? 'text-amber-200/90'
                                  : 'font-mono tabular-nums text-slate-200'
                              }`}
                            >
                              {inc.delayCancellationSummary}
                            </span>
                            <span className="font-mono tabular-nums text-slate-400">
                              {formatUtcShort(inc.lastVerifiedAt || inc.reportedAt)}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </aside>

            {/* Stage 2C: Compact Internal Management Instructions (Side-aligned inside right column) */}
            {publishedBroadcasts.length > 0 && (
              <section
                aria-label="Internal Management Instructions"
                className="rounded-xl border border-slate-800 bg-[#0d1523] p-4 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
                  <div className="flex items-center gap-2">
                    <Megaphone className="w-4 h-4 text-sky-400 shrink-0" />
                    <h2 className="text-sm xl:text-base font-semibold text-white tracking-tight">
                      Internal Management Instructions
                    </h2>
                  </div>
                  <span className="text-xs font-mono tabular-nums text-slate-300">
                    {publishedBroadcasts.length} active instruction{publishedBroadcasts.length === 1 ? '' : 's'}
                  </span>
                </div>

                <div
                  className={`grid gap-2.5 ${
                    publishedBroadcasts.length === 1 ? 'grid-cols-1' : 'grid-cols-1 md:grid-cols-2'
                  }`}
                >
                  {publishedBroadcasts.slice(0, 4).map((bc) => {
                    const progressPct =
                      bc.totalDepartments > 0
                        ? Math.round((bc.acknowledgedCount / bc.totalDepartments) * 100)
                        : 0;

                    return (
                      <div
                        key={bc.id}
                        className="rounded-lg border border-slate-800 bg-[#0a111d] p-3 space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
                          <span
                            className={`px-2 py-0.5 rounded border font-mono font-bold ${
                              bc.priority === 'CRITICAL'
                                ? 'border-red-600/80 bg-red-950/60 text-red-100'
                                : bc.priority === 'HIGH'
                                ? 'border-amber-600/80 bg-amber-950/55 text-amber-100'
                                : 'border-sky-600/70 bg-sky-950/40 text-sky-200'
                            }`}
                          >
                            {bc.priority}
                          </span>
                          <span className="font-mono tabular-nums text-slate-200 font-semibold">
                            {bc.acknowledgedCount}/{bc.totalDepartments} Acknowledged
                            {bc.completedCount > 0 ? ` · ${bc.completedCount} Completed` : ''}
                          </span>
                        </div>

                        <div>
                          <div className="text-sm font-semibold text-white leading-snug">
                            {bc.title}
                          </div>
                          <div
                            className="text-xs text-slate-400 mt-0.5 truncate"
                            title={bc.linkedIncidentHeadline}
                          >
                            Incident: [{bc.linkedIncidentSeverity}] {bc.linkedIncidentHeadline}
                          </div>
                        </div>

                        <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                          <div
                            className="h-full bg-emerald-500 transition-all"
                            style={{ width: `${progressPct}%` }}
                          />
                        </div>

                        <div className="text-xs font-mono truncate">
                          {bc.outstandingDepartments.length > 0 ? (
                            <span className="text-amber-300">
                              Outstanding: {bc.outstandingDepartments.join(', ')}
                            </span>
                          ) : (
                            <span className="text-emerald-300">All target departments acknowledged</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        </section>

        {/* Section B: Global Disruption Incident Board (TV-Sized Cards) */}
        <section aria-label="Active Disruption Incident Cards" className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
            <div>
              <h1 className="text-lg xl:text-xl font-bold text-white tracking-tight">
                Global Disruption Incident Board
              </h1>
              <p className="text-xs sm:text-sm text-slate-400">
                High-contrast operational view · Unverified telemetry explicitly marked rather than estimated
              </p>
            </div>

            {/* Filter Tabs */}
            <div className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-[#0d1523] border border-slate-800 text-xs sm:text-sm">
              {(
                [
                  { key: 'ACTIVE', label: 'Active', count: activeIncidents.length },
                  { key: 'CONFIRMED', label: 'Confirmed', count: confirmedIncidents.length },
                  { key: 'RESOLVED', label: 'Resolved', count: resolvedIncidents.length },
                  { key: 'ALL', label: 'All', count: incidents.length },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setFilterTab(tab.key)}
                  className={`px-3 py-1.5 rounded-md font-medium transition-colors whitespace-nowrap shrink-0 tabular-nums ${
                    filterTab === tab.key
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tab.label} ({tab.count})
                </button>
              ))}
            </div>
          </div>

          {loading && !payload ? (
            <div className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-4" aria-label="Loading incident cards">
              {[1, 2, 3].map((slot) => (
                <div
                  key={slot}
                  className="rounded-xl border border-slate-800 bg-[#0d1523] p-5 space-y-4 animate-pulse"
                >
                  <div className="h-4 w-1/2 bg-slate-800 rounded" />
                  <div className="h-6 w-3/4 bg-slate-800 rounded" />
                  <div className="h-12 w-full bg-slate-800 rounded" />
                  <div className="grid grid-cols-2 gap-3">
                    <div className="h-8 bg-slate-800 rounded" />
                    <div className="h-8 bg-slate-800 rounded" />
                  </div>
                </div>
              ))}
            </div>
          ) : filteredIncidents.length === 0 ? (
            <div className="rounded-xl border border-slate-800 bg-[#0d1523] p-8 md:p-10 text-center space-y-3">
              {filterTab === 'ACTIVE' && !error ? (
                <>
                  <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
                  <h2 className="text-lg font-semibold text-white">
                    No Active Global Disruptions
                  </h2>
                  <p className="text-sm text-slate-300 max-w-xl mx-auto">
                    All monitored aviation hubs and airspaces are operating without active Critical or High disruptions.
                  </p>
                </>
              ) : (
                <>
                  <AlertTriangle className="w-8 h-8 text-amber-300 mx-auto" />
                  <h2 className="text-lg font-semibold text-white">
                    {error
                      ? 'Unable to Load Disruption Incidents'
                      : `No ${filterTab.toLowerCase()} incidents in current stream`}
                  </h2>
                  <p className="text-sm text-slate-300 max-w-xl mx-auto">
                    {error
                      ? error
                      : 'Switch filters or wait for the next scheduled feed refresh.'}
                  </p>
                </>
              )}
              <div className="text-xs font-mono tabular-nums text-slate-400 pt-1">
                Last successful feed refresh:{' '}
                {payload?.lastSuccessfulRefreshAt
                  ? formatUtcTimestamp(payload.lastSuccessfulRefreshAt)
                  : 'Awaiting initial scan'}
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-4">
              {filteredIncidents.map((inc) => {
                const isResolved = inc.incidentStatus === 'RESOLVED';
                const isSelected = selectedIncidentId === inc.id;
                const primaryAirport = inc.primaryAirport;
                const extraAirports = inc.affectedAirports.slice(1).map((a) => a.code);
                const locationLabel = primaryAirport
                  ? `${primaryAirport.country} · ${primaryAirport.region}`
                  : inc.impactedFIRs.length > 0
                  ? inc.impactedFIRs.join(' · ')
                  : 'Not yet verified';
                const linkedBroadcasts = broadcastsByIncidentId.get(inc.id) ?? [];

                return (
                  <article
                    key={inc.id}
                    onClick={() => setSelectedIncidentId(inc.id)}
                    className={`rounded-xl border p-5 flex flex-col justify-between gap-4 transition-colors cursor-pointer ${cardSurfaceClass(
                      inc,
                      isSelected
                    )}`}
                  >
                    <div className="space-y-3">
                      {/* 1. Severity, Verification & Incident Status Row */}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 font-mono text-xs xl:text-sm">
                          <span
                            className={`px-2.5 py-0.5 rounded border font-bold tracking-wide ${severityBadgeClass(
                              inc.severity,
                              isResolved
                            )}`}
                          >
                            {inc.severity}
                          </span>
                          <span
                            className={`px-2.5 py-0.5 rounded border font-semibold ${verificationBadgeClass(
                              inc.verificationState
                            )}`}
                          >
                            {verificationBadgeLabel(inc.verificationState)}
                          </span>
                        </div>
                        <span
                          className={`font-mono text-xs xl:text-sm font-semibold ${
                            isResolved ? 'text-emerald-300' : 'text-slate-200'
                          }`}
                        >
                          Status: {inc.incidentStatus}
                        </span>
                      </div>

                      {/* 2. Primary Airport / Location */}
                      <div className="space-y-0.5">
                        <div className="text-lg xl:text-xl font-bold text-white tracking-tight leading-snug flex flex-wrap items-baseline gap-x-2">
                          {primaryAirport ? (
                            <>
                              <span className="font-mono text-sky-300">{primaryAirport.code}</span>
                              <span className="text-slate-600">—</span>
                              <span>{primaryAirport.name}</span>
                              {extraAirports.length > 0 && (
                                <span className="text-xs xl:text-sm font-mono font-normal text-slate-300">
                                  (+{extraAirports.length}: {extraAirports.slice(0, 4).join(', ')})
                                </span>
                              )}
                            </>
                          ) : (
                            <span className="flex items-center gap-1.5">
                              <MapPin className="w-4 h-4 text-sky-400 shrink-0" />
                              <span>Regional / Multi-Hub Airspace</span>
                            </span>
                          )}
                        </div>
                        <div className="text-xs sm:text-sm text-slate-400">
                          {locationLabel}
                        </div>
                      </div>

                      {/* 3. Headline & Summary */}
                      <div className="space-y-1.5 pt-2.5 border-t border-slate-800/90">
                        <h3 className="text-base xl:text-lg font-semibold text-white leading-snug">
                          {inc.headline}
                        </h3>
                        <p className="text-xs sm:text-sm text-slate-300 leading-relaxed line-clamp-2">
                          {inc.summary}
                        </p>
                      </div>
                    </div>

                    {/* 4. Structured Operational Metadata (TV-Legible) */}
                    <div className="space-y-3 pt-3 border-t border-slate-800">
                      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2.5 text-sm">
                        <div>
                          <dt className="text-xs text-slate-400">Disruption Type</dt>
                          <dd className="text-slate-100 font-medium">{inc.disruptionType}</dd>
                        </div>

                        <div>
                          <dt className="text-xs text-slate-400">Operational Impact</dt>
                          <dd
                            className={`font-mono tabular-nums ${
                              inc.delayCancellationVerified
                                ? 'text-white font-semibold'
                                : inc.delayCancellationSummary === 'Not yet verified'
                                ? 'text-amber-200/90'
                                : 'text-slate-200'
                            }`}
                          >
                            {inc.delayCancellationSummary}
                          </dd>
                        </div>

                        <div>
                          <dt className="text-xs text-slate-400 flex items-center gap-1">
                            <Plane className="w-3.5 h-3.5 text-slate-500" />
                            <span>Airlines Affected</span>
                          </dt>
                          <dd
                            className={
                              inc.affectedAirlines.length > 0
                                ? 'text-slate-100 font-medium'
                                : 'text-amber-200/90'
                            }
                          >
                            {inc.affectedAirlines.length > 0
                              ? inc.affectedAirlines.join(', ')
                              : 'Not yet verified'}
                          </dd>
                        </div>

                        <div>
                          <dt className="text-xs text-slate-400">Verification Confidence</dt>
                          <dd className="text-slate-100">{inc.verificationConfidence}</dd>
                        </div>

                        <div>
                          <dt className="text-xs text-slate-400">Source Attribution</dt>
                          <dd
                            className="text-slate-200 truncate"
                            title={inc.verifiedBy.join(' · ') || inc.sourceAttribution}
                          >
                            {inc.verifiedBy.length > 1
                              ? inc.verifiedBy.join(' · ')
                              : inc.sourceAttribution}
                          </dd>
                        </div>

                        <div>
                          <dt className="text-xs text-slate-400 flex items-center gap-1">
                            <Clock className="w-3.5 h-3.5 text-slate-500" />
                            <span>
                              {inc.lastVerifiedAt ? 'Last Verified' : 'Verification Timestamp'}
                            </span>
                          </dt>
                          <dd className="font-mono tabular-nums text-slate-200 text-xs sm:text-sm">
                            {inc.lastVerifiedAt
                              ? formatUtcTimestamp(inc.lastVerifiedAt)
                              : `Not yet verified (Reported ${formatUtcShort(inc.reportedAt)})`}
                          </dd>
                        </div>
                      </dl>

                      {/* 5. Linked Management Action / Internal Instruction Status */}
                      {(linkedBroadcasts.length > 0 || inc.recommendedAction) && (
                        <div className="rounded-lg border border-slate-800 bg-[#09101b] px-3 py-2 text-xs space-y-1">
                          {linkedBroadcasts.length > 0 ? (
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-sky-300 font-semibold flex items-center gap-1.5">
                                <Megaphone className="w-3.5 h-3.5 shrink-0" />
                                <span>Management Instruction: {linkedBroadcasts[0].title}</span>
                              </span>
                              <span className="font-mono tabular-nums text-slate-200">
                                {linkedBroadcasts[0].acknowledgedCount}/
                                {linkedBroadcasts[0].totalDepartments} Acknowledged
                              </span>
                            </div>
                          ) : (
                            <div className="text-slate-300 truncate">
                              <span className="text-slate-400 font-medium">Guidance: </span>
                              {inc.recommendedAction}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </main>

      <footer className="border-t border-slate-800 py-3.5 px-4 sm:px-6 xl:px-8 text-center text-xs text-slate-400">
        BCD Global Operations · SkyAlert | Disruption Management System · Read-Only Operational Wallboard
      </footer>
    </div>
  );
};
