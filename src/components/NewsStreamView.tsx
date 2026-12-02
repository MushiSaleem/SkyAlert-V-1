import React, { useMemo, useState } from 'react';
import {
  IngestedNewsItem,
  InternalBroadcast,
  PublicSystemDaemonConfig,
  UserRole,
  WallboardVerificationState,
} from '../types/alert';
import {
  Flame,
  CloudLightning,
  ServerCrash,
  Radio,
  ShieldAlert,
  Send,
  Eye,
  CheckCircle2,
  Filter,
  Check,
  ExternalLink,
  AlertTriangle,
  Smartphone,
  Mail,
  ShieldCheck,
  RefreshCw,
  Copy,
  Activity,
  Plane,
  Megaphone,
  MapPin,
  Clock,
  UserCheck,
} from 'lucide-react';
import { formatWhatsAppNotification } from '../utils/notificationFormatters';
import {
  deriveVerificationState,
  extractAffectedAirlines,
  formatDelayCancellationSummary,
  formatDisruptionType,
  resolveAirportInfo,
} from '../utils/wallboardUtils';

interface NewsStreamViewProps {
  newsItems: IngestedNewsItem[];
  config: PublicSystemDaemonConfig;
  userRole: UserRole;
  selectedItem: IngestedNewsItem | null;
  broadcasts?: InternalBroadcast[];
  onSelectItem: (item: IngestedNewsItem) => void;
  onOpenTeamsPreview: (item: IngestedNewsItem) => void;
  onDispatchToTeams: (itemId: string) => void;
  onDispatchToWhatsApp?: (itemId: string) => void;
  onDispatchToEmail?: (itemId: string) => void;
  onResolveItem?: (itemId: string, note?: string) => void;
  onIssueBroadcast?: (item: IngestedNewsItem) => void;
  onViewBroadcasts?: () => void;
  isDispatching: string | null;
  isDispatchingWhatsApp?: string | null;
  isDispatchingEmail?: string | null;
}

