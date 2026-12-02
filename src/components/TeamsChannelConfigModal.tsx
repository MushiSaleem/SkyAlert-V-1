import React, { useState, useEffect } from 'react';
import { ConfigUpdatePayload, PublicSystemDaemonConfig, IngestedNewsItem, UserRole } from '../types/alert';
import {
  X,
  Check,
  Send,
  AlertTriangle,
  Info,
  ShieldCheck,
  Save,
  Trash2,
  Lock,
} from 'lucide-react';

interface TeamsChannelConfigModalProps {
  config: PublicSystemDaemonConfig;
  userRole: UserRole;
  sampleItem?: IngestedNewsItem;
  isOpen: boolean;
  onClose: () => void;
  onSaveConfig: (patch: ConfigUpdatePayload) => Promise<void>;
  onTestTeamsWebhook: (webhookUrl?: string) => Promise<{ receipt?: { dispatched: boolean; responseDetail?: string }; error?: string }>;
}

export const TeamsChannelConfigModal: React.FC<TeamsChannelConfigModalProps> = ({
  config,
  userRole,
  isOpen,
  onClose,
  onSaveConfig,
  onTestTeamsWebhook,
}) => {
  const isAdmin = userRole === 'ADMIN';
  const [newWebhookInput, setNewWebhookInput] = useState('');
  const [minSeverity, setMinSeverity] = useState<'MEDIUM' | 'HIGH' | 'CRITICAL'>(config.minSeverity);
  const [minFlightImpact, setMinFlightImpact] = useState<number>(config.minFlightImpact);
  const [autoDispatchTeams, setAutoDispatchTeams] = useState<boolean>(config.autoDispatchTeams);
  const [dedupEnabled, setDedupEnabled] = useState<boolean>(config.dedupEnabled);
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; detail: string } | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [savedSuccess, setSavedSuccess] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setMinSeverity(config.minSeverity);
      setMinFlightImpact(config.minFlightImpact);
      setAutoDispatchTeams(config.autoDispatchTeams);
      setDedupEnabled(config.dedupEnabled);
      setNewWebhookInput('');
      setTestResult(null);
    }
  }, [isOpen, config.minSeverity, config.minFlightImpact, config.autoDispatchTeams, config.dedupEnabled]);

  if (!isOpen) return null;

  const handleSave = async () => {
    if (!isAdmin) {
      setTestResult({
        success: false,
        detail: 'Administrator privileges are required to update pipeline settings.',
      });
      return;
    }
    setIsSaving(true);
    setTestResult(null);
    try {
      const payload: ConfigUpdatePayload = {
        minSeverity,
        minFlightImpact,
        autoDispatchTeams,
        dedupEnabled,
      };
      if (newWebhookInput.trim()) {
        payload.msTeamsWebhookUrl = newWebhookInput.trim();
      }
      await onSaveConfig(payload);
      setNewWebhookInput('');
      setSavedSuccess(true);
      setTimeout(() => setSavedSuccess(false), 2000);
    } catch (err: unknown) {
      setTestResult({
        success: false,
        detail: err instanceof Error ? err.message : 'Unable to save settings.',
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleClearWebhook = async () => {
    if (!isAdmin) {
      setTestResult({
        success: false,
        detail: 'Administrator privileges are required to clear the stored webhook.',
      });
      return;
    }
    setIsSaving(true);
    setTestResult(null);
    try {
      await onSaveConfig({ clearSecrets: ['msTeamsWebhookUrl'] });
      setNewWebhookInput('');
      setTestResult({ success: true, detail: 'Stored MS Teams webhook cleared from server.' });
    } catch (err: unknown) {
      setTestResult({
        success: false,
        detail: err instanceof Error ? err.message : 'Unable to clear stored MS Teams webhook.',
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleTestPing = async () => {
    if (!isAdmin) {
      setTestResult({
        success: false,
        detail: 'Administrator privileges are required to run webhook ping tests.',
      });
      return;
    }
    const candidate = newWebhookInput.trim();
    if (!candidate && !config.secrets.msTeamsWebhookUrl.configured) {
      setTestResult({
        success: false,
        detail: 'Please enter a valid MS Teams Webhook URL first.',
      });
      return;
    }

    setIsTesting(true);
    setTestResult(null);
    try {
      const res = await onTestTeamsWebhook(candidate || undefined);
      if (res.error) {
        setTestResult({ success: false, detail: res.error });
      } else {
        setTestResult({
          success: !!res.receipt?.dispatched,
          detail: res.receipt?.responseDetail || 'Completed ping test.',
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setTestResult({ success: false, detail: msg });
    } finally {
      setIsTesting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 bg-slate-950/80 backdrop-blur-md font-mono animate-in fade-in duration-200">
      <div className="relative w-full max-w-2xl max-h-[92vh] flex flex-col rounded-2xl border border-cyan-950 bg-[#040813] shadow-2xl overflow-hidden text-xs text-slate-300">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4 bg-slate-950/80">
          <div>
            <h2 className="text-sm sm:text-base font-bold text-white flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-[#5059C9]"></span>
              Microsoft Teams Channel Notification Setup
            </h2>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Target MS Teams channel endpoint for SkyAlert Disruption Management System alerts
            </p>
          </div>

          <button
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {!isAdmin && (
            <div className="p-3 rounded-xl border border-amber-500/40 bg-amber-950/30 text-amber-200 flex items-center gap-2 text-[11px]">
              <Lock className="w-4 h-4 text-amber-400 shrink-0" />
              <span>
                Read-only view ({userRole}). Administrator privileges are required to modify or test MS Teams channel settings.
              </span>
            </div>
          )}

          {/* Webhook URL Input */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="block text-white font-bold">
                MS Teams Incoming Webhook / Workflow URL (HTTPS):
              </label>
              {config.secrets.msTeamsWebhookUrl.configured && (
                <span className="text-[11px] text-emerald-400">
                  Saved: {config.secrets.msTeamsWebhookUrl.masked}
                </span>
              )}
            </div>
            <div className="flex gap-2">
              <input
                type="url"
                disabled={!isAdmin}
                value={newWebhookInput}
                onChange={(e) => setNewWebhookInput(e.target.value)}
                placeholder={
                  config.secrets.msTeamsWebhookUrl.configured
                    ? `Configured (${config.secrets.msTeamsWebhookUrl.masked}) — paste new URL to rotate`
                    : 'https://company.webhook.office.com/webhookb2/...'
                }
                className="flex-1 bg-slate-950 border border-slate-800 focus:border-[#5059C9] text-white rounded-lg px-3 py-2 text-xs outline-none disabled:opacity-50"
              />
              {isAdmin && (
                <button
                  type="button"
                  onClick={handleTestPing}
                  disabled={isTesting || isSaving || (!newWebhookInput.trim() && !config.secrets.msTeamsWebhookUrl.configured)}
                  className="px-3.5 py-2 bg-[#5059C9] hover:bg-[#5f68dc] text-white font-bold rounded-lg flex items-center gap-1.5 transition-colors disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{isTesting ? 'Pinging...' : 'Test Ping'}</span>
                </button>
              )}
              {isAdmin && config.secrets.msTeamsWebhookUrl.configured && (
                <button
                  type="button"
                  onClick={handleClearWebhook}
                  disabled={isSaving || isTesting}
                  className="px-2.5 py-2 bg-red-950/40 hover:bg-red-900/50 border border-red-700/50 text-red-300 rounded-lg flex items-center gap-1 disabled:opacity-50"
                  title="Clear stored webhook"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Test Result Message */}
          {testResult && (
            <div
              className={`p-3 rounded-xl border flex items-start gap-2 ${
                testResult.success
                  ? 'bg-emerald-950/40 border-emerald-600 text-emerald-300'
                  : 'bg-red-950/40 border-red-600 text-red-300'
              }`}
            >
              {testResult.success ? (
                <Check className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              )}
              <div>
                <strong className="block font-bold">
                  {testResult.success ? 'Teams Channel Verified!' : 'Teams Dispatch Notice'}
                </strong>
                <span>{testResult.detail}</span>
              </div>
            </div>
          )}

          {/* Setup Guide */}
          <div className="rounded-xl border border-slate-800 bg-slate-950 p-4 space-y-2 text-[11px] text-slate-400">
            <h5 className="font-bold text-white flex items-center gap-1.5 text-xs">
              <Info className="w-4 h-4 text-cyan-400" />
              How to configure your MS Teams channel webhook:
            </h5>
            <ol className="list-decimal list-inside space-y-1 pl-1">
              <li>In Microsoft Teams, right click your desired alert channel (e.g. <em>#flight-ops</em>).</li>
              <li>Select <strong>Workflows</strong> &gt; search for <strong>"Post to a channel when a webhook request is received"</strong>.</li>
              <li>Or select <strong>Connectors</strong> &gt; add <strong>Incoming Webhook</strong>.</li>
              <li>Copy the generated HTTPS Webhook URL and paste it into the field above.</li>
            </ol>
          </div>

          {/* Noise Filtration Rules Section */}
          <div className="space-y-3 pt-3 border-t border-slate-800">
            <h4 className="font-bold text-white text-xs flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-cyan-400" />
              Noise Filter & Dispatch Rules:
            </h4>

            <div>
              <label className="block text-slate-400 mb-1.5">
                Minimum Disruption Severity to Alert MS Teams:
              </label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={!isAdmin}
                  onClick={() => setMinSeverity('MEDIUM')}
                  className={`p-2.5 rounded-lg border text-center transition-all disabled:opacity-50 ${
                    minSeverity === 'MEDIUM'
                      ? 'bg-cyan-950/70 border-cyan-500 text-cyan-200 font-bold'
                      : 'bg-slate-900 border-slate-800 text-slate-400'
                  }`}
                >
                  <div>Medium & High / Critical</div>
                  <div className="text-[10px] text-slate-400">(Filters out all low-level noise)</div>
                </button>

                <button
                  type="button"
                  disabled={!isAdmin}
                  onClick={() => setMinSeverity('HIGH')}
                  className={`p-2.5 rounded-lg border text-center transition-all disabled:opacity-50 ${
                    minSeverity === 'HIGH'
                      ? 'bg-amber-950/70 border-amber-500 text-amber-200 font-bold'
                      : 'bg-slate-900 border-slate-800 text-slate-400'
                  }`}
                >
                  <div>High &amp; Critical Only (Recommended)</div>
                  <div className="text-[10px] text-slate-400">(Default Operations Wallboard Threshold)</div>
                </button>
              </div>
            </div>

            <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-1.5">
              <div className="flex items-center justify-between">
                <span>Minimum Flights Delayed Threshold:</span>
                <span className="text-cyan-400 font-bold">{minFlightImpact} flights</span>
              </div>
              <input
                type="range"
                min="10"
                max="150"
                step="5"
                disabled={!isAdmin}
                value={minFlightImpact}
                onChange={(e) => setMinFlightImpact(Number(e.target.value))}
                className="w-full accent-cyan-500 cursor-pointer disabled:opacity-50"
              />
              <p className="text-[10px] text-slate-500">
                Incidents below {minFlightImpact} flights are classified as station noise and dropped.
              </p>
            </div>

            <div className="flex items-center justify-between p-3 rounded-xl bg-slate-900 border border-slate-800">
              <div>
                <strong className="block text-white">Automated Teams Dispatch</strong>
                <span className="text-[10px] text-slate-400">
                  Immediately pushes qualified disaster events into your Teams channel without delay.
                </span>
              </div>
              <label className="relative inline-flex items-center cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!isAdmin}
                  checked={autoDispatchTeams}
                  onChange={(e) => setAutoDispatchTeams(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-10 h-5 bg-slate-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[#5059C9] peer-disabled:opacity-50"></div>
              </label>
            </div>

            <div className="flex items-center justify-between p-3 rounded-xl bg-slate-900 border border-slate-800">
              <div>
                <strong className="block text-white">Stateful Incident Deduplication</strong>
                <span className="text-[10px] text-slate-400">
                  Suppresses duplicate alerts for the same incident if its severity has not changed.
                </span>
              </div>
              <label className="relative inline-flex items-center cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!isAdmin}
                  checked={dedupEnabled}
                  onChange={(e) => setDedupEnabled(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-10 h-5 bg-slate-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-emerald-500 peer-disabled:opacity-50"></div>
              </label>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-slate-800 px-5 py-3.5 bg-slate-950">
          <div>
            {savedSuccess && (
              <span className="text-emerald-400 flex items-center gap-1 font-bold">
                <Check className="w-3.5 h-3.5" /> System Configuration Saved!
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={onClose}
              className="px-3.5 py-1.5 text-xs rounded border border-slate-700 bg-slate-900 text-slate-300 hover:text-white"
            >
              Close
            </button>
            {isAdmin && (
              <button
                onClick={handleSave}
                disabled={isSaving}
                className="px-4 py-1.5 text-xs rounded bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold transition-colors flex items-center gap-1.5 disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{isSaving ? 'Saving...' : 'Save Settings'}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
