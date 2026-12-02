import React, { useState, useEffect } from 'react';
import {
  ConfigUpdatePayload,
  IngestedNewsItem,
  PublicSystemDaemonConfig,
  UserRole,
  WhatsAppDispatchReceipt,
  EmailDispatchReceipt,
} from '../types/alert';
import {
  Send,
  Check,
  AlertTriangle,
  ExternalLink,
  Smartphone,
  Mail,
  ShieldCheck,
  CheckCircle2,
  RefreshCw,
} from 'lucide-react';
import {
  formatWhatsAppNotification,
  formatEmailNotification,
} from '../utils/notificationFormatters';

interface TeamsConnectionBannerProps {
  config: PublicSystemDaemonConfig;
  userRole: UserRole;
  latestItem: IngestedNewsItem | null;
  onSaveConfig: (patch: ConfigUpdatePayload) => Promise<void>;
  onTestWelcomeMessage: (url?: string) => Promise<{ success: boolean; detail: string }>;
  onTestWhatsApp: (
    phone?: string,
    apiKey?: string,
    webhookUrl?: string,
    method?: 'CLICK_TO_CHAT' | 'OPENWA' | 'CALLMEBOT' | 'WEBHOOK',
    openWaParams?: {
      serverUrl?: string;
      sessionId?: string;
      apiKey?: string;
      chatId?: string;
    }
  ) => Promise<{ receipt?: WhatsAppDispatchReceipt; error?: string }>;
  onTestEmail: (
    recipients?: string,
    sender?: string,
    smtpHost?: string
  ) => Promise<{ receipt?: EmailDispatchReceipt; error?: string }>;
}

