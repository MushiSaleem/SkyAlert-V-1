import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  AuthSessionUser,
  ConfigUpdatePayload,
  EmailDispatchReceipt,
  IngestedNewsItem,
  PublicSystemDaemonConfig,
  SystemDaemonStats,
  WhatsAppDispatchReceipt,
} from './types/alert';
import { SystemHeader } from './components/SystemHeader';
import { PipelineVisualizer } from './components/PipelineVisualizer';
import { DisruptionHeatMap } from './components/DisruptionHeatMap';
import { NewsStreamView } from './components/NewsStreamView';
import { TeamsChannelConfigModal } from './components/TeamsChannelConfigModal';
import { TeamsCardPreviewModal } from './components/TeamsCardPreviewModal';
import { IngestNewsModal } from './components/IngestNewsModal';
import { TeamsConnectionBanner } from './components/TeamsConnectionBanner';
import { soundEngine } from './utils/audioAlert';
import { ShieldCheck, Send, Lock, KeyRound, AlertTriangle, RefreshCw } from 'lucide-react';

const INITIAL_PUBLIC_CONFIG: PublicSystemDaemonConfig = {
  teamsEnabled: true,
  autoDispatchTeams: true,
  whatsAppEnabled: true,
  whatsAppMethod: 'OPENWA',
  openWaSessionId: 'default',
  openWaChatId: '',
  autoDispatchWhatsApp: true,
  emailEnabled: false,
  autoDispatchEmail: false,
  systemArmed: true,
  pollingIntervalSeconds: 20,
  minSeverity: 'MEDIUM',
  minFlightImpact: 40,
  soundAlertEnabled:
    typeof window !== 'undefined' ? localStorage.getItem('skyalert_sound_enabled') === 'true' : false,
  dedupEnabled: true,
  secrets: {
    msTeamsWebhookUrl: { configured: false, masked: '' },
    whatsAppPhone: { configured: false, masked: '' },
    openWaServerUrl: { configured: false, masked: '' },
    openWaApiKey: { configured: false, masked: '' },
    whatsAppCallMeBotApiKey: { configured: false, masked: '' },
    whatsAppCustomWebhookUrl: { configured: false, masked: '' },
    emailRecipients: { configured: false, masked: '' },
    emailSender: { configured: false, masked: '' },
    emailSmtpHost: { configured: false, masked: '' },
  },
};

const INITIAL_STATS: SystemDaemonStats = {
  daemonStatus: 'RUNNING',
  uptimeSeconds: 0,
  totalNewsIngested: 0,
  passedToTeamsCount: 0,
  droppedNoiseCount: 0,
  droppedDuplicateCount: 0,
  criticalPushed: 0,
  highPushed: 0,
  mediumPushed: 0,
  teamsDispatches: 0,
  whatsAppDispatches: 0,
  emailDispatches: 0,
};