function formatUtcShort(iso: string | null | undefined): string {
  if (!iso) return 'Not yet verified';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Not yet verified';
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function verificationLabel(state: WallboardVerificationState): string {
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

function verificationBadgeClasses(state: WallboardVerificationState): string {
  switch (state) {
    case 'CONFIRMED':
      return 'border-emerald-600/60 bg-emerald-950/50 text-emerald-200';
    case 'REPORTED':
      return 'border-dashed border-sky-500/60 bg-sky-950/35 text-sky-200';
    case 'UNDER_VERIFICATION':
      return 'border-dashed border-amber-500/70 bg-amber-950/40 text-amber-200';
    case 'RESOLVED':
      return 'border-emerald-600/60 bg-emerald-950/50 text-emerald-200';
  }
}

function severityBadgeClasses(severity: IngestedNewsItem['severity'], isResolved: boolean): string {
  if (isResolved) {
    return 'border-emerald-700/70 bg-emerald-950/50 text-emerald-200';
  }
  switch (severity) {
    case 'CRITICAL':
      return 'border-red-600/80 bg-red-950/70 text-red-100';
    case 'HIGH':
      return 'border-amber-600/75 bg-amber-950/60 text-amber-100';
    case 'MEDIUM':
      return 'border-sky-600/60 bg-sky-950/50 text-sky-200';
    case 'LOW':
    default:
      return 'border-slate-700 bg-slate-900 text-slate-300';
  }
}

function cardContainerClasses(
  item: IngestedNewsItem,
  isSelected: boolean
): string {
  const isResolved = item.status === 'RESOLVED';
  const topAccent = isResolved
    ? 'border-t-2 border-t-emerald-500/80'
    : item.severity === 'CRITICAL'
    ? 'border-t-2 border-t-red-500'
    : item.severity === 'HIGH'
    ? 'border-t-2 border-t-amber-500'
    : item.severity === 'MEDIUM'
    ? 'border-t-2 border-t-sky-500/80'
    : 'border-t-2 border-t-slate-600';

  if (isSelected) {
    return `${topAccent} bg-[#121e33] border-x-sky-400/50 border-b-sky-400/50 shadow-lg`;
  }
  if (isResolved) {
    return `${topAccent} bg-[#0b1420] border-x-slate-800 border-b-slate-800 hover:bg-[#0f1a29]`;
  }
  if (item.severity === 'CRITICAL') {
    return `${topAccent} bg-[#111624] border-x-red-900/60 border-b-red-900/60 hover:bg-[#151c2e]`;
  }
  return `${topAccent} bg-[#0b1220] border-x-slate-800 border-b-slate-800 hover:bg-[#10192b]`;
}

export const NewsStreamView: React.FC<NewsStreamViewProps> = ({
  newsItems,
  userRole,
  selectedItem,
  broadcasts = [],
  onSelectItem,
  onOpenTeamsPreview,
  onDispatchToTeams,
  onDispatchToWhatsApp,
  onDispatchToEmail,
  onResolveItem,
  onIssueBroadcast,
  onViewBroadcasts,
  isDispatching,
  isDispatchingWhatsApp,
  isDispatchingEmail,
}) => {
  const canOperate = userRole === 'ADMIN' || userRole === 'OPERATOR';
  const [activeTab, setActiveTab] = useState<
    'BROADCAST_OUTBOX' | 'RESOLVED' | 'TRACKED_DEDUP' | 'NOISE_QUARANTINE' | 'ALL_FEEDS'
  >('BROADCAST_OUTBOX');
  const [sourceCategoryFilter, setSourceCategoryFilter] = useState<
    'ALL' | 'JAPAN_SEISMIC' | 'GDACS_DISASTER' | 'NOAA_WEATHER' | 'IATA_OPS' | 'AIRLINE_FLEET' | 'VOLCANO' | 'PSS_IT'
  >('ALL');
  const [filterQuery, setFilterQuery] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const broadcastsByIncidentId = useMemo(() => {
    const map = new Map<string, InternalBroadcast[]>();
    for (const bc of broadcasts) {
      if (bc.status === 'CANCELLED') continue;
      const list = map.get(bc.linkedIncidentId) || [];
      list.push(bc);
      map.set(bc.linkedIncidentId, list);
    }
    return map;
  }, [broadcasts]);

  const getSourceIcon = (category: IngestedNewsItem['sourceCategory']) => {
    switch (category) {
      case 'EARTHQUAKE_SEISMIC':
        return <Activity className="w-3.5 h-3.5 text-amber-400 shrink-0" />;
      case 'IATA_AIRLINE_OPS':
        return <Plane className="w-3.5 h-3.5 text-sky-400 shrink-0" />;
      case 'VOLCANO_VAAC':
        return <Flame className="w-3.5 h-3.5 text-amber-400 shrink-0" />;
      case 'INFRASTRUCTURE':
        return <ServerCrash className="w-3.5 h-3.5 text-red-400 shrink-0" />;
      case 'METEOROLOGY':
        return <CloudLightning className="w-3.5 h-3.5 text-cyan-400 shrink-0" />;
      case 'NOTAM':
        return <ShieldAlert className="w-3.5 h-3.5 text-amber-400 shrink-0" />;
      case 'NEWS_WIRE':
      default:
        return <Radio className="w-3.5 h-3.5 text-slate-400 shrink-0" />;
    }
  };

  const filteredItems = newsItems.filter((item) => {
    if (activeTab === 'BROADCAST_OUTBOX') {
      if (item.isFilteredOut || item.isDuplicateDropped || item.status === 'RESOLVED') return false;
    } else if (activeTab === 'RESOLVED') {
      if (item.status !== 'RESOLVED') return false;
    } else if (activeTab === 'TRACKED_DEDUP') {
      if (!item.isDuplicateDropped) return false;
    } else if (activeTab === 'NOISE_QUARANTINE') {
      if (!item.isFilteredOut) return false;
    }

    if (sourceCategoryFilter === 'JAPAN_SEISMIC') {
      const isJapan =
        item.headline.toLowerCase().includes('japan') ||
        item.sourceCategory === 'EARTHQUAKE_SEISMIC' ||
        item.impactedAirports.some((a) => ['HND', 'NRT', 'SDJ', 'KIX'].includes(a));
      if (!isJapan) return false;
    } else if (sourceCategoryFilter === 'GDACS_DISASTER') {
      const isGdacs =
        item.source.toLowerCase().includes('gdacs') ||
        item.headline.toLowerCase().includes('gdacs') ||
        item.sourceCategory === 'EARTHQUAKE_SEISMIC' ||
        item.sourceCategory === 'VOLCANO_VAAC';
      if (!isGdacs) return false;
    } else if (sourceCategoryFilter === 'NOAA_WEATHER') {
      const isWeather =
        item.sourceCategory === 'METEOROLOGY' ||
        item.source.toLowerCase().includes('noaa') ||
        item.source.toLowerCase().includes('hurricane') ||
        item.source.toLowerCase().includes('observatory');
      if (!isWeather) return false;
    } else if (sourceCategoryFilter === 'IATA_OPS') {
      const isIata = item.sourceCategory === 'IATA_AIRLINE_OPS' || item.source.toLowerCase().includes('iata');
      if (!isIata) return false;
    } else if (sourceCategoryFilter === 'AIRLINE_FLEET') {
      const isFleet =
        item.headline.toLowerCase().includes('fleet') ||
        item.headline.toLowerCase().includes('airline') ||
        item.source.toLowerCase().includes('delta') ||
        item.source.toLowerCase().includes('simpleflying');
      if (!isFleet) return false;
    } else if (sourceCategoryFilter === 'VOLCANO') {
      if (item.sourceCategory !== 'VOLCANO_VAAC') return false;
    } else if (sourceCategoryFilter === 'PSS_IT') {
      const h = (item.headline + ' ' + item.source + ' ' + (item.sourceFeedKey || '')).toLowerCase();
      const isPss =
        h.includes('sabre') ||
        h.includes('amadeus') ||
        h.includes('altea') ||
        h.includes('altéa') ||
        h.includes('navitaire') ||
        h.includes('sita') ||
        h.includes('pss_it') ||
        h.includes('system outage') ||
        h.includes('it outage') ||
        h.includes('it woes');
      if (!isPss) return false;
    }

    if (filterQuery.trim()) {
      const q = filterQuery.toLowerCase();
      const matchHead = item.headline.toLowerCase().includes(q);
      const matchSource = item.source.toLowerCase().includes(q);
      const matchHub = item.impactedAirports.some((ap) => ap.toLowerCase().includes(q));
      return matchHead || matchSource || matchHub;
    }

    return true;
  });

  const outboxCount = newsItems.filter(
    (i) => !i.isFilteredOut && !i.isDuplicateDropped && i.status !== 'RESOLVED'
  ).length;
  const resolvedCount = newsItems.filter((i) => i.status === 'RESOLVED').length;
  const dedupCount = newsItems.filter((i) => i.isDuplicateDropped).length;
  const noiseCount = newsItems.filter((i) => i.isFilteredOut).length;

  const handleCopyText = (item: IngestedNewsItem) => {
    const text = formatWhatsAppNotification(item);
    navigator.clipboard.writeText(text);
    setCopiedId(item.id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  return (
    <section
      aria-label="Active Disruption Incidents"
      className="rounded-xl bg-[#0d1523] border border-slate-800 p-4 sm:p-5 md:p-6 space-y-5"
    >
      {/* Section Header & Search */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <div className="text-[11px] font-mono uppercase tracking-wider text-slate-400">
            Operational Incident Feed
          </div>
          <h2 className="text-lg md:text-xl font-semibold text-white tracking-tight">
            Active Disruptions &amp; Verification Stream
          </h2>
        </div>

        <div className="w-full lg:w-72">
          <input
            type="text"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder="Filter by airport code, headline, source..."
            className="w-full px-3.5 py-2 bg-[#08101c] border border-slate-700 rounded-lg text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-400"
          />
        </div>
      </div>

      {/* Stream Scope Tabs */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-800/80 pb-3 text-xs">
        <button
          type="button"
          onClick={() => setActiveTab('BROADCAST_OUTBOX')}
          className={`px-3 py-1.5 rounded-lg font-medium flex items-center gap-2 border transition-colors ${
            activeTab === 'BROADCAST_OUTBOX'
              ? 'bg-slate-800 border-slate-600 text-white'
              : 'bg-transparent border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
          }`}
        >
          <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
          <span>Active Incidents</span>
          <span className="font-mono text-[11px] text-slate-300 tabular-nums">{outboxCount}</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('RESOLVED')}
          className={`px-3 py-1.5 rounded-lg font-medium flex items-center gap-2 border transition-colors ${
            activeTab === 'RESOLVED'
              ? 'bg-slate-800 border-slate-600 text-white'
              : 'bg-transparent border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
          }`}
        >
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
          <span>Resolved</span>
          <span className="font-mono text-[11px] text-slate-300 tabular-nums">{resolvedCount}</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('TRACKED_DEDUP')}
          className={`px-3 py-1.5 rounded-lg font-medium flex items-center gap-2 border transition-colors ${
            activeTab === 'TRACKED_DEDUP'
              ? 'bg-slate-800 border-slate-600 text-white'
              : 'bg-transparent border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
          }`}
        >
          <ShieldCheck className="w-3.5 h-3.5 text-sky-400" />
          <span>Tracked / Suppressed</span>
          <span className="font-mono text-[11px] text-slate-300 tabular-nums">{dedupCount}</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('NOISE_QUARANTINE')}
          className={`px-3 py-1.5 rounded-lg font-medium flex items-center gap-2 border transition-colors ${
            activeTab === 'NOISE_QUARANTINE'
              ? 'bg-slate-800 border-slate-600 text-white'
              : 'bg-transparent border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
          }`}
        >
          <Filter className="w-3.5 h-3.5 text-slate-400" />
          <span>Noise Quarantine</span>
          <span className="font-mono text-[11px] text-slate-300 tabular-nums">{noiseCount}</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('ALL_FEEDS')}
          className={`px-3 py-1.5 rounded-lg font-medium flex items-center gap-2 border transition-colors ${
            activeTab === 'ALL_FEEDS'
              ? 'bg-slate-800 border-slate-600 text-white'
              : 'bg-transparent border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
          }`}
        >
          <span>All Ingested</span>
          <span className="font-mono text-[11px] text-slate-300 tabular-nums">{newsItems.length}</span>
        </button>
      </div>

      {/* Domain Quick Filters (Clean, zero emojis) */}
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="text-[11px] font-mono uppercase tracking-wider text-slate-400 mr-1">
          Domain:
        </span>
        {(
          [
            { key: 'ALL', label: 'All Feeds' },
            { key: 'JAPAN_SEISMIC', label: 'Japan Seismic' },
            { key: 'GDACS_DISASTER', label: 'GDACS Disasters' },
            { key: 'NOAA_WEATHER', label: 'NOAA Weather' },
            { key: 'IATA_OPS', label: 'IATA Operations' },
            { key: 'AIRLINE_FLEET', label: 'Airline & Fleet' },
            { key: 'VOLCANO', label: 'Volcanic Ash / VAAC' },
            { key: 'PSS_IT', label: 'Sabre / Amadeus IT' },
          ] as const
        ).map((cat) => (
          <button
            key={cat.key}
            type="button"
            onClick={() => setSourceCategoryFilter(cat.key)}
            className={`px-2.5 py-1 rounded-md border text-xs transition-colors ${
              sourceCategoryFilter === cat.key
                ? 'bg-sky-950/60 border-sky-600/60 text-sky-100 font-medium'
                : 'bg-[#09101b] border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
            }`}
          >
            {cat.label}
          </button>
        ))}
      </div>

      {/* Incident Cards Grid */}
      {filteredItems.length === 0 ? (
        <div className="rounded-lg border border-slate-800 bg-[#09101b] py-12 px-4 text-center text-sm text-slate-400">
          No incidents match the selected view. Monitoring global aviation telemetry feeds.
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {filteredItems.map((item) => {
            const isSelected = selectedItem?.id === item.id;
            const isResolved = item.status === 'RESOLVED';
            const { verificationState, verificationConfidence } = deriveVerificationState(item);
            const delaySummary = formatDelayCancellationSummary(item);
            const airlines = extractAffectedAirlines(item);
            const airports = (item.impactedAirports || [])
              .filter((c) => typeof c === 'string' && c.trim().length > 0)
              .map(resolveAirportInfo);
            const primaryAirport = airports[0] || null;
            const extraAirports = airports.slice(1).map((a) => a.code);
            const disruptionType = formatDisruptionType(item.sourceCategory);
            const linkedBroadcasts = broadcastsByIncidentId.get(item.id) || [];
            const activeBroadcast = linkedBroadcasts.find((b) => b.status === 'PUBLISHED') || linkedBroadcasts[0] || null;
            const lastUpdatedTs = formatUtcShort(item.resolvedAt || item.lastVerifiedAt || item.ingestedAt || item.publishedAt);

            return (
              <article
                key={item.id}
                onClick={() => onSelectItem(item)}
                className={`group rounded-xl border p-4 sm:p-5 flex flex-col justify-between gap-4 transition-colors cursor-pointer ${cardContainerClasses(
                  item,
                  isSelected
                )}`}
              >
                <div className="space-y-3">
                  {/* Row 1: Severity + Verification State + Incident Status */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2 font-mono">
                      <span
                        className={`px-2 py-0.5 rounded border font-bold tracking-wide ${severityBadgeClasses(
                          item.severity,
                          isResolved
                        )}`}
                      >
                        {item.severity}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded border font-semibold ${verificationBadgeClasses(
                          verificationState
                        )}`}
                      >
                        {verificationLabel(verificationState)}
                      </span>
                    </div>

                    <div className="flex items-center gap-2 font-mono text-[11px]">
                      <span
                        className={`font-semibold ${
                          isResolved
                            ? 'text-emerald-300'
                            : item.isDuplicateDropped
                            ? 'text-sky-300'
                            : item.isFilteredOut
                            ? 'text-amber-300'
                            : 'text-slate-200'
                        }`}
                      >
                        {isResolved
                          ? item.autoResolved
                            ? 'RESOLVED (AUTO)'
                            : 'RESOLVED'
                          : item.isDuplicateDropped
                          ? 'SUPPRESSED (DEDUP)'
                          : item.isFilteredOut
                          ? 'QUARANTINED'
                          : 'ACTIVE INCIDENT'}
                      </span>
                    </div>
                  </div>

                  {/* Row 2: Airport / Location + Disruption Type */}
                  <div className="flex flex-wrap items-start justify-between gap-2 pb-2.5 border-b border-slate-800/80">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-sm sm:text-base font-bold text-white leading-snug">
                        <MapPin className="w-4 h-4 text-sky-400 shrink-0" />
                        {primaryAirport ? (
                          <span className="truncate">
                            <span className="font-mono text-sky-300">{primaryAirport.code}</span>
                            <span className="text-slate-500 mx-1.5">·</span>
                            <span>{primaryAirport.name}</span>
                            {extraAirports.length > 0 && (
                              <span className="ml-1.5 text-xs font-mono font-normal text-slate-300">
                                (+{extraAirports.length}: {extraAirports.slice(0, 3).join(', ')})
                              </span>
                            )}
                          </span>
                        ) : (
                          <span>{item.impactedFIRs[0] || 'Regional / Multi-Hub Airspace'}</span>
                        )}
                      </div>
                      <div className="text-xs text-slate-400 mt-0.5 pl-5.5">
                        {primaryAirport
                          ? `${primaryAirport.country} · ${primaryAirport.region}`
                          : item.impactedFIRs.length > 0
                          ? item.impactedFIRs.join(' · ')
                          : 'Location scope not yet verified'}
                      </div>
                    </div>

                    <div className="text-xs font-medium text-slate-200 bg-[#08101d] border border-slate-800 px-2.5 py-1 rounded-md shrink-0">
                      {disruptionType}
                    </div>
                  </div>

                  {/* Row 3: Primary Headline & Operational Summary */}
                  <div className="space-y-1.5">
                    <h3 className="text-base sm:text-lg font-semibold text-white group-hover:text-sky-200 transition-colors leading-snug">
                      {item.headline}
                    </h3>
                    <p className="text-xs sm:text-sm text-slate-300 leading-relaxed line-clamp-3">
                      {item.summary}
                    </p>
                  </div>

                  {/* Resolved Details Banner */}
                  {isResolved && (
                    <div className="p-2.5 rounded-lg bg-emerald-950/25 border border-emerald-700/40 text-xs flex items-start gap-2">
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                      <div>
                        <span className="font-semibold text-emerald-200">
                          {item.autoResolved ? 'Auto-Resolved · Feed Normalized: ' : 'Resolved: '}
                        </span>
                        <span className="text-slate-300">
                          {item.resolutionNote || 'Normal flight scheduling and runway flow resumed.'}
                        </span>
                      </div>
                    </div>
                  )}

                  {/* Row 4: Structured Operational Fact Grid (Zero fabricated numbers) */}
                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2.5 rounded-lg bg-[#080f1b] border border-slate-800/80 p-3 text-xs">
                    <div>
                      <dt className="text-[11px] text-slate-400">Operational Impact</dt>
                      <dd
                        className={`mt-0.5 font-mono tabular-nums ${
                          delaySummary.verified
                            ? 'text-white font-semibold'
                            : delaySummary.text === 'Not yet verified'
                            ? 'text-amber-200/90'
                            : 'text-slate-200'
                        }`}
                      >
                        {delaySummary.text}
                      </dd>
                    </div>

                    <div>
                      <dt className="text-[11px] text-slate-400">Airlines Affected</dt>
                      <dd
                        className={`mt-0.5 ${
                          airlines.length > 0 ? 'text-slate-100 font-medium' : 'text-amber-200/90'
                        }`}
                      >
                        {airlines.length > 0 ? airlines.join(', ') : 'Not yet verified'}
                      </dd>
                    </div>

                    <div>
                      <dt className="text-[11px] text-slate-400">Source &amp; Verification Confidence</dt>
                      <dd
                        className="mt-0.5 text-slate-200 flex items-center gap-1.5 truncate"
                        title={`${(item.verifiedBy && item.verifiedBy.length > 0 ? item.verifiedBy : [item.source]).join(' · ')} — ${verificationConfidence}`}
                      >
                        {getSourceIcon(item.sourceCategory)}
                        <span className="truncate">
                          {item.verifiedBy && item.verifiedBy.length > 1
                            ? `${item.verifiedBy.join(' + ')} · ${verificationConfidence}`
                            : `${item.source} · ${verificationConfidence}`}
                        </span>
                      </dd>
                    </div>

                    <div>
                      <dt className="text-[11px] text-slate-400">Last Updated</dt>
                      <dd className="mt-0.5 font-mono tabular-nums text-slate-200 flex items-center gap-1">
                        <Clock className="w-3 h-3 text-slate-400 shrink-0" />
                        <span>{lastUpdatedTs}</span>
                        {item.notamCode && (
                          <span className="text-slate-400 ml-1">· {item.notamCode}</span>
                        )}
                      </dd>
                    </div>
                  </dl>

                  {/* Row 5: Management Action / Internal Broadcast Response Status */}
                  {(activeBroadcast || item.recommendedAction) && (
                    <div
                      className={`rounded-lg border px-3 py-2.5 text-xs space-y-1.5 ${
                        activeBroadcast
                          ? 'border-sky-700/50 bg-sky-950/25'
                          : 'border-slate-800 bg-[#09101b]'
                      }`}
                    >
                      {activeBroadcast ? (
                        <>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-sky-200 flex items-center gap-1.5">
                              <Megaphone className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                              <span>Internal Instruction: {activeBroadcast.title}</span>
                            </span>
                            <span className="font-mono text-[11px] text-slate-200 tabular-nums">
                              {activeBroadcast.summary.acknowledgedCount}/
                              {activeBroadcast.summary.totalRecipients} Acknowledged
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                            <span
                              className={
                                activeBroadcast.summary.outstandingCount > 0
                                  ? 'text-amber-200 font-mono'
                                  : 'text-emerald-300 font-mono'
                              }
                            >
                              {activeBroadcast.summary.outstandingCount > 0
                                ? `Outstanding: ${activeBroadcast.summary.outstandingDepartments.join(', ')}`
                                : 'All target departments acknowledged'}
                            </span>
                            {onViewBroadcasts && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onViewBroadcasts();
                                }}
                                className="text-sky-300 hover:text-white underline font-medium"
                              >
                                Manage Broadcast
                              </button>
                            )}
                          </div>
                        </>
                      ) : (
                        <div className="flex items-start justify-between gap-2">
                          <div className="text-slate-300">
                            <span className="text-slate-400 font-medium">Recommended Action: </span>
                            <span>{item.recommendedAction}</span>
                          </div>
                          {canOperate && onIssueBroadcast && !isResolved && !item.isFilteredOut && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onIssueBroadcast(item);
                              }}
                              className="px-2 py-1 rounded bg-sky-950/70 hover:bg-sky-900 border border-sky-700/60 text-sky-200 text-[11px] font-medium whitespace-nowrap shrink-0"
                            >
                              Issue Instruction
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Row 5b: Lifecycle Attribution & Audit Trail */}
                  {(item.createdBy || item.updatedBy || item.resolvedBy || (item.auditHistory && item.auditHistory.length > 0)) && (
                    <div
                      className="rounded-lg border border-slate-800/80 bg-[#080f1c] px-3 py-2 text-[11px] text-slate-400 space-y-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {(item.createdBy || item.updatedBy || item.resolvedBy) && (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono">
                          <span className="inline-flex items-center gap-1 text-slate-300">
                            <UserCheck className="w-3 h-3 text-sky-400 shrink-0" />
                            <span>
                              {item.createdBy
                                ? `Recorded: ${item.createdByDisplayName || item.createdBy}`
                                : `Updated: ${item.updatedByDisplayName || item.updatedBy}`}
                            </span>
                          </span>
                          {item.updatedBy && item.createdBy && (
                            <span>
                              Last transition: {item.updatedByDisplayName || item.updatedBy}
                            </span>
                          )}
                          {item.resolvedBy && (
                            <span className="text-emerald-300">
                              Resolved by: {item.resolvedByDisplayName || item.resolvedBy}
                            </span>
                          )}
                        </div>
                      )}
                      {item.auditHistory && item.auditHistory.length > 0 && (
                        <div className="text-[10px] font-mono text-slate-400 truncate">
                          Latest audit: {item.auditHistory[item.auditHistory.length - 1].action} ·{' '}
                          {item.auditHistory[item.auditHistory.length - 1].actorDisplayName} ·{' '}
                          {formatUtcShort(item.auditHistory[item.auditHistory.length - 1].timestamp)}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Card Footer: Channel Outbox Status & Actions */}
                <div
                  className="pt-3 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  {/* External Dispatch Status Indicators */}
                  <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${
                        item.whatsAppDispatch?.dispatched
                          ? 'border-emerald-700/60 bg-emerald-950/35 text-emerald-200'
                          : item.whatsAppDispatch?.status === 'LINK_GENERATED'
                          ? 'border-sky-700/60 bg-sky-950/35 text-sky-200'
                          : item.whatsAppDispatch?.status === 'REQUEST_FAILED'
                          ? 'border-red-700/60 bg-red-950/35 text-red-200'
                          : 'border-slate-800 bg-[#08101c] text-slate-400'
                      }`}
                      title={item.whatsAppDispatch?.responseDetail || undefined}
                    >
                      <Smartphone className="w-3 h-3 shrink-0" />
                      <span>
                        WA:{' '}
                        {item.whatsAppDispatch?.dispatched
                          ? 'Sent'
                          : item.whatsAppDispatch?.status === 'LINK_GENERATED'
                          ? 'Link Ready'
                          : item.whatsAppDispatch?.status === 'REQUEST_FAILED'
                          ? 'Failed'
                          : item.isDuplicateDropped
                          ? 'Suppressed'
                          : 'Unconfigured'}
                      </span>
                      {item.whatsAppDispatch?.status === 'LINK_GENERATED' &&
                        item.whatsAppDispatch.clickToChatUrl?.startsWith('https://wa.me/') && (
                          <a
                            href={item.whatsAppDispatch.clickToChatUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center text-sky-200 underline hover:text-white ml-1"
                            title="Open WhatsApp Click-to-Chat draft"
                          >
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                    </span>

                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${
                        item.teamsDispatch?.dispatched
                          ? 'border-indigo-600/60 bg-indigo-950/40 text-indigo-200'
                          : item.teamsDispatch?.status === 'REQUEST_FAILED'
                          ? 'border-red-700/60 bg-red-950/35 text-red-200'
                          : 'border-slate-800 bg-[#08101c] text-slate-400'
                      }`}
                      title={item.teamsDispatch?.responseDetail || undefined}
                    >
                      <Send className="w-3 h-3 shrink-0" />
                      <span>
                        Teams:{' '}
                        {item.teamsDispatch?.dispatched
                          ? 'Sent'
                          : item.teamsDispatch?.status === 'REQUEST_FAILED'
                          ? 'Failed'
                          : item.isDuplicateDropped
                          ? 'Suppressed'
                          : 'Unconfigured'}
                      </span>
                    </span>

                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${
                        item.emailDispatch?.dispatched
                          ? 'border-sky-700/60 bg-sky-950/35 text-sky-200'
                          : item.emailDispatch?.status === 'REQUEST_FAILED'
                          ? 'border-red-700/60 bg-red-950/35 text-red-200'
                          : 'border-slate-800 bg-[#08101c] text-slate-400'
                      }`}
                      title={item.emailDispatch?.responseDetail || 'Email transport not configured'}
                    >
                      <Mail className="w-3 h-3 shrink-0" />
                      <span>
                        Email:{' '}
                        {item.emailDispatch?.dispatched
                          ? 'Sent'
                          : item.emailDispatch?.status === 'REQUEST_FAILED'
                          ? 'Failed'
                          : item.isDuplicateDropped
                          ? 'Suppressed'
                          : 'Unconfigured'}
                      </span>
                    </span>
                  </div>

                  {/* Operator Actions */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleCopyText(item)}
                      className="px-2.5 py-1 rounded-md bg-[#08101c] hover:bg-slate-800 text-slate-300 hover:text-white text-[11px] flex items-center gap-1 border border-slate-700 transition-colors"
                      title="Copy alert briefing text"
                    >
                      {copiedId === item.id ? (
                        <Check className="w-3 h-3 text-emerald-400" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                      <span>{copiedId === item.id ? 'Copied' : 'Copy'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => onOpenTeamsPreview(item)}
                      className="px-2.5 py-1 rounded-md bg-[#08101c] hover:bg-slate-800 text-slate-300 hover:text-white text-[11px] flex items-center gap-1 border border-slate-700 transition-colors"
                    >
                      <Eye className="w-3 h-3 text-slate-400" />
                      <span>Preview Card</span>
                    </button>

                    {canOperate && onResolveItem && item.status !== 'RESOLVED' && !item.isFilteredOut && (
                      <button
                        type="button"
                        onClick={() => onResolveItem(item.id)}
                        className="px-2.5 py-1 rounded-md bg-emerald-950/50 hover:bg-emerald-900/60 text-emerald-200 border border-emerald-700/60 text-[11px] flex items-center gap-1 transition-colors"
                        title="Mark this disruption as resolved"
                      >
                        <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                        <span>Mark Resolved</span>
                      </button>
                    )}

                    {canOperate && onDispatchToWhatsApp && (
                      <button
                        type="button"
                        onClick={() => onDispatchToWhatsApp(item.id)}
                        disabled={isDispatchingWhatsApp === item.id}
                        className="px-2.5 py-1 rounded-md bg-[#08101c] hover:bg-emerald-950/50 text-emerald-200 border border-slate-700 hover:border-emerald-700/60 text-[11px] flex items-center gap-1 transition-colors disabled:opacity-50"
                      >
                        {isDispatchingWhatsApp === item.id ? (
                          <RefreshCw className="w-3 h-3 animate-spin" />
                        ) : (
                          <Smartphone className="w-3 h-3 text-emerald-400" />
                        )}
                        <span>Push WhatsApp</span>
                      </button>
                    )}

                    {canOperate && (
                      <button
                        type="button"
                        onClick={() => onDispatchToTeams(item.id)}
                        disabled={isDispatching === item.id}
                        className="px-2.5 py-1 rounded-md bg-[#08101c] hover:bg-indigo-950/60 text-indigo-200 border border-slate-700 hover:border-indigo-600/60 text-[11px] flex items-center gap-1 transition-colors disabled:opacity-50"
                      >
                        {isDispatching === item.id ? (
                          <RefreshCw className="w-3 h-3 animate-spin" />
                        ) : (
                          <Send className="w-3 h-3 text-indigo-400" />
                        )}
                        <span>Push Teams</span>
                      </button>
                    )}

                    {canOperate && onDispatchToEmail && (
                      <button
                        type="button"
                        onClick={() => onDispatchToEmail(item.id)}
                        disabled={isDispatchingEmail === item.id}
                        className="px-2.5 py-1 rounded-md bg-[#08101c] hover:bg-sky-950/50 text-sky-200 border border-slate-700 hover:border-sky-700/60 text-[11px] flex items-center gap-1 transition-colors disabled:opacity-50"
                      >
                        {isDispatchingEmail === item.id ? (
                          <RefreshCw className="w-3 h-3 animate-spin" />
                        ) : (
                          <Mail className="w-3 h-3 text-sky-400" />
                        )}
                        <span>Push Email</span>
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};
