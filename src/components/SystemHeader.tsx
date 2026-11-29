import React from 'react';
import { AuthSessionUser, PublicSystemDaemonConfig, SystemDaemonStats } from '../types/alert';
import {
  Sliders,
  Sparkles,
  RotateCcw,
  RefreshCw,
  Power,
  ShieldCheck,
  Globe,
  Volume2,
  VolumeX,
  LogOut,
  UserCheck,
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
}) => {
  const isAdmin = currentUser.role === 'ADMIN';
  const canOperate = currentUser.role === 'ADMIN' || currentUser.role === 'OPERATOR';

  return (
    <header className="sticky top-0 z-40 border-b border-white/[0.08] bg-[#07080d]/80 backdrop-blur-2xl px-4 sm:px-8 py-3.5 transition-all">
      <div className="max-w-7xl mx-auto flex items-center justify-between gap-4">
        {/* Zone 1: Brand wordmark */}
        <div className="flex items-center gap-3 shrink-0">
          <a href="/" className="text-base sm:text-lg font-semibold tracking-tight text-white whitespace-nowrap">
            SkyAlert <span className="font-normal text-slate-400 text-xs sm:text-sm">· Disruption Management System</span>
          </a>
          <span
            className="hidden lg:inline-flex items-center gap-1.5 text-xs text-slate-400 border-l border-white/[0.1] pl-3"
            title="Global Disruption Intelligence & Management Platform"
          >
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
            <span>Centralized DMS</span>
          </span>
        </div>

        {/* Zone 2: Quick Status Links (Redacted state only) */}
        <nav className="hidden xl:flex items-center gap-5 text-xs text-slate-400">
          <span className="hover:text-white transition-colors cursor-default">
            WhatsApp {config.secrets.whatsAppPhone.configured ? `· ${config.secrets.whatsAppPhone.masked}` : '· Not Configured'}
          </span>
          <span className="hover:text-white transition-colors cursor-default">
            MS Teams {config.secrets.msTeamsWebhookUrl.configured ? '· Linked' : '· Not Configured'}
          </span>
          <span className="hover:text-white transition-colors cursor-default">
            Email {config.secrets.emailRecipients.configured ? '· Transport Unwired' : '· Not Configured'}
          </span>
          <span className="text-sky-400 cursor-default">
            Dedup · {config.dedupEnabled ? 'Armed' : 'Off'}
          </span>
        </nav>

        {/* Zone 3: Primary Actions */}
        <div className="flex items-center gap-2 shrink-0">
          <span className="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-white/[0.04] border border-white/[0.08] text-[11px] font-mono text-slate-300">
            <UserCheck className="w-3 h-3 text-cyan-400" />
            <span>{currentUser.username}</span>
            <span className="text-cyan-400 font-semibold">({currentUser.role})</span>
          </span>

          {isAdmin && (
            <button
              onClick={onToggleArmed}
              className={`px-3 py-1.5 rounded-xl text-xs font-medium flex items-center gap-1.5 border transition-all ${
                config.systemArmed
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/20'
                  : 'bg-white/[0.04] border-white/[0.1] text-slate-400 hover:text-white'
              }`}
              title={config.systemArmed ? 'Pause Wire Polling' : 'Resume Wire Polling'}
            >
              <Power className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{config.systemArmed ? 'Armed' : 'Paused'}</span>
            </button>
          )}

          {/* Sound Mute / Unmute Button */}
          <button
            onClick={onToggleSound}
            className={`px-3 py-1.5 rounded-xl text-xs font-medium flex items-center gap-1.5 border transition-all ${
              config.soundAlertEnabled
                ? 'bg-white/[0.04] border-white/[0.1] text-slate-300 hover:text-white hover:bg-white/[0.08]'
                : 'bg-amber-500/15 border-amber-500/35 text-amber-300 hover:bg-amber-500/25'
            }`}
            title={config.soundAlertEnabled ? 'Notification sound is ON. Click to mute.' : 'Notification sound is MUTED. Click to turn on.'}
          >
            {config.soundAlertEnabled ? (
              <>
                <Volume2 className="w-3.5 h-3.5 text-slate-300" />
                <span className="hidden sm:inline">Sound On</span>
              </>
            ) : (
              <>
                <VolumeX className="w-3.5 h-3.5 text-amber-400" />
                <span className="hidden sm:inline">Sound Off</span>
              </>
            )}
          </button>

          {canOperate && (
            <>
              <button
                onClick={onFetchLiveFeeds}
                disabled={isFetchingLive}
                className="px-3 py-1.5 rounded-xl bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 text-xs font-medium flex items-center gap-1.5 transition-colors disabled:opacity-50"
                title="Fetch live aviation feeds"
              >
                <Globe className={`w-3.5 h-3.5 ${isFetchingLive ? 'animate-spin text-cyan-400' : 'text-cyan-400'}`} />
                <span className="hidden sm:inline">{isFetchingLive ? 'Checking Feeds...' : 'Fetch Live Feeds'}</span>
              </button>

              <button
                onClick={onTriggerPoll}
                disabled={isPolling}
                className="px-3 py-1.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] text-slate-200 border border-white/[0.1] text-xs font-medium flex items-center gap-1.5 transition-colors disabled:opacity-50"
                title="Poll global feeds immediately"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isPolling ? 'animate-spin text-slate-400' : ''}`} />
                <span className="hidden sm:inline">Poll Now</span>
              </button>

              <button
                onClick={onOpenIngestModal}
                className="px-3.5 py-1.5 rounded-xl bg-white text-slate-950 font-medium text-xs hover:bg-slate-200 transition-colors flex items-center gap-1.5 shadow-sm"
              >
                <Sparkles className="w-3.5 h-3.5 text-slate-950" />
                <span>Ingest Alert</span>
              </button>
            </>
          )}

          {isAdmin && (
            <>
              <button
                onClick={onOpenConfigModal}
                className="p-2 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] text-slate-300 hover:text-white border border-white/[0.08] transition-colors"
                title="Pipeline & Threshold Settings"
              >
                <Sliders className="w-3.5 h-3.5" />
              </button>

              <button
                onClick={onResetSystem}
                className="p-2 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] text-slate-400 hover:text-white border border-white/[0.08] transition-colors"
                title="Reset Feeds to Baseline"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            </>
          )}

          <button
            onClick={onLogout}
            className="p-2 rounded-xl bg-white/[0.04] hover:bg-red-950/50 text-slate-400 hover:text-red-300 border border-white/[0.08] transition-colors"
            title="Sign Out"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </header>
  );
};