export const TeamsConnectionBanner: React.FC<TeamsConnectionBannerProps> = ({
  config,
  userRole,
  latestItem,
  onSaveConfig,
  onTestWelcomeMessage,
  onTestWhatsApp,
  onTestEmail,
}) => {
  const isAdmin = userRole === 'ADMIN';
  const [activeLine, setActiveLine] = useState<'WHATSAPP' | 'TEAMS' | 'EMAIL'>('WHATSAPP');

  // Line 1: WhatsApp state (write-only inputs; server returns masked status only)
  const [waPhone, setWaPhone] = useState('');
  const [waMethod, setWaMethod] = useState<'CLICK_TO_CHAT' | 'OPENWA' | 'CALLMEBOT' | 'WEBHOOK'>(
    config.whatsAppMethod || 'OPENWA'
  );
  const [openWaServerUrl, setOpenWaServerUrl] = useState('');
  const [openWaSessionId, setOpenWaSessionId] = useState(config.openWaSessionId || 'default');
  const [waCustomWebhookUrl, setWaCustomWebhookUrl] = useState('');
  const [waAutoDispatch, setWaAutoDispatch] = useState(config.autoDispatchWhatsApp ?? true);
  const [isSendingWaTest, setIsSendingWaTest] = useState(false);
  const [waTestResponse, setWaTestResponse] = useState<{
    success: boolean;
    requiresAction?: boolean;
    clickToChatUrl?: string;
    detail: string;
  } | null>(null);

  // Line 2: MS Teams state
  const [teamsWebhook, setTeamsWebhook] = useState('');
  const [teamsAutoDispatch, setTeamsAutoDispatch] = useState(config.autoDispatchTeams ?? true);
  const [isSendingTeamsTest, setIsSendingTeamsTest] = useState(false);
  const [teamsTestResponse, setTeamsTestResponse] = useState<{ success: boolean; detail: string } | null>(null);

  // Line 3: Email state (truthfully marked unwired in Stage 1)
  const [emailRecipients, setEmailRecipients] = useState('');
  const [emailSender, setEmailSender] = useState('');
  const [emailSmtpHost, setEmailSmtpHost] = useState('');
  const [emailAutoDispatch, setEmailAutoDispatch] = useState(config.autoDispatchEmail ?? false);
  const [isSendingEmailTest, setIsSendingEmailTest] = useState(false);
  const [emailTestResponse, setEmailTestResponse] = useState<{ success: boolean; detail: string } | null>(null);

  const [isSavingWa, setIsSavingWa] = useState(false);
  const [isSavingTeams, setIsSavingTeams] = useState(false);
  const [isSavingEmail, setIsSavingEmail] = useState(false);
  const [configActionNotice, setConfigActionNotice] = useState<{
    line: 'WHATSAPP' | 'TEAMS' | 'EMAIL';
    success: boolean;
    message: string;
  } | null>(null);

  useEffect(() => {
    setWaAutoDispatch(config.autoDispatchWhatsApp);
    setTeamsAutoDispatch(config.autoDispatchTeams);
    setEmailAutoDispatch(config.autoDispatchEmail);
    if (config.whatsAppMethod) setWaMethod(config.whatsAppMethod);
    if (config.openWaSessionId) setOpenWaSessionId(config.openWaSessionId);
  }, [
    config.autoDispatchWhatsApp,
    config.autoDispatchTeams,
    config.autoDispatchEmail,
    config.whatsAppMethod,
    config.openWaSessionId,
  ]);

  const handleSaveWhatsAppSettings = async () => {
    setIsSavingWa(true);
    setConfigActionNotice(null);
    try {
      const patch: ConfigUpdatePayload = {
        whatsAppMethod: waMethod,
        openWaSessionId: openWaSessionId.trim() || 'default',
        autoDispatchWhatsApp: waAutoDispatch,
        whatsAppEnabled: true,
      };
      if (waPhone.trim()) patch.whatsAppPhone = waPhone.trim();
      if (openWaServerUrl.trim()) patch.openWaServerUrl = openWaServerUrl.trim();
      if (waCustomWebhookUrl.trim()) patch.whatsAppCustomWebhookUrl = waCustomWebhookUrl.trim();

      await onSaveConfig(patch);
      setWaPhone('');
      setOpenWaServerUrl('');
      setWaCustomWebhookUrl('');
      setConfigActionNotice({
        line: 'WHATSAPP',
        success: true,
        message: 'WhatsApp settings saved securely on server.',
      });
    } catch (err: unknown) {
      setConfigActionNotice({
        line: 'WHATSAPP',
        success: false,
        message: err instanceof Error ? err.message : 'Unable to save WhatsApp settings.',
      });
    } finally {
      setIsSavingWa(false);
    }
  };

  const handleTestWhatsAppDispatch = async () => {
    if (!waPhone.trim() && !config.secrets.whatsAppPhone.configured) {
      setWaTestResponse({
        success: false,
        detail: 'Please enter a company WhatsApp phone number or Group JID first.',
      });
      return;
    }

    setIsSendingWaTest(true);
    setWaTestResponse(null);

    try {
      const res = await onTestWhatsApp(
        waPhone.trim() || undefined,
        undefined,
        waCustomWebhookUrl.trim() || undefined,
        waMethod,
        {
          serverUrl: openWaServerUrl.trim() || undefined,
          sessionId: openWaSessionId.trim() || 'default',
        }
      );

      if (res.error) {
        setWaTestResponse({ success: false, detail: res.error });
      } else if (res.receipt) {
        setWaTestResponse({
          success: !!res.receipt.dispatched,
          requiresAction: res.receipt.status === 'LINK_GENERATED',
          clickToChatUrl: res.receipt.clickToChatUrl,
          detail: res.receipt.responseDetail || 'WhatsApp verification completed.',
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setWaTestResponse({
        success: false,
        detail: `WhatsApp error: ${msg}`,
      });
    } finally {
      setIsSendingWaTest(false);
    }
  };

  const handleSaveTeamsSettings = async () => {
    setIsSavingTeams(true);
    setConfigActionNotice(null);
    try {
      const patch: ConfigUpdatePayload = {
        autoDispatchTeams: teamsAutoDispatch,
        teamsEnabled: true,
      };
      if (teamsWebhook.trim()) {
        patch.msTeamsWebhookUrl = teamsWebhook.trim();
      }
      await onSaveConfig(patch);
      setTeamsWebhook('');
      setConfigActionNotice({
        line: 'TEAMS',
        success: true,
        message: 'MS Teams configuration saved securely on server.',
      });
    } catch (err: unknown) {
      setConfigActionNotice({
        line: 'TEAMS',
        success: false,
        message: err instanceof Error ? err.message : 'Unable to save MS Teams settings.',
      });
    } finally {
      setIsSavingTeams(false);
    }
  };

  const handleTestTeamsDispatch = async () => {
    const trimmed = teamsWebhook.trim();
    if (!trimmed && !config.secrets.msTeamsWebhookUrl.configured) {
      setTeamsTestResponse({
        success: false,
        detail: 'Please paste your HTTPS MS Teams Webhook URL first.',
      });
      return;
    }

    setIsSendingTeamsTest(true);
    setTeamsTestResponse(null);

    try {
      const res = await onTestWelcomeMessage(trimmed || undefined);
      setTeamsTestResponse(res);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setTeamsTestResponse({
        success: false,
        detail: `Teams connection error: ${msg}`,
      });
    } finally {
      setIsSendingTeamsTest(false);
    }
  };

  const handleSaveEmailSettings = async () => {
    setIsSavingEmail(true);
    setConfigActionNotice(null);
    try {
      const patch: ConfigUpdatePayload = {
        autoDispatchEmail: emailAutoDispatch,
        emailEnabled: true,
      };
      if (emailRecipients.trim()) patch.emailRecipients = emailRecipients.trim();
      if (emailSender.trim()) patch.emailSender = emailSender.trim();
      if (emailSmtpHost.trim()) patch.emailSmtpHost = emailSmtpHost.trim();

      await onSaveConfig(patch);
      setEmailRecipients('');
      setEmailSender('');
      setEmailSmtpHost('');
      setConfigActionNotice({
        line: 'EMAIL',
        success: true,
        message: 'Email metadata saved securely on server.',
      });
    } catch (err: unknown) {
      setConfigActionNotice({
        line: 'EMAIL',
        success: false,
        message: err instanceof Error ? err.message : 'Unable to save email settings.',
      });
    } finally {
      setIsSavingEmail(false);
    }
  };

  const handleTestEmailDispatch = async () => {
    setIsSendingEmailTest(true);
    setEmailTestResponse(null);

    try {
      const res = await onTestEmail(
        emailRecipients.trim() || undefined,
        emailSender.trim() || undefined,
        emailSmtpHost.trim() || undefined
      );

      if (res.error) {
        setEmailTestResponse({ success: false, detail: res.error });
      } else {
        setEmailTestResponse({
          success: !!res.receipt?.dispatched,
          detail: res.receipt?.responseDetail || 'Email transport is not configured.',
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setEmailTestResponse({
        success: false,
        detail: `Email error: ${msg}`,
      });
    } finally {
      setIsSendingEmailTest(false);
    }
  };

  return (
    <div className="rounded-xl bg-[#0d1523] border border-slate-800 p-5 md:p-6 space-y-5">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <div className="flex items-center gap-2 text-xs font-medium text-slate-400 mb-1">
            <span>Notification Delivery Channels</span>
            <span aria-hidden="true">·</span>
            <span className="text-emerald-400 flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5" />
              Secrets Redacted Server-Side
            </span>
          </div>
          <h2 className="text-lg md:text-xl font-semibold text-white tracking-tight">
            Broadcast Channels & Operational Lines
          </h2>
          <p className="text-xs text-slate-400 mt-1 max-w-2xl leading-relaxed">
            Configure MS Teams, WhatsApp, and Email settings. Saved credentials remain hidden on the server and are never exposed to the browser.
          </p>
        </div>

        {/* 3-Line Switcher */}
        <div className="flex items-center gap-1 p-1 bg-[#09101b] border border-slate-800 rounded-lg self-start md:self-center">
          <button
            onClick={() => setActiveLine('WHATSAPP')}
            className={`px-3.5 py-2 text-xs font-medium rounded-lg flex items-center gap-2 transition-all ${
              activeLine === 'WHATSAPP'
                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 shadow-sm'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Smartphone className="w-3.5 h-3.5 text-emerald-400" />
            <span>WhatsApp</span>
            {config.secrets.whatsAppPhone.configured && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
            )}
          </button>

          <button
            onClick={() => setActiveLine('TEAMS')}
            className={`px-3.5 py-2 text-xs font-medium rounded-lg flex items-center gap-2 transition-all ${
              activeLine === 'TEAMS'
                ? 'bg-[#5059C9]/20 text-[#9da5ff] border border-[#5059C9]/40 shadow-sm'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Send className="w-3.5 h-3.5 text-[#5059C9]" />
            <span>MS Teams</span>
            {config.secrets.msTeamsWebhookUrl.configured && (
              <span className="w-1.5 h-1.5 rounded-full bg-[#5059C9]" />
            )}
          </button>

          <button
            onClick={() => setActiveLine('EMAIL')}
            className={`px-3.5 py-2 text-xs font-medium rounded-lg flex items-center gap-2 transition-all ${
              activeLine === 'EMAIL'
                ? 'bg-sky-500/20 text-sky-300 border border-sky-500/30 shadow-sm'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Mail className="w-3.5 h-3.5 text-sky-400" />
            <span>Email Line</span>
            {config.secrets.emailRecipients.configured && (
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
            )}
          </button>
        </div>
      </div>

      {/* LINE 1: WHATSAPP */}
      {activeLine === 'WHATSAPP' && (
        <div className="space-y-5 animate-in fade-in duration-200">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-7 space-y-4">
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-medium text-slate-300">
                    Company WhatsApp Number / Group JID
                  </label>
                  {config.secrets.whatsAppPhone.configured && (
                    <span className="text-[11px] font-mono text-emerald-400">
                      Configured: {config.secrets.whatsAppPhone.masked}
                    </span>
                  )}
                </div>
                <input
                  type="text"
                  disabled={!isAdmin}
                  value={waPhone}
                  onChange={(e) => setWaPhone(e.target.value)}
                  placeholder={
                    config.secrets.whatsAppPhone.configured
                      ? `Stored (${config.secrets.whatsAppPhone.masked}) — enter new number to update`
                      : 'e.g. +14155552671 or 1203630248@g.us'
                  }
                  className="w-full px-3.5 py-2.5 bg-black/40 border border-white/[0.1] rounded-xl text-sm text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500/60 disabled:opacity-60"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                <div>
                  <label className="block text-xs font-medium text-slate-400 mb-1">
                    Delivery Mode
                  </label>
                  <select
                    disabled={!isAdmin}
                    value={waMethod}
                    onChange={(e) => setWaMethod(e.target.value as 'CLICK_TO_CHAT' | 'OPENWA' | 'CALLMEBOT' | 'WEBHOOK')}
                    className="w-full px-3 py-2 bg-black/40 border border-white/[0.08] rounded-lg text-xs text-slate-200 focus:outline-none disabled:opacity-60"
                  >
                    <option value="OPENWA">OpenWA (HTTPS)</option>
                    <option value="WEBHOOK">Custom HTTPS Webhook</option>
                    <option value="CLICK_TO_CHAT">Click-to-Chat (Manual Link)</option>
                    <option value="CALLMEBOT">CallMeBot HTTPS</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-400 mb-1">
                    {waMethod === 'WEBHOOK' ? 'Custom HTTPS Webhook URL' : 'OpenWA HTTPS Endpoint'}
                  </label>
                  <input
                    type="url"
                    disabled={!isAdmin}
                    value={waMethod === 'WEBHOOK' ? waCustomWebhookUrl : openWaServerUrl}
                    onChange={(e) =>
                      waMethod === 'WEBHOOK'
                        ? setWaCustomWebhookUrl(e.target.value)
                        : setOpenWaServerUrl(e.target.value)
                    }
                    placeholder={
                      waMethod === 'WEBHOOK'
                        ? config.secrets.whatsAppCustomWebhookUrl.configured
                          ? `Stored (${config.secrets.whatsAppCustomWebhookUrl.masked})`
                          : 'https://relay.example.com/whatsapp'
                        : config.secrets.openWaServerUrl.configured
                        ? `Stored (${config.secrets.openWaServerUrl.masked})`
                        : 'https://openwa.example.com'
                    }
                    className="w-full px-3 py-2 bg-black/40 border border-white/[0.08] rounded-lg text-xs text-slate-200 placeholder-slate-600 focus:outline-none disabled:opacity-60"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-400 mb-1">
                    Session Identifier
                  </label>
                  <input
                    type="text"
                    disabled={!isAdmin}
                    value={openWaSessionId}
                    onChange={(e) => setOpenWaSessionId(e.target.value)}
                    placeholder="default"
                    className="w-full px-3 py-2 bg-black/40 border border-white/[0.08] rounded-lg text-xs text-slate-200 placeholder-slate-600 focus:outline-none disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                <label className="flex items-center gap-2 cursor-pointer text-xs text-slate-300">
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={waAutoDispatch}
                    onChange={async (e) => {
                      const prev = waAutoDispatch;
                      const next = e.target.checked;
                      setWaAutoDispatch(next);
                      setConfigActionNotice(null);
                      try {
                        await onSaveConfig({ autoDispatchWhatsApp: next });
                      } catch (err: unknown) {
                        setWaAutoDispatch(prev);
                        setConfigActionNotice({
                          line: 'WHATSAPP',
                          success: false,
                          message: err instanceof Error ? err.message : 'Unable to update WhatsApp auto-dispatch.',
                        });
                      }
                    }}
                    className="rounded bg-black/40 border-white/[0.2] text-emerald-500 focus:ring-0"
                  />
                  <span>Auto-Dispatch Qualifying Delays to WhatsApp</span>
                </label>

                {isAdmin && (
                  <div className="flex items-center gap-2">
                    <button
                      onClick={handleSaveWhatsAppSettings}
                      disabled={isSavingWa}
                      className="px-3.5 py-2 bg-white/[0.08] hover:bg-white/[0.14] border border-white/[0.15] disabled:opacity-50 text-white text-xs font-medium rounded-xl flex items-center gap-1.5 transition-all"
                    >
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                      <span>{isSavingWa ? 'Saving...' : 'Save Settings'}</span>
                    </button>
                    <button
                      onClick={handleTestWhatsAppDispatch}
                      disabled={isSendingWaTest || (!waPhone.trim() && !config.secrets.whatsAppPhone.configured)}
                      className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-medium rounded-xl flex items-center gap-2 transition-all shadow-lg shadow-emerald-950/40"
                    >
                      {isSendingWaTest ? (
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Send className="w-3.5 h-3.5" />
                      )}
                      <span>Test WhatsApp Line</span>
                    </button>
                  </div>
                )}
              </div>

              {configActionNotice?.line === 'WHATSAPP' && (
                <div
                  className={`p-2.5 rounded-xl border text-xs ${
                    configActionNotice.success
                      ? 'bg-emerald-950/30 border-emerald-500/30 text-emerald-200'
                      : 'bg-red-950/40 border-red-500/40 text-red-200'
                  }`}
                >
                  {configActionNotice.message}
                </div>
              )}

              {waTestResponse && (
                <div
                  className={`p-3 rounded-xl border text-xs flex items-start gap-2.5 ${
                    waTestResponse.success
                      ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-200'
                      : waTestResponse.requiresAction
                      ? 'bg-amber-950/40 border-amber-500/40 text-amber-200'
                      : 'bg-red-950/40 border-red-500/40 text-red-200'
                  }`}
                >
                  {waTestResponse.success ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  )}
                  <div className="space-y-1">
                    <div>
                      <span className="font-semibold">
                        {waTestResponse.success
                          ? 'Provider Accepted'
                          : waTestResponse.requiresAction
                          ? 'Manual Link Generated (Not Automatically Sent)'
                          : 'WhatsApp Not Dispatched'}
                        :
                      </span>{' '}
                      <span>{waTestResponse.detail}</span>
                    </div>
                    {waTestResponse.clickToChatUrl && (
                      <a
                        href={waTestResponse.clickToChatUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-emerald-300 underline font-medium"
                      >
                        Open WhatsApp Web to Send Manually <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="lg:col-span-5 bg-black/30 border border-white/[0.06] rounded-2xl p-4 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between text-xs text-slate-400 border-b border-white/[0.06] pb-2 mb-3">
                  <span className="font-medium text-slate-300">WhatsApp Payload Format</span>
                  <span className="font-mono text-[11px] text-emerald-400">{waMethod}</span>
                </div>
                <div className="bg-emerald-950/20 border border-emerald-500/20 rounded-xl p-3 text-xs text-emerald-100 font-mono whitespace-pre-wrap leading-relaxed max-h-48 overflow-y-auto">
                  {latestItem ? formatWhatsAppNotification(latestItem).slice(0, 320) + '...' : 'No incident loaded.'}
                </div>
              </div>
              <div className="mt-3 pt-2 border-t border-white/[0.06] text-[11px] text-slate-400">
                <span>Outbound HTTP webhooks enforce HTTPS & block internal networks.</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* LINE 2: MICROSOFT TEAMS */}
      {activeLine === 'TEAMS' && (
        <div className="space-y-5 animate-in fade-in duration-200">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-7 space-y-4">
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-medium text-slate-300">
                    Microsoft Teams Incoming Webhook or Power Automate URL (HTTPS)
                  </label>
                  {config.secrets.msTeamsWebhookUrl.configured && (
                    <span className="text-[11px] font-mono text-[#9da5ff]">
                      Linked: {config.secrets.msTeamsWebhookUrl.masked}
                    </span>
                  )}
                </div>
                <input
                  type="url"
                  disabled={!isAdmin}
                  value={teamsWebhook}
                  onChange={(e) => setTeamsWebhook(e.target.value)}
                  placeholder={
                    config.secrets.msTeamsWebhookUrl.configured
                      ? `Stored (${config.secrets.msTeamsWebhookUrl.masked}) — paste new URL to rotate`
                      : 'https://company.webhook.office.com/webhookb2/...'
                  }
                  className="w-full px-3.5 py-2.5 bg-black/40 border border-white/[0.1] rounded-xl text-sm text-white placeholder-slate-500 focus:outline-none focus:border-[#5059C9]/60 disabled:opacity-60"
                />
                <p className="text-[11px] text-slate-400 mt-1">
                  Only approved Microsoft Teams / Power Automate HTTPS hosts are permitted.
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                <label className="flex items-center gap-2 cursor-pointer text-xs text-slate-300">
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={teamsAutoDispatch}
                    onChange={async (e) => {
                      const prev = teamsAutoDispatch;
                      const next = e.target.checked;
                      setTeamsAutoDispatch(next);
                      setConfigActionNotice(null);
                      try {
                        await onSaveConfig({ autoDispatchTeams: next });
                      } catch (err: unknown) {
                        setTeamsAutoDispatch(prev);
                        setConfigActionNotice({
                          line: 'TEAMS',
                          success: false,
                          message: err instanceof Error ? err.message : 'Unable to update Teams auto-dispatch.',
                        });
                      }
                    }}
                    className="rounded bg-black/40 border-white/[0.2] text-[#5059C9] focus:ring-0"
                  />
                  <span>Auto-Dispatch Qualifying Alerts to Teams Channel</span>
                </label>

                {isAdmin && (
                  <div className="flex items-center gap-2">
                    <button
                      onClick={handleSaveTeamsSettings}
                      disabled={isSavingTeams}
                      className="px-3.5 py-2 bg-white/[0.08] hover:bg-white/[0.14] border border-white/[0.15] disabled:opacity-50 text-white text-xs font-medium rounded-xl flex items-center gap-1.5 transition-all"
                    >
                      <Check className="w-3.5 h-3.5 text-[#9da5ff]" />
                      <span>{isSavingTeams ? 'Saving...' : 'Save Settings'}</span>
                    </button>
                    <button
                      onClick={handleTestTeamsDispatch}
                      disabled={isSendingTeamsTest || (!teamsWebhook.trim() && !config.secrets.msTeamsWebhookUrl.configured)}
                      className="px-4 py-2 bg-[#5059C9] hover:bg-[#434bb5] disabled:opacity-50 text-white text-xs font-medium rounded-xl flex items-center gap-2 transition-all shadow-lg shadow-indigo-950/40"
                    >
                      {isSendingTeamsTest ? (
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Send className="w-3.5 h-3.5" />
                      )}
                      <span>Send Test Card to Channel</span>
                    </button>
                  </div>
                )}
              </div>

              {configActionNotice?.line === 'TEAMS' && (
                <div
                  className={`p-2.5 rounded-xl border text-xs ${
                    configActionNotice.success
                      ? 'bg-indigo-950/30 border-[#5059C9]/40 text-indigo-200'
                      : 'bg-red-950/40 border-red-500/40 text-red-200'
                  }`}
                >
                  {configActionNotice.message}
                </div>
              )}

              {teamsTestResponse && (
                <div
                  className={`p-3 rounded-xl border text-xs flex items-start gap-2.5 ${
                    teamsTestResponse.success
                      ? 'bg-indigo-950/40 border-[#5059C9]/40 text-indigo-200'
                      : 'bg-red-950/40 border-red-500/40 text-red-200'
                  }`}
                >
                  {teamsTestResponse.success ? (
                    <CheckCircle2 className="w-4 h-4 text-[#9da5ff] shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  )}
                  <div>
                    <span className="font-semibold">
                      {teamsTestResponse.success ? 'Teams Channel Linked' : 'Teams Delivery Notice'}:
                    </span>{' '}
                    <span>{teamsTestResponse.detail}</span>
                  </div>
                </div>
              )}
            </div>

            <div className="lg:col-span-5 bg-black/30 border border-white/[0.06] rounded-2xl p-4 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between text-xs text-slate-400 border-b border-white/[0.06] pb-2 mb-3">
                  <span className="font-medium text-slate-300">Teams MessageCard Format</span>
                  <span className="font-mono text-[11px] text-[#9da5ff]">Webhook Payload</span>
                </div>
                <div className="bg-indigo-950/20 border border-[#5059C9]/30 rounded-xl p-3 text-xs text-indigo-100 font-mono space-y-2 max-h-48 overflow-y-auto">
                  <div className="text-[#9da5ff] font-bold">
                    {latestItem ? `[${latestItem.severity}] ${latestItem.headline}` : 'No active incident'}
                  </div>
                  <div className="text-[11px] text-slate-300">
                    {latestItem &&
                    (latestItem.telemetrySource === 'FLIGHTAWARE_LIVE' ||
                      latestItem.telemetrySource === 'HEADLINE_REPORTED')
                      ? `Delayed Flights: ${latestItem.estimatedDelayedFlights.toLocaleString()} · Average Delay: +${latestItem.avgDelayMinutes} mins`
                      : 'Delayed Flights: Not yet verified · Average Delay: Not yet verified'}
                  </div>
                  <div className="text-[10px] text-slate-400">
                    Directive: {latestItem?.recommendedAction || 'Monitor ATC flow restrictions.'}
                  </div>
                </div>
              </div>

              <div className="mt-3 pt-2 border-t border-white/[0.06] text-[11px] text-slate-400">
                <span>Filter Rule: High and Critical incidents active by default (configurable in Threshold Settings).</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* LINE 3: EMAIL (Truthful Not Configured Notice) */}
      {activeLine === 'EMAIL' && (
        <div className="space-y-5 animate-in fade-in duration-200">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-7 space-y-4">
              <div className="p-3 rounded-xl border border-amber-500/30 bg-amber-950/25 text-xs text-amber-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <span>
                  Email transport (SMTP / provider integration) is not configured in this Stage 1 baseline. Dispatch actions will report <strong className="font-mono">NOT_CONFIGURED</strong> rather than simulating delivery.
                </span>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-medium text-slate-300">
                    Operations Email Recipients
                  </label>
                  {config.secrets.emailRecipients.configured && (
                    <span className="text-[11px] font-mono text-sky-400">
                      Configured: {config.secrets.emailRecipients.masked}
                    </span>
                  )}
                </div>
                <input
                  type="text"
                  disabled={!isAdmin}
                  value={emailRecipients}
                  onChange={(e) => setEmailRecipients(e.target.value)}
                  placeholder="Enter distribution addresses (e.g. ops@example.com)"
                  className="w-full px-3.5 py-2.5 bg-black/40 border border-white/[0.1] rounded-xl text-sm text-white placeholder-slate-500 focus:outline-none focus:border-sky-500/60 disabled:opacity-60"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block text-xs font-medium text-slate-400 mb-1">
                    Sender Address
                  </label>
                  <input
                    type="text"
                    disabled={!isAdmin}
                    value={emailSender}
                    onChange={(e) => setEmailSender(e.target.value)}
                    placeholder={
                      config.secrets.emailSender.configured
                        ? `Stored (${config.secrets.emailSender.masked})`
                        : 'alerts@example.com'
                    }
                    className="w-full px-3 py-2 bg-black/40 border border-white/[0.08] rounded-lg text-xs text-slate-200 placeholder-slate-600 focus:outline-none disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-400 mb-1">
                    SMTP Relay Host
                  </label>
                  <input
                    type="text"
                    disabled={!isAdmin}
                    value={emailSmtpHost}
                    onChange={(e) => setEmailSmtpHost(e.target.value)}
                    placeholder={
                      config.secrets.emailSmtpHost.configured
                        ? `Stored (${config.secrets.emailSmtpHost.masked})`
                        : 'smtp.example.com:587'
                    }
                    className="w-full px-3 py-2 bg-black/40 border border-white/[0.08] rounded-lg text-xs text-slate-200 placeholder-slate-600 focus:outline-none disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                <label className="flex items-center gap-2 cursor-pointer text-xs text-slate-300">
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={emailAutoDispatch}
                    onChange={async (e) => {
                      const prev = emailAutoDispatch;
                      const next = e.target.checked;
                      setEmailAutoDispatch(next);
                      setConfigActionNotice(null);
                      try {
                        await onSaveConfig({ autoDispatchEmail: next });
                      } catch (err: unknown) {
                        setEmailAutoDispatch(prev);
                        setConfigActionNotice({
                          line: 'EMAIL',
                          success: false,
                          message: err instanceof Error ? err.message : 'Unable to update Email auto-dispatch.',
                        });
                      }
                    }}
                    className="rounded bg-black/40 border-white/[0.2] text-sky-500 focus:ring-0"
                  />
                  <span>Auto-Dispatch Qualifying Delays to Email (when transport configured)</span>
                </label>

                {isAdmin && (
                  <div className="flex items-center gap-2">
                    <button
                      onClick={handleSaveEmailSettings}
                      disabled={isSavingEmail}
                      className="px-3.5 py-2 bg-white/[0.08] hover:bg-white/[0.14] border border-white/[0.15] disabled:opacity-50 text-white text-xs font-medium rounded-xl flex items-center gap-1.5 transition-all"
                    >
                      <Check className="w-3.5 h-3.5 text-sky-400" />
                      <span>{isSavingEmail ? 'Saving...' : 'Save Settings'}</span>
                    </button>
                    <button
                      onClick={handleTestEmailDispatch}
                      disabled={isSendingEmailTest}
                      className="px-4 py-2 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-xs font-medium rounded-xl flex items-center gap-2 transition-all shadow-lg shadow-sky-950/40"
                    >
                      {isSendingEmailTest ? (
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Mail className="w-3.5 h-3.5" />
                      )}
                      <span>Check Email Status</span>
                    </button>
                  </div>
                )}
              </div>

              {configActionNotice?.line === 'EMAIL' && (
                <div
                  className={`p-2.5 rounded-xl border text-xs ${
                    configActionNotice.success
                      ? 'bg-sky-950/30 border-sky-500/30 text-sky-200'
                      : 'bg-red-950/40 border-red-500/40 text-red-200'
                  }`}
                >
                  {configActionNotice.message}
                </div>
              )}

              {emailTestResponse && (
                <div
                  className={`p-3 rounded-xl border text-xs flex items-start gap-2.5 ${
                    emailTestResponse.success
                      ? 'bg-sky-950/40 border-sky-500/40 text-sky-200'
                      : 'bg-amber-950/40 border-amber-500/40 text-amber-200'
                  }`}
                >
                  {emailTestResponse.success ? (
                    <CheckCircle2 className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  )}
                  <div>
                    <span className="font-semibold">
                      {emailTestResponse.success ? 'Email Dispatched' : 'Email Not Configured'}:
                    </span>{' '}
                    <span>{emailTestResponse.detail}</span>
                  </div>
                </div>
              )}
            </div>

            <div className="lg:col-span-5 bg-black/30 border border-white/[0.06] rounded-2xl p-4 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between text-xs text-slate-400 border-b border-white/[0.06] pb-2 mb-3">
                  <span className="font-medium text-slate-300">Executive Email Preview</span>
                  <span className="font-mono text-[11px] text-amber-400">Transport Pending</span>
                </div>
                <div className="bg-sky-950/20 border border-sky-500/20 rounded-xl p-3 text-xs text-sky-100 font-mono space-y-2 max-h-48 overflow-y-auto">
                  <div className="text-white font-bold">
                    Subject: [SkyAlert {latestItem?.severity || 'ALERT'}] {latestItem?.headline || 'Disruption Management System Alert'}
                  </div>
                  <div className="text-[11px] text-slate-400 whitespace-pre-wrap">
                    {latestItem ? formatEmailNotification(latestItem).plainText.slice(0, 220) + '...' : 'No incident loaded.'}
                  </div>
                </div>
              </div>

              <div className="mt-3 pt-2 border-t border-white/[0.06] text-[11px] text-slate-400">
                <span>Secrets are write-only; saved recipient addresses are masked after save.</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