export default function App() {
  // Stage 1 Auth state: strictly in-memory (NEVER stored in localStorage/sessionStorage)
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<AuthSessionUser | null>(null);
  const [authStatusLoading, setAuthStatusLoading] = useState(true);
  const [bootstrapRequired, setBootstrapRequired] = useState(false);

  // Login / Bootstrap form state
  const [loginUsername, setLoginUsername] = useState('');
  const [loginPasscode, setLoginPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [newsItems, setNewsItems] = useState<IngestedNewsItem[]>([]);
  const [config, setConfig] = useState<PublicSystemDaemonConfig>(INITIAL_PUBLIC_CONFIG);
  const [stats, setStats] = useState<SystemDaemonStats>(INITIAL_STATS);

  const [selectedItem, setSelectedItem] = useState<IngestedNewsItem | null>(null);
  const [previewItem, setPreviewItem] = useState<IngestedNewsItem | null>(null);
  const [isConfigModalOpen, setIsConfigModalOpen] = useState(false);
  const [isIngestModalOpen, setIsIngestModalOpen] = useState(false);
  const [isDispatching, setIsDispatching] = useState<string | null>(null);
  const [isDispatchingWhatsApp, setIsDispatchingWhatsApp] = useState<string | null>(null);
  const [isDispatchingEmail, setIsDispatchingEmail] = useState<string | null>(null);
  const [isPolling, setIsPolling] = useState(false);
  const [isFetchingLive, setIsFetchingLive] = useState(false);

  // Live Toast for dispatches & operational feedback
  const [activeToast, setActiveToast] = useState<{
    title: string;
    headline: string;
    severity: string;
    isNoise: boolean;
  } | null>(null);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const soundEnabledRef = useRef(config.soundAlertEnabled);

  useEffect(() => {
    soundEnabledRef.current = config.soundAlertEnabled;
  }, [config.soundAlertEnabled]);

  const showToast = useCallback(
    (toast: { title: string; headline: string; severity: string; isNoise: boolean }, durationMs = 4500) => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
      setActiveToast(toast);
      toastTimerRef.current = setTimeout(() => {
        setActiveToast(null);
      }, durationMs);
    },
    []
  );

  const refreshAuthStatus = useCallback(async () => {
    setAuthStatusLoading(true);
    try {
      const res = await fetch('/api/auth/status');
      if (res.ok) {
        const data = await res.json();
        setBootstrapRequired(Boolean(data.bootstrapRequired));
      }
    } catch {
      // Preserve auth gate on transient network failure
    } finally {
      setAuthStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshAuthStatus();
  }, [refreshAuthStatus]);

  const clearSession = useCallback(() => {
    setAuthToken(null);
    setCurrentUser(null);
    setNewsItems([]);
    setSelectedItem(null);
    setPreviewItem(null);
    setIsConfigModalOpen(false);
    setIsIngestModalOpen(false);
    refreshAuthStatus();
  }, [refreshAuthStatus]);

  const apiFetch = useCallback(
    async (url: string, init: RequestInit = {}): Promise<Response> => {
      const method = (init.method || 'GET').toUpperCase();
      const headers = new Headers(init.headers);
      if (authToken) {
        headers.set('Authorization', `Bearer ${authToken}`);
      }
      if (method !== 'GET' && method !== 'HEAD') {
        headers.set('X-Requested-With', 'SkyAlert-UI');
        if (init.body && !headers.has('Content-Type')) {
          headers.set('Content-Type', 'application/json');
        }
      }

      const res = await fetch(url, {
        ...init,
        headers,
      });

      if (res.status === 401) {
        clearSession();
        setAuthError('Your session expired or was revoked. Please sign in again.');
      }

      return res;
    },
    [authToken, clearSession]
  );

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);

    if (bootstrapRequired) {
      if (loginPasscode.length < 10) {
        setAuthError('Administrator passcode must be at least 10 characters.');
        return;
      }
      if (loginPasscode !== confirmPasscode) {
        setAuthError('Passcodes do not match.');
        return;
      }
    } else if (!loginPasscode) {
      setAuthError('Passcode is required.');
      return;
    }

    setAuthSubmitting(true);
    try {
      const endpoint = bootstrapRequired ? '/api/auth/bootstrap' : '/api/auth/login';
      const payload: { username?: string; passcode: string } = {
        passcode: loginPasscode,
      };
      if (loginUsername.trim()) {
        payload.username = loginUsername.trim();
      }

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'SkyAlert-UI',
        },
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.token || !data.user) {
        setAuthError(data.error || `Authentication failed (HTTP ${res.status}).`);
        return;
      }

      setAuthToken(data.token);
      setCurrentUser(data.user);
      setBootstrapRequired(false);
      setLoginPasscode('');
      setConfirmPasscode('');
    } catch {
      setAuthError('Unable to reach authentication service.');
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleLogout = async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Ignore network errors during logout cleanup
    } finally {
      clearSession();
    }
  };

  // Authenticated SSE stream via fetch + ReadableStream (native EventSource cannot carry Bearer headers)
  useEffect(() => {
    if (!authToken) return;

    const controller = new AbortController();
    let pollInterval: ReturnType<typeof setInterval> | null = null;
    let unmounted = false;

    const handleSseEvent = (eventType: string, rawData: string) => {
      if (!rawData) return;
      try {
        const data = JSON.parse(rawData);
        if (!data) return;

        switch (eventType) {
          case 'INIT': {
            if (Array.isArray(data.newsItems)) {
              setNewsItems(data.newsItems);
              setSelectedItem((curr) => curr || data.newsItems[0] || null);
            }
            if (data.config) setConfig(data.config);
            if (data.stats) setStats(data.stats);
            break;
          }
          case 'NEW_ITEM': {
            if (!data.item) return;
            const newItem: IngestedNewsItem = data.item;
            setNewsItems((prev) => [newItem, ...prev.filter((i) => i.id !== newItem.id)]);
            if (data.stats) setStats(data.stats);

            if (soundEnabledRef.current && !soundEngine.isMuted()) {
              if (newItem.isFilteredOut || newItem.isDuplicateDropped || newItem.status === 'RESOLVED') {
                // Silent
              } else if (newItem.severity === 'CRITICAL') {
                soundEngine.playCriticalAlert();
              } else if (newItem.severity === 'HIGH') {
                soundEngine.playHighAlert();
              } else if (newItem.severity === 'MEDIUM') {
                soundEngine.playMediumAlert();
              }
            }

            showToast(
              {
                title: newItem.isDuplicateDropped
                  ? 'Incident Tracked · Duplicate Suppressed'
                  : newItem.isFilteredOut
                  ? 'Noise Filter Intercepted & Blocked'
                  : `[${newItem.severity}] Disruption Processed`,
                headline: newItem.headline,
                severity: newItem.severity,
                isNoise: newItem.isFilteredOut || newItem.isDuplicateDropped,
              },
              5000
            );
            break;
          }
          case 'ITEM_UPDATED': {
            if (!data.item) return;
            const updated: IngestedNewsItem = data.item;
            setNewsItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
            if (data.stats) setStats(data.stats);
            if (updated.autoResolved) {
              showToast({
                title: 'Auto-Resolved · Feed Normalized',
                headline: `${updated.headline} (${updated.previousSeverity || 'ACTIVE'} → NORMAL)`,
                severity: 'LOW',
                isNoise: true,
              });
            }
            break;
          }
          case 'ITEM_AUTO_REMOVED': {
            if (!data.id) return;
            setNewsItems((prev) => prev.filter((i) => i.id !== data.id));
            setSelectedItem((curr) => (curr?.id === data.id ? null : curr));
            if (data.stats) setStats(data.stats);
            showToast(
              {
                title: 'Normalized · Notification Cleared',
                headline: `${data.headline} — ${data.reason || 'Severity returned to NORMAL.'}`,
                severity: 'LOW',
                isNoise: true,
              },
              4000
            );
            break;
          }
          case 'CONFIG_UPDATED': {
            if (data.config) setConfig(data.config);
            if (data.stats) setStats(data.stats);
            break;
          }
          case 'RESET': {
            if (Array.isArray(data.newsItems)) setNewsItems(data.newsItems);
            if (data.stats) setStats(data.stats);
            break;
          }
          default:
            break;
        }
      } catch {
        // Ignore malformed SSE frame payloads safely
      }
    };

    const fetchSystemManually = async () => {
      if (unmounted) return;
      try {
        const res = await apiFetch('/api/system');
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.newsItems)) setNewsItems(data.newsItems);
          if (data.config) setConfig(data.config);
          if (data.stats) setStats(data.stats);
        }
      } catch {
        // Fallback poll retry next interval
      }
    };

    const startFallbackPolling = () => {
      if (!pollInterval && !unmounted) {
        pollInterval = setInterval(fetchSystemManually, 5000);
      }
    };

    const connectAuthenticatedSSE = async () => {
      try {
        const res = await fetch('/api/stream', {
          headers: { Authorization: `Bearer ${authToken}` },
          signal: controller.signal,
        });

        if (res.status === 401) {
          clearSession();
          setAuthError('Session expired or unauthorized. Please sign in again.');
          return;
        }

        if (!res.ok || !res.body) {
          startFallbackPolling();
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!unmounted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() || '';

          for (const frame of frames) {
            if (!frame.trim() || frame.startsWith(':')) continue;
            let eventType = 'message';
            const dataLines: string[] = [];

            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith('event:')) {
                eventType = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
              }
            }

            if (dataLines.length > 0) {
              handleSseEvent(eventType, dataLines.join('\n'));
            }
          }
        }

        if (!unmounted) {
          startFallbackPolling();
        }
      } catch (err: unknown) {
        if (!unmounted && !(err instanceof DOMException && err.name === 'AbortError')) {
          startFallbackPolling();
        }
      }
    };

    connectAuthenticatedSSE();
    fetchSystemManually();

    return () => {
      unmounted = true;
      controller.abort();
      if (pollInterval) clearInterval(pollInterval);
    };
  }, [authToken, apiFetch, clearSession, showToast]);

  // Actions
  const handleSaveConfig = async (patch: ConfigUpdatePayload) => {
    let res: Response;
    try {
      res = await apiFetch('/api/system/config', {
        method: 'POST',
        body: JSON.stringify(patch),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unable to reach backend configuration endpoint.';
      showToast({
        title: 'Configuration Update Failed',
        headline: message,
        severity: 'HIGH',
        isNoise: false,
      });
      throw new Error(message);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const message = data.error || `Configuration update failed (HTTP ${res.status}).`;
      showToast({
        title: `Configuration Update Failed (HTTP ${res.status})`,
        headline: data.error || 'Verify your permissions and URL syntax.',
        severity: 'HIGH',
        isNoise: false,
      });
      throw new Error(message);
    }
    if (data.config) setConfig(data.config);
    if (data.stats) setStats(data.stats);
  };

  const handleToggleArmed = async () => {
    try {
      await handleSaveConfig({ systemArmed: !config.systemArmed });
    } catch {
      // Error toast is surfaced by handleSaveConfig; keep existing systemArmed state unchanged.
    }
  };

  const handleToggleSound = async () => {
    const prevSound = config.soundAlertEnabled;
    const nextSound = !prevSound;

    if (currentUser?.role === 'ADMIN') {
      try {
        await handleSaveConfig({ soundAlertEnabled: nextSound });
      } catch {
        soundEngine.setMuted(!prevSound);
        try {
          localStorage.setItem('skyalert_sound_enabled', String(prevSound));
        } catch {
          // Ignore storage unavailability
        }
        setConfig((prev) => ({ ...prev, soundAlertEnabled: prevSound }));
        return;
      }
    } else {
      setConfig((prev) => ({ ...prev, soundAlertEnabled: nextSound }));
    }

    soundEngine.setMuted(!nextSound);
    try {
      localStorage.setItem('skyalert_sound_enabled', String(nextSound));
    } catch {
      // Ignore storage unavailability
    }

    showToast(
      {
        title: nextSound ? 'Notification Sound Enabled' : 'Notification Sound Muted',
        headline: nextSound
          ? 'Audible alerts enabled for critical/high disruptions.'
          : 'All alert noises have been turned off.',
        severity: 'MEDIUM',
        isNoise: true,
      },
      3000
    );
  };

  const handleResolveItem = async (itemId: string, note?: string) => {
    try {
      const res = await apiFetch('/api/system/resolve-item', {
        method: 'POST',
        body: JSON.stringify({ itemId, ...(note ? { resolutionNote: note } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast({
          title: 'Resolve Action Blocked',
          headline: data.error || `HTTP ${res.status}`,
          severity: 'HIGH',
          isNoise: false,
        });
        return;
      }
      if (data.item) {
        setNewsItems((prev) => prev.map((i) => (i.id === itemId ? data.item : i)));
        if (selectedItem?.id === itemId) setSelectedItem(data.item);
      }
      if (data.stats) setStats(data.stats);
      showToast({
        title: '✓ Disruption Marked as Resolved',
        headline: 'Notification is now silent and marked resolved.',
        severity: 'MEDIUM',
        isNoise: false,
      });
    } catch {
      showToast({
        title: 'Resolve Failed',
        headline: 'Unable to reach backend control plane.',
        severity: 'HIGH',
        isNoise: false,
      });
    }
  };

  const handleTriggerPoll = async () => {
    setIsPolling(true);
    try {
      const res = await apiFetch('/api/system/trigger-poll', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast({
          title: res.status === 409 ? 'Poll Already Running' : 'Poll Request Rejected',
          headline: data.error || `HTTP ${res.status}`,
          severity: 'MEDIUM',
          isNoise: true,
        });
        return;
      }
      if (data.item) setSelectedItem(data.item);
      if (data.stats) setStats(data.stats);
    } catch (err: unknown) {
      showToast({
        title: 'Poll Request Failed',
        headline: err instanceof Error ? err.message : 'Unable to reach backend control plane.',
        severity: 'HIGH',
        isNoise: false,
      });
    } finally {
      setIsPolling(false);
    }
  };

  const handleFetchLiveFeeds = async () => {
    setIsFetchingLive(true);
    try {
      const res = await apiFetch('/api/system/fetch-live-feeds', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast({
          title: res.status === 409 ? 'Live Feed Scan Already Running' : 'Live Feed Scan Rejected',
          headline: data.error || `HTTP ${res.status}`,
          severity: 'HIGH',
          isNoise: false,
        });
        return;
      }
      if (data.items && data.items.length > 0) {
        setSelectedItem(data.items[0]);
      }
      if (data.stats) setStats(data.stats);
      showToast({
        title: `Live Feeds Checked · ${data.newItemsCount || 0} Incident(s) Ingested`,
        headline: 'USGS, NOAA NHC, HKO, FAA NAS Status & aviation feeds checked.',
        severity: 'HIGH',
        isNoise: false,
      });
    } catch (err: unknown) {
      showToast({
        title: 'Live Feed Scan Failed',
        headline: err instanceof Error ? err.message : 'Unable to reach backend control plane.',
        severity: 'HIGH',
        isNoise: false,
      });
    } finally {
      setIsFetchingLive(false);
    }
  };

  const handleTestTeamsWebhook = async (webhookUrl?: string) => {
    const payload: { webhookUrl?: string } = {};
    if (webhookUrl?.trim()) payload.webhookUrl = webhookUrl.trim();

    const res = await apiFetch('/api/system/test-teams', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { error: data.error || data.detail || `HTTP ${res.status}` };
    }
    return data;
  };

  const handleTestWelcomeMessage = async (webhookUrl?: string) => {
    const payload: { webhookUrl?: string } = {};
    if (webhookUrl?.trim()) payload.webhookUrl = webhookUrl.trim();

    const res = await apiFetch('/api/system/test-teams-welcome', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    return {
      success: res.ok && !!data.success,
      detail: data.detail || data.error || (res.ok ? 'Welcome alert posted to MS Teams.' : `HTTP ${res.status}`),
    };
  };

  const handleIngestNews = async (
    headline: string,
    summary: string,
    source: string,
    category: IngestedNewsItem['sourceCategory']
  ) => {
    const res = await apiFetch('/api/system/ingest', {
      method: 'POST',
      body: JSON.stringify({ headline, summary, source, category }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.item) {
      throw new Error(data.error || `Failed to ingest item (HTTP ${res.status})`);
    }
    setSelectedItem(data.item);
    return data.item as IngestedNewsItem;
  };

  const handleDispatchToTeams = async (itemId: string) => {
    setIsDispatching(itemId);
    try {
      const res = await apiFetch('/api/system/dispatch-teams', {
        method: 'POST',
        body: JSON.stringify({ itemId }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.item) {
        setNewsItems((prev) => prev.map((i) => (i.id === itemId ? data.item : i)));
      }
      if (data.stats) setStats(data.stats);
      if (!res.ok || !data.success) {
        showToast({
          title: 'MS Teams Dispatch Notice',
          headline: data.receipt?.responseDetail || data.error || 'Dispatch did not complete.',
          severity: 'MEDIUM',
          isNoise: true,
        });
      }
    } catch (err: unknown) {
      showToast({
        title: 'MS Teams Dispatch Failed',
        headline: err instanceof Error ? err.message : 'Unable to reach backend control plane.',
        severity: 'HIGH',
        isNoise: false,
      });
    } finally {
      setIsDispatching(null);
    }
  };

  const handleTestWhatsApp = async (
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
  ): Promise<{ receipt?: WhatsAppDispatchReceipt; error?: string }> => {
    const payload: Record<string, string> = {};
    if (phone?.trim()) payload.phone = phone.trim();
    if (apiKey?.trim()) payload.apiKey = apiKey.trim();
    if (webhookUrl?.trim()) payload.webhookUrl = webhookUrl.trim();
    if (method) payload.method = method;
    if (openWaParams?.serverUrl?.trim()) payload.openWaServerUrl = openWaParams.serverUrl.trim();
    if (openWaParams?.sessionId?.trim()) payload.openWaSessionId = openWaParams.sessionId.trim();
    if (openWaParams?.apiKey?.trim()) payload.openWaApiKey = openWaParams.apiKey.trim();
    if (openWaParams?.chatId?.trim()) payload.openWaChatId = openWaParams.chatId.trim();

    const res = await apiFetch('/api/system/test-whatsapp', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { error: data.error || `HTTP ${res.status}` };
    }
    return { receipt: data.receipt };
  };

  const handleDispatchToWhatsApp = async (itemId: string) => {
    setIsDispatchingWhatsApp(itemId);
    try {
      const res = await apiFetch('/api/system/dispatch-whatsapp', {
        method: 'POST',
        body: JSON.stringify({ itemId }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.item) {
        setNewsItems((prev) => prev.map((i) => (i.id === itemId ? data.item : i)));
      }
      if (data.stats) setStats(data.stats);
      if (!res.ok || !data.success) {
        showToast({
          title: 'WhatsApp Dispatch Status',
          headline: data.receipt?.responseDetail || data.error || 'WhatsApp line not dispatched.',
          severity: 'MEDIUM',
          isNoise: true,
        });
      }
    } catch (err: unknown) {
      showToast({
        title: 'WhatsApp Dispatch Failed',
        headline: err instanceof Error ? err.message : 'Unable to reach backend control plane.',
        severity: 'HIGH',
        isNoise: false,
      });
    } finally {
      setIsDispatchingWhatsApp(null);
    }
  };

  const handleTestEmail = async (
    recipients?: string,
    sender?: string,
    smtpHost?: string
  ): Promise<{ receipt?: EmailDispatchReceipt; error?: string }> => {
    const payload: Record<string, string> = {};
    if (recipients?.trim()) payload.emailRecipients = recipients.trim();
    if (sender?.trim()) payload.emailSender = sender.trim();
    if (smtpHost?.trim()) payload.emailSmtpHost = smtpHost.trim();

    const res = await apiFetch('/api/system/test-email', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { error: data.error || `HTTP ${res.status}` };
    }
    return { receipt: data.receipt };
  };

  const handleDispatchToEmail = async (itemId: string) => {
    setIsDispatchingEmail(itemId);
    try {
      const res = await apiFetch('/api/system/dispatch-email', {
        method: 'POST',
        body: JSON.stringify({ itemId }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.item) {
        setNewsItems((prev) => prev.map((i) => (i.id === itemId ? data.item : i)));
      }
      if (data.stats) setStats(data.stats);
      if (!res.ok || !data.success) {
        showToast({
          title: 'Email Line Not Configured',
          headline: data.receipt?.responseDetail || data.error || 'Email transport is unwired in Stage 1.',
          severity: 'MEDIUM',
          isNoise: true,
        });
      }
    } catch (err: unknown) {
      showToast({
        title: 'Email Dispatch Failed',
        headline: err instanceof Error ? err.message : 'Unable to reach backend control plane.',
        severity: 'HIGH',
        isNoise: false,
      });
    } finally {
      setIsDispatchingEmail(null);
    }
  };

  const handleResetSystem = async () => {
    try {
      const res = await apiFetch('/api/system/reset', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast({
          title: 'Reset Rejected',
          headline: data.error || `HTTP ${res.status}`,
          severity: 'HIGH',
          isNoise: false,
        });
        return;
      }
      showToast({
        title: 'System Feeds Reset',
        headline: 'Active incident stream cleared and fresh scan queued.',
        severity: 'MEDIUM',
        isNoise: true,
      });
    } catch (err: unknown) {
      showToast({
        title: 'Reset Failed',
        headline: err instanceof Error ? err.message : 'Unable to reach backend control plane.',
        severity: 'HIGH',
        isNoise: false,
      });
    }
  };

  // Render Fail-Closed Authentication Gate when no active session exists
  if (!authToken || !currentUser) {
    return (
      <div className="min-h-screen bg-[#07080d] bg-[radial-gradient(ellipse_80%_80%_at_50%_-20%,rgba(120,119,198,0.16),rgba(255,255,255,0))] text-slate-100 flex flex-col justify-between p-4 sm:p-6">
        <div className="max-w-md w-full mx-auto my-auto rounded-2xl border border-white/[0.1] bg-black/50 backdrop-blur-2xl p-6 sm:p-8 shadow-2xl space-y-6">
          <div className="space-y-2 text-center">
            <div className="inline-flex items-center justify-center w-12 h-12 rounded-2xl bg-indigo-500/10 border border-indigo-500/30 mx-auto">
              <Lock className="w-6 h-6 text-indigo-300" />
            </div>
            <h1 className="text-xl font-semibold text-white tracking-tight">
              SkyAlert
            </h1>
            <p className="text-xs font-medium text-indigo-300">
              Disruption Management System
            </p>
            <p className="text-xs text-slate-400">
              {authStatusLoading
                ? 'Checking Disruption Management System security posture...'
                : bootstrapRequired
                ? 'Global Disruption Intelligence & Management Platform · Initial Administrator Setup'
                : 'Global Disruption Intelligence & Management Platform · Authenticated session required.'}
            </p>
          </div>

          {authStatusLoading ? (
            <div className="flex items-center justify-center py-6 text-xs text-slate-400 gap-2">
              <RefreshCw className="w-4 h-4 animate-spin" />
              <span>Loading SkyAlert Disruption Management System...</span>
            </div>
          ) : (
            <form onSubmit={handleAuthSubmit} className="space-y-4">
              {bootstrapRequired && (
                <div className="p-3 rounded-xl bg-amber-950/30 border border-amber-500/30 text-[11px] text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span>
                    One-time setup: create the Administrator passcode (minimum 10 characters). Session credentials stay in memory only.
                  </span>
                </div>
              )}

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Username {bootstrapRequired ? '(Administrator)' : '(Optional unless using provisioned role)'}
                </label>
                <input
                  type="text"
                  autoComplete="username"
                  placeholder={bootstrapRequired ? 'admin' : 'admin / operator / viewer'}
                  value={loginUsername}
                  onChange={(e) => setLoginUsername(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-black/50 border border-white/[0.12] text-sm text-white placeholder-slate-500 focus:outline-none focus:border-indigo-400"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Passcode</label>
                <input
                  type="password"
                  autoComplete={bootstrapRequired ? 'new-password' : 'current-password'}
                  placeholder={bootstrapRequired ? 'Minimum 10 characters' : 'Enter role passcode'}
                  value={loginPasscode}
                  onChange={(e) => setLoginPasscode(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-black/50 border border-white/[0.12] text-sm text-white placeholder-slate-500 focus:outline-none focus:border-indigo-400"
                />
              </div>

              {bootstrapRequired && (
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Confirm Administrator Passcode</label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    placeholder="Re-enter passcode"
                    value={confirmPasscode}
                    onChange={(e) => setConfirmPasscode(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-black/50 border border-white/[0.12] text-sm text-white placeholder-slate-500 focus:outline-none focus:border-indigo-400"
                  />
                </div>
              )}

              {authError && (
                <div className="p-3 rounded-xl bg-red-950/40 border border-red-500/40 text-xs text-red-200">
                  {authError}
                </div>
              )}

              <button
                type="submit"
                disabled={authSubmitting}
                className="w-full py-2.5 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-sm font-medium flex items-center justify-center gap-2 transition-colors"
              >
                {authSubmitting ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <KeyRound className="w-4 h-4" />
                )}
                <span>
                  {bootstrapRequired ? 'Initialize Administrator & Sign In' : 'Sign In to SkyAlert'}
                </span>
              </button>
            </form>
          )}
        </div>

        <footer className="py-4 text-center text-xs text-slate-500">
          SkyAlert | Disruption Management System · Global Disruption Intelligence &amp; Management Platform · Mushtaq Saleem - BCD All Rights Reserved
        </footer>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#07080d] bg-[radial-gradient(ellipse_80%_80%_at_50%_-20%,rgba(120,119,198,0.14),rgba(255,255,255,0))] text-slate-100 flex flex-col font-sans selection:bg-white/20 selection:text-white">
      {/* System Daemon Header */}
      <SystemHeader
        config={config}
        stats={stats}
        currentUser={currentUser}
        isPolling={isPolling}
        isFetchingLive={isFetchingLive}
        onToggleArmed={handleToggleArmed}
        onToggleSound={handleToggleSound}
        onTriggerPoll={handleTriggerPoll}
        onFetchLiveFeeds={handleFetchLiveFeeds}
        onOpenConfigModal={() => setIsConfigModalOpen(true)}
        onOpenIngestModal={() => setIsIngestModalOpen(true)}
        onResetSystem={handleResetSystem}
        onLogout={handleLogout}
      />

      {/* Real-Time Toast Notification */}
      {activeToast && (
        <div className="fixed top-16 right-4 z-50 max-w-md animate-in slide-in-from-top-4 fade-in duration-300">
          <div
            className={`rounded-2xl border p-4 shadow-2xl backdrop-blur-2xl text-xs flex items-start gap-3 ${
              activeToast.isNoise
                ? 'bg-slate-900/90 border-white/[0.1] text-slate-300'
                : activeToast.severity === 'CRITICAL'
                ? 'bg-red-950/90 border-red-500/50 text-white'
                : 'bg-indigo-950/90 border-[#5059C9]/50 text-white'
            }`}
          >
            <div className="p-2 rounded-xl bg-black/40">
              {activeToast.isNoise ? (
                <ShieldCheck className="w-4 h-4 text-sky-400" />
              ) : (
                <Send className="w-4 h-4 text-emerald-400 animate-pulse" />
              )}
            </div>
            <div className="flex-1">
              <div className="font-semibold mb-0.5">{activeToast.title}</div>
              <p className="text-[11px] text-slate-300 leading-snug line-clamp-2">
                {activeToast.headline}
              </p>
            </div>
            <button onClick={() => setActiveToast(null)} className="text-slate-400 hover:text-white">
              &times;
            </button>
          </div>
        </div>
      )}

      {/* System Workspace */}
      <main className="flex-1 max-w-7xl w-full mx-auto p-4 sm:p-6 lg:p-8 space-y-6">
        {/* Company Data-Protected Communication Lines Hub */}
        <TeamsConnectionBanner
          config={config}
          userRole={currentUser.role}
          latestItem={selectedItem || newsItems[0] || null}
          onSaveConfig={handleSaveConfig}
          onTestWelcomeMessage={handleTestWelcomeMessage}
          onTestWhatsApp={handleTestWhatsApp}
          onTestEmail={handleTestEmail}
        />

        {/* 3-Stage Pipeline Diagram with Deduplication Tracking */}
        <PipelineVisualizer stats={stats} config={config} />

        {/* Interactive Global Flight Disruption Heat Map */}
        <DisruptionHeatMap
          newsItems={newsItems}
          selectedItem={selectedItem}
          onSelectItem={(item) => setSelectedItem(item)}
        />

        {/* Real-time Ingestion & Multi-Channel Outbox Stream */}
        <NewsStreamView
          newsItems={newsItems}
          config={config}
          userRole={currentUser.role}
          selectedItem={selectedItem}
          onSelectItem={(item) => setSelectedItem(item)}
          onOpenTeamsPreview={(item) => setPreviewItem(item)}
          onDispatchToTeams={handleDispatchToTeams}
          onDispatchToWhatsApp={handleDispatchToWhatsApp}
          onDispatchToEmail={handleDispatchToEmail}
          onResolveItem={handleResolveItem}
          isDispatching={isDispatching}
          isDispatchingWhatsApp={isDispatchingWhatsApp}
          isDispatchingEmail={isDispatchingEmail}
        />
      </main>

      <footer className="border-t border-white/[0.06] py-5 px-4 text-center text-xs text-slate-500">
        SkyAlert | Disruption Management System · Global Disruption Intelligence &amp; Management Platform · Mushtaq Saleem - BCD All Rights Reserved
      </footer>

      {/* Modals */}
      <TeamsChannelConfigModal
        config={config}
        userRole={currentUser.role}
        sampleItem={selectedItem || newsItems[0]}
        isOpen={isConfigModalOpen}
        onClose={() => setIsConfigModalOpen(false)}
        onSaveConfig={handleSaveConfig}
        onTestTeamsWebhook={handleTestTeamsWebhook}
      />

      <TeamsCardPreviewModal
        item={previewItem}
        userRole={currentUser.role}
        isOpen={!!previewItem}
        onClose={() => setPreviewItem(null)}
        onDispatchToTeams={handleDispatchToTeams}
        isDispatching={isDispatching === previewItem?.id}
      />

      <IngestNewsModal
        isOpen={isIngestModalOpen}
        onClose={() => setIsIngestModalOpen(false)}
        onIngestNews={handleIngestNews}
      />
    </div>
  );
}
