import React from 'react';
import { AuthSessionUser, PublicSystemDaemonConfig, SystemDaemonStats } from '../types/alert';
import {
  Sliders,
  Plus,
  RotateCcw,
  RefreshCw,
  Power,
  Globe,
  Volume2,
  VolumeX,
  LogOut,
  Monitor,
  Radio,
} from 'lucide-react';

interface SystemHeaderProps {
  config: PublicSystemDaemonConfig;
  stats: SystemDaemonStats;
  currentUser: AuthSessionUser;
  isPolling: boolean;
  isFetchingLive?: boolean;
  onToggleArmed: () => void;
  onToggleSound: () => void;
  onTriggerPoll: () => void;
  onFetchLiveFeeds: () => void;
  onOpenConfigModal: () => void;
  onOpenIngestModal: () => void;
  onResetSystem: () => void;
  onLogout: () => void;
  onOpenWallboard?: () => void;
}

export const SystemHeader: React.FC<SystemHeaderProps> = ({
  config,
  currentUser,
  isPolling,
  isFetchingLive = false,
  onToggleArmed,
  onToggleSound,
  onTriggerPoll,
  onFetchLiveFeeds,
  onOpenConfigModal,
  onOpenIngestModal,
  onResetSystem,
  onLogout,
  onOpenWallboard,
}) => {
  const isAdmin = currentUser.role === 'ADMIN';
  const canOperate = currentUser.role === 'ADMIN' || currentUser.role === 'OPERATOR';

  return (
    <header className="sticky top-0 z-40 border-b border-slate-800 bg-[#0a111e]/95 backdrop-blur-md px-3 sm:px-6 lg:px-8 py-3">
      <div className="max-w-[1440px] mx-auto flex flex-wrap items-center justify-between gap-2.5 sm:gap-4">
        {/* Zone 1: Corporate Aviation Ops Identity */}
        <div className="flex items-center gap-3 min-w-0">
          <a
            href="/"
            className="flex items-baseline gap-2 text-base sm:text-lg font-bold tracking-tight text-white whitespace-nowrap"
          >
            <span>SkyAlert</span>
            <span className="hidden 2xl:inline font-medium text-slate-400 text-xs sm:text-sm">
              Disruption Management System
            </span>
          </a>

          <span
            className={`hidden xl:inline-flex items-center gap-1.5 border-l border-slate-800 pl-3 text-xs font-mono tabular-nums whitespace-nowrap ${
              config.systemArmed ? 'text-emerald-300' : 'text-amber-300'
            }`}
          >
            <Radio className="w-3.5 h-3.5 shrink-0" />
            <span>
              {config.systemArmed ? `Polling Active · ${config.pollingIntervalSeconds}s` : 'Polling Paused'}
            </span>
          </span>
        </div>

        {/* Zone 2: Clean Operational Controls (Zero horizontal overflow) */}
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <div
            className="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#0e1726] border border-slate-800 text-xs font-mono text-slate-300"
            title={`Signed in as ${currentUser.username} (${currentUser.role})`}
          >
            <span className="text-slate-200">{currentUser.username}</span>
            <span className="text-sky-300 font-semibold">{currentUser.role}</span>
          </div>

          {onOpenWallboard && (
            <button
              type="button"
              onClick={onOpenWallboard}
              className="px-2.5 sm:px-3 py-1.5 rounded-lg bg-[#111b2d] hover:bg-[#17253d] text-slate-100 border border-slate-700 text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap"
              title="Open BCD Global Operations Wallboard (/wallboard)"
            >
              <Monitor className="w-3.5 h-3.5 text-sky-400 shrink-0" />
              <span>Wallboard</span>
            </button>
          )}

          {canOperate && (
            <>
              <button
                type="button"
                onClick={onFetchLiveFeeds}
                disabled={isFetchingLive}
                className="px-2.5 sm:px-3 py-1.5 rounded-lg bg-sky-950/60 hover:bg-sky-900/70 text-sky-200 border border-sky-700/60 text-xs font-medium flex items-center gap-1.5 transition-colors disabled:opacity-50 whitespace-nowrap"
                title="Fetch live aviation feeds"
              >
                <Globe className={`w-3.5 h-3.5 shrink-0 ${isFetchingLive ? 'animate-spin text-sky-300' : 'text-sky-300'}`} />
                <span className="hidden sm:inline">{isFetchingLive ? 'Checking...' : 'Fetch Live Feeds'}</span>
              </button>

              <button
                type="button"
                onClick={onTriggerPoll}
                disabled={isPolling}
                className="px-2.5 sm:px-3 py-1.5 rounded-lg bg-[#0e1726] hover:bg-slate-800 text-slate-200 border border-slate-700 text-xs font-medium flex items-center gap-1.5 transition-colors disabled:opacity-50 whitespace-nowrap"
                title="Poll global feeds immediately"
              >
                <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${isPolling ? 'animate-spin text-slate-300' : ''}`} />
                <span className="hidden md:inline">Poll Now</span>
              </button>

              <button
                type="button"
                onClick={onOpenIngestModal}
                className="px-2.5 sm:px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-white text-slate-950 font-semibold text-xs transition-colors flex items-center gap-1.5 whitespace-nowrap"
                title="Manually ingest an unverified disruption report"
              >
                <Plus className="w-3.5 h-3.5 shrink-0" />
                <span>Ingest Alert</span>
              </button>
            </>
          )}

          {isAdmin && (
            <button
              type="button"
              onClick={onToggleArmed}
              className={`px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 border transition-colors whitespace-nowrap ${
                config.systemArmed
                  ? 'bg-emerald-950/50 border-emerald-700/60 text-emerald-200 hover:bg-emerald-900/60'
                  : 'bg-[#0e1726] border-slate-700 text-slate-300 hover:text-white'
              }`}
              title={config.systemArmed ? 'Pause Wire Polling' : 'Resume Wire Polling'}
            >
              <Power className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden xl:inline">{config.systemArmed ? 'Armed' : 'Paused'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={onToggleSound}
            className={`p-1.5 sm:px-2.5 sm:py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 border transition-colors whitespace-nowrap ${
              config.soundAlertEnabled
                ? 'bg-[#0e1726] border-slate-700 text-slate-200 hover:bg-slate-800'
                : 'bg-amber-950/40 border-amber-700/60 text-amber-200 hover:bg-amber-900/50'
            }`}
            title={config.soundAlertEnabled ? 'Notification sound is ON. Click to mute.' : 'Notification sound is MUTED. Click to turn on.'}
          >
            {config.soundAlertEnabled ? (
              <Volume2 className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <VolumeX className="w-3.5 h-3.5 shrink-0 text-amber-300" />
            )}
            <span className="hidden xl:inline">{config.soundAlertEnabled ? 'Sound On' : 'Muted'}</span>
          </button>

          {isAdmin && (
            <>
              <button
                type="button"
                onClick={onOpenConfigModal}
                className="p-1.5 sm:p-2 rounded-lg bg-[#0e1726] hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-700 transition-colors"
                title="Pipeline & Threshold Settings"
              >
                <Sliders className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                onClick={onResetSystem}
                className="p-1.5 sm:p-2 rounded-lg bg-[#0e1726] hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-700 transition-colors"
                title="Reset Feeds to Baseline"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            </>
          )}

          <button
            type="button"
            onClick={onLogout}
            className="p-1.5 sm:px-2.5 sm:py-1.5 rounded-lg bg-[#0e1726] hover:bg-red-950/60 text-slate-300 hover:text-red-200 border border-slate-700 hover:border-red-800 transition-colors flex items-center gap-1.5 text-xs font-medium whitespace-nowrap"
            title="Sign Out"
          >
            <LogOut className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden xl:inline">Sign Out</span>
          </button>
        </div>
      </div>
    </header>
  );
};
