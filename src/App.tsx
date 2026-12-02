import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  AuthSessionUser,
  BroadcastAuditEntry,
  BroadcastPriority,
  ConfigUpdatePayload,
  DepartmentGroup,
  EmailDispatchReceipt,
  IngestedNewsItem,
  InternalBroadcast,
  OpsUserAccount,
  PublicSystemDaemonConfig,
  SystemDaemonStats,
  UserRole,
  WallboardPayload,
  WhatsAppDispatchReceipt,
} from './types/alert';
import { SystemHeader } from './components/SystemHeader';
import { PipelineVisualizer } from './components/PipelineVisualizer';
import { DisruptionHeatMap } from './components/DisruptionHeatMap';
import { NewsStreamView } from './components/NewsStreamView';
import { WallboardView } from './components/WallboardView';
import { BroadcastManagementPanel } from './components/BroadcastManagementPanel';
import { DepartmentResponsePanel } from './components/DepartmentResponsePanel';
import { UserManagementPanel } from './components/UserManagementPanel';
import { TeamsChannelConfigModal } from './components/TeamsChannelConfigModal';
import { TeamsCardPreviewModal } from './components/TeamsCardPreviewModal';
import { TeamsConnectionBanner } from './components/TeamsConnectionBanner';
import { soundEngine } from './utils/audioAlert';
import { parseAuthLoginResponse } from './utils/authClient';
import {
  computeWallboardOverview,
  projectWallboardIncident,
  sortManagementAttentionIncidents,
} from './utils/wallboardUtils';
import {
  ShieldCheck,
  ShieldAlert,
  Send,
  Lock,
  KeyRound,
  AlertTriangle,
  RefreshCw,
  Megaphone,
  Inbox,
  Activity,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Radio,
  Sliders,
  Monitor,
  Users,
} from 'lucide-react';

type AppRoute = '/' | '/wallboard';

function resolveAppRoute(pathname: string): AppRoute {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  return normalized === '/wallboard' ? '/wallboard' : '/';
}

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
  minSeverity: 'HIGH',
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
  const [authConfigured, setAuthConfigured] = useState(true);

  // Individual PIN login state
  const [loginPin, setLoginPin] = useState('');
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [routePath, setRoutePath] = useState<AppRoute>(() =>
    typeof window !== 'undefined' ? resolveAppRoute(window.location.pathname) : '/'
  );

  const [newsItems, setNewsItems] = useState<IngestedNewsItem[]>([]);
  const [config, setConfig] = useState<PublicSystemDaemonConfig>(INITIAL_PUBLIC_CONFIG);
  const [stats, setStats] = useState<SystemDaemonStats>(INITIAL_STATS);

  // Read-only Wallboard state (/wallboard — accessible without login)
  const [wallboardPayload, setWallboardPayload] = useState<WallboardPayload | null>(null);
  const [wallboardLoading, setWallboardLoading] = useState(false);
  const [wallboardError, setWallboardError] = useState<string | null>(null);
  const [lastWallboardSyncAt, setLastWallboardSyncAt] = useState<string | null>(null);

  // Console workspace & Admin User/PIN management state
  const [consoleTab, setConsoleTab] = useState<
    'DISRUPTIONS' | 'BROADCASTS' | 'DEPARTMENT_RESPONSE' | 'USERS'
  >('DISRUPTIONS');
  const [departments, setDepartments] = useState<DepartmentGroup[]>([]);
  const [broadcasts, setBroadcasts] = useState<InternalBroadcast[]>([]);
  const [broadcastLoading, setBroadcastLoading] = useState(false);
  const [broadcastError, setBroadcastError] = useState<string | null>(null);
  const [opsUsers, setOpsUsers] = useState<OpsUserAccount[]>([]);
  const [opsUsersLoading, setOpsUsersLoading] = useState(false);
  const [opsUsersError, setOpsUsersError] = useState<string | null>(null);
  const [preselectedBroadcastIncidentId, setPreselectedBroadcastIncidentId] = useState<string | null>(
    null
  );
  const [showChannelDiagnostics, setShowChannelDiagnostics] = useState(false);

  const [selectedItem, setSelectedItem] = useState<IngestedNewsItem | null>(null);
  const [previewItem, setPreviewItem] = useState<IngestedNewsItem | null>(null);
  const [isConfigModalOpen, setIsConfigModalOpen] = useState(false);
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
      const res = await fetch('/api/auth/status', {
        headers: { Accept: 'application/json' },
      });
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.toLowerCase().includes('application/json')) {
        setAuthConfigured(false);
        setAuthError(
          `Authentication status endpoint returned an unexpected non-JSON response (HTTP ${res.status}).`
        );
        return;
      }
      if (res.ok) {
        const data = await res.json();
        setAuthConfigured(Boolean(data?.authConfigured));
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

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      setRoutePath(resolveAppRoute(window.location.pathname));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.title =
      routePath === '/wallboard'
        ? 'SkyAlert | BCD Global Operations Wallboard'
        : 'SkyAlert | Disruption Management System';
  }, [routePath]);

  const navigateTo = useCallback((nextRoute: AppRoute) => {
    if (typeof window !== 'undefined') {
      if (resolveAppRoute(window.location.pathname) !== nextRoute) {
        window.history.pushState(null, '', nextRoute);
      }
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
    setRoutePath(nextRoute);
  }, []);

  const clearSession = useCallback(() => {
    setAuthToken(null);
    setCurrentUser(null);
    setNewsItems([]);
    setDepartments([]);
    setBroadcasts([]);
    setBroadcastError(null);
    setBroadcastLoading(false);
    setOpsUsers([]);
    setOpsUsersError(null);
    setOpsUsersLoading(false);
    setConsoleTab('DISRUPTIONS');
    setSelectedItem(null);
    setPreviewItem(null);
    setIsConfigModalOpen(false);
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

    if (!loginPin) {
      setAuthError('Individual PIN is required.');
      return;
    }

    setAuthSubmitting(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Requested-With': 'SkyAlert-UI',
        },
        body: JSON.stringify({ pin: loginPin }),
      });

      const outcome = await parseAuthLoginResponse(res);
      if (outcome.ok === false) {
        setAuthError(outcome.error);
        return;
      }

      setAuthToken(outcome.token);
      setCurrentUser(outcome.user);
      setLoginPin('');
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

  const fetchWallboard = useCallback(
    async (showLoadingIndicator = false) => {
      if (showLoadingIndicator) {
        setWallboardLoading(true);
      }
      try {
        const res = authToken
          ? await apiFetch('/api/wallboard')
          : await fetch('/api/wallboard', { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          setWallboardError(
            (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
              ? data.error
              : null) || `Unable to load wallboard telemetry (HTTP ${res.status}).`
          );
          return;
        }
        if (data && typeof data === 'object') {
          setWallboardPayload(data as WallboardPayload);
          setWallboardError(null);
          setLastWallboardSyncAt(new Date().toISOString());
        }
      } catch (err: unknown) {
        setWallboardError(
          err instanceof Error ? err.message : 'Unable to reach wallboard telemetry endpoint.'
        );
      } finally {
        if (showLoadingIndicator) {
          setWallboardLoading(false);
        }
      }
    },
    [authToken, apiFetch]
  );

  // Anonymous read-only auto-refresh when viewing /wallboard without signing in
  useEffect(() => {
    if (routePath !== '/wallboard' || authToken) return;
    void fetchWallboard(true);
    const timer = setInterval(() => {
      void fetchWallboard(false);
    }, 15000);
    return () => clearInterval(timer);
  }, [routePath, authToken, fetchWallboard]);

  const fetchOpsUsers = useCallback(
    async (showLoading = false) => {
      if (!authToken || currentUser?.role !== 'ADMIN') return;
      if (showLoading) setOpsUsersLoading(true);
      try {
        const res = await apiFetch('/api/users');
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setOpsUsersError(data.error || `Failed to load user directory (HTTP ${res.status}).`);
          return;
        }
        if (Array.isArray(data.users)) {
          setOpsUsers(data.users);
        }
        setOpsUsersError(null);
      } catch (err: unknown) {
        setOpsUsersError(
          err instanceof Error ? err.message : 'Unable to reach user management service.'
        );
      } finally {
        if (showLoading) setOpsUsersLoading(false);
      }
    },
    [authToken, currentUser?.role, apiFetch]
  );

  const fetchBroadcastData = useCallback(
    async (showLoading = false) => {
      if (!authToken) return;
      if (showLoading) setBroadcastLoading(true);
      try {
        const includeInactive = currentUser?.role !== 'VIEWER';
        const [deptRes, bcRes] = await Promise.all([
          apiFetch(`/api/departments${includeInactive ? '?includeInactive=true' : ''}`),
          apiFetch('/api/broadcasts'),
        ]);
        const deptData = await deptRes.json().catch(() => ({}));
        const bcData = await bcRes.json().catch(() => ({}));
        if (!deptRes.ok) {
          setBroadcastError(deptData.error || `Failed to load departments (HTTP ${deptRes.status}).`);
          return;
        }
        if (!bcRes.ok) {
          setBroadcastError(bcData.error || `Failed to load broadcasts (HTTP ${bcRes.status}).`);
          return;
        }
        if (Array.isArray(deptData.departments)) setDepartments(deptData.departments);
        if (Array.isArray(bcData.broadcasts)) setBroadcasts(bcData.broadcasts);
        setBroadcastError(null);
      } catch (err: unknown) {
        setBroadcastError(
          err instanceof Error ? err.message : 'Unable to reach internal broadcast service.'
        );
      } finally {
        if (showLoading) setBroadcastLoading(false);
      }
    },
    [authToken, currentUser?.role, apiFetch]
  );

  // Authenticated SSE stream via fetch + ReadableStream (native EventSource cannot carry Bearer headers)
  useEffect(() => {
    if (!authToken) return;

    const controller = new AbortController();
    let pollInterval: ReturnType<typeof setInterval> | null = null;
    let wallboardRefreshInterval: ReturnType<typeof setInterval> | null = null;
    let unmounted = false;

    const handleSseEvent = (eventType: string, rawData: string) => {
      if (!rawData) return;

      // On /wallboard, never hydrate console config/secrets into state; re-fetch projected /api/wallboard
      if (routePath === '/wallboard') {
        if (
          eventType === 'NEW_ITEM' ||
          eventType === 'ITEM_UPDATED' ||
          eventType === 'ITEM_AUTO_REMOVED' ||
          eventType === 'CONFIG_UPDATED' ||
          eventType === 'RESET' ||
          eventType === 'BROADCAST_UPDATED'
        ) {
          void fetchWallboard(false);
        }
        return;
      }

      if (eventType === 'BROADCAST_UPDATED') {
        void fetchBroadcastData(false);
        return;
      }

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

    const fetchConsoleData = () => {
      void fetchSystemManually();
      void fetchBroadcastData(false);
    };

    const startFallbackPolling = () => {
      if (!pollInterval && !unmounted) {
        pollInterval = setInterval(
          routePath === '/wallboard' ? () => void fetchWallboard(false) : fetchConsoleData,
          routePath === '/wallboard' ? 10000 : 5000
        );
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
    if (routePath === '/wallboard') {
      void fetchWallboard(true);
      wallboardRefreshInterval = setInterval(() => {
        void fetchWallboard(false);
      }, 15000);
    } else {
      fetchSystemManually();
      void fetchBroadcastData(true);
      if (currentUser?.role === 'ADMIN') {
        void fetchOpsUsers(true);
      }
    }

    return () => {
      unmounted = true;
      controller.abort();
      if (pollInterval) clearInterval(pollInterval);
      if (wallboardRefreshInterval) clearInterval(wallboardRefreshInterval);
    };
  }, [
    authToken,
    currentUser?.role,
    routePath,
    apiFetch,
    clearSession,
    showToast,
    fetchWallboard,
    fetchBroadcastData,
    fetchOpsUsers,
  ]);

  const handleCreateDepartment = async (payload: {
    code: string;
    name: string;
    description?: string;
  }) => {
    const res = await apiFetch('/api/departments', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to create department (HTTP ${res.status}).`);
    }
    await fetchBroadcastData(false);
  };

  const handleUpdateDepartment = async (
    id: number,
    payload: { name?: string; description?: string; isActive?: boolean }
  ) => {
    const res = await apiFetch(`/api/departments/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to update department (HTTP ${res.status}).`);
    }
    await fetchBroadcastData(false);
  };

  const handleCreateBroadcast = async (payload: {
    linkedIncidentId: string;
    title: string;
    message: string;
    priority: BroadcastPriority;
    departmentIds: number[];
    publishImmediately?: boolean;
  }) => {
    const res = await apiFetch('/api/broadcasts', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to create broadcast (HTTP ${res.status}).`);
    }
    await fetchBroadcastData(false);
    showToast({
      title: payload.publishImmediately ? 'Internal Instruction Published' : 'Broadcast Draft Saved',
      headline: payload.title,
      severity: payload.priority === 'CRITICAL' ? 'CRITICAL' : 'HIGH',
      isNoise: false,
    });
  };

  const handleUpdateDraftBroadcast = async (
    id: string,
    payload: {
      title?: string;
      message?: string;
      priority?: BroadcastPriority;
      departmentIds?: number[];
    }
  ) => {
    const res = await apiFetch(`/api/broadcasts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to update draft broadcast (HTTP ${res.status}).`);
    }
    await fetchBroadcastData(false);
  };

  const handlePublishBroadcast = async (id: string) => {
    const res = await apiFetch(`/api/broadcasts/${encodeURIComponent(id)}/publish`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast({
        title: 'Publish Rejected',
        headline: data.error || `HTTP ${res.status}`,
        severity: 'HIGH',
        isNoise: false,
      });
      throw new Error(data.error || `Failed to publish broadcast (HTTP ${res.status}).`);
    }
    await fetchBroadcastData(false);
    showToast({
      title: 'Broadcast Published to Departments',
      headline: data.broadcast?.title || id,
      severity: 'HIGH',
      isNoise: false,
    });
  };

  const handleCancelBroadcast = async (id: string, reason?: string) => {
    const res = await apiFetch(`/api/broadcasts/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast({
        title: 'Cancellation Rejected',
        headline: data.error || `HTTP ${res.status}`,
        severity: 'HIGH',
        isNoise: false,
      });
      throw new Error(data.error || `Failed to cancel broadcast (HTTP ${res.status}).`);
    }
    await fetchBroadcastData(false);
  };

  const handleMarkBroadcastViewed = async (broadcastId: string, departmentId: number) => {
    const res = await apiFetch(`/api/broadcasts/${encodeURIComponent(broadcastId)}/view`, {
      method: 'POST',
      body: JSON.stringify({ departmentId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to mark viewed (HTTP ${res.status}).`);
    }
    await fetchBroadcastData(false);
  };

  const handleAcknowledgeBroadcast = async (
    broadcastId: string,
    payload: { departmentId: number; responseNote?: string; markCompleted?: boolean }
  ) => {
    const res = await apiFetch(`/api/broadcasts/${encodeURIComponent(broadcastId)}/acknowledge`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to record acknowledgement (HTTP ${res.status}).`);
    }
    await fetchBroadcastData(false);
  };

  const handleFetchBroadcastAuditLogs = async (id: string): Promise<BroadcastAuditEntry[]> => {
    const res = await apiFetch(`/api/broadcasts/${encodeURIComponent(id)}/audit`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to load audit history (HTTP ${res.status}).`);
    }
    return Array.isArray(data.auditLogs) ? data.auditLogs : [];
  };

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

  const handleCreateOpsUser = async (payload: {
    userKey: string;
    displayName: string;
    role: UserRole;
    pin: string;
  }) => {
    const res = await apiFetch('/api/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to create user (HTTP ${res.status}).`);
    }
    await fetchOpsUsers(false);
  };

  const handleUpdateOpsUser = async (
    id: number,
    payload: { displayName?: string; role?: UserRole; isActive?: boolean }
  ) => {
    const res = await apiFetch(`/api/users/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to update user (HTTP ${res.status}).`);
    }
    await fetchOpsUsers(false);
  };

  const handleResetOpsUserPin = async (id: number, pin: string) => {
    const res = await apiFetch(`/api/users/${id}/reset-pin`, {
      method: 'POST',
      body: JSON.stringify({ pin }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to reset PIN (HTTP ${res.status}).`);
    }
    await fetchOpsUsers(false);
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

  const operationalIncidents = useMemo(
    () =>
      newsItems
        .filter((item) => {
          if (item.isFilteredOut || item.isDuplicateDropped) return false;
          if (item.status === 'RESOLVED') {
            return (
              item.severity === 'CRITICAL' ||
              item.severity === 'HIGH' ||
              item.previousSeverity === 'CRITICAL' ||
              item.previousSeverity === 'HIGH'
            );
          }
          return item.severity === 'CRITICAL' || item.severity === 'HIGH';
        })
        .map(projectWallboardIncident),
    [newsItems]
  );

  const operationalOverview = useMemo(
    () => computeWallboardOverview(operationalIncidents),
    [operationalIncidents]
  );

  const managementAttention = useMemo(
    () => sortManagementAttentionIncidents(operationalIncidents).slice(0, 4),
    [operationalIncidents]
  );

  const publishedBroadcasts = useMemo(
    () => broadcasts.filter((b) => b.status === 'PUBLISHED'),
    [broadcasts]
  );

  const pendingDeptAckCount = useMemo(
    () => publishedBroadcasts.reduce((acc, b) => acc + b.summary.outstandingCount, 0),
    [publishedBroadcasts]
  );

  const latestFeedTimestamp = useMemo(() => {
    const raw = stats.lastIngestedTimestamp || newsItems[0]?.ingestedAt || null;
    if (!raw) return 'Awaiting scan';
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return 'Awaiting scan';
    return d.toISOString().slice(11, 19) + ' UTC';
  }, [stats.lastIngestedTimestamp, newsItems]);

  // Public Read-Only TV Wallboard (/wallboard) — No Login Required
  if (routePath === '/wallboard') {
    return (
      <WallboardView
        payload={wallboardPayload}
        loading={wallboardLoading}
        error={wallboardError}
        lastClientSyncAt={lastWallboardSyncAt}
        isAuthenticated={Boolean(authToken && currentUser)}
        canAccessConsole={Boolean(
          currentUser && (currentUser.role === 'ADMIN' || currentUser.role === 'OPERATOR')
        )}
        onRefresh={() => void fetchWallboard(true)}
        onNavigateToConsole={() => navigateTo('/')}
        onLogout={handleLogout}
      />
    );
  }

  // Operations Console Authentication Gate — Individual PIN Access
  if (!authToken || !currentUser) {
    return (
      <div className="min-h-screen bg-[#070d17] text-slate-100 flex flex-col justify-between p-4 sm:p-6">
        <div className="max-w-md w-full mx-auto my-auto rounded-xl border border-slate-800 bg-[#0d1523] p-6 sm:p-8 shadow-2xl space-y-6">
          <div className="space-y-2 text-center">
            <div className="inline-flex items-center justify-center w-12 h-12 rounded-xl bg-sky-950/60 border border-sky-700/60 mx-auto">
              <Lock className="w-5 h-5 text-sky-300" />
            </div>
            <h1 className="text-xl font-bold text-white tracking-tight">
              SkyAlert
            </h1>
            <p className="text-xs font-medium text-sky-300">
              Operations Console · Individual PIN Access
            </p>
            <p className="text-xs text-slate-400">
              {authStatusLoading
                ? 'Checking Disruption Management System security posture...'
                : 'Enter your assigned supervisor or manager PIN to review automated disruption alerts and broadcasts.'}
            </p>
          </div>

          {authStatusLoading ? (
            <div className="flex items-center justify-center py-6 text-xs text-slate-400 gap-2">
              <RefreshCw className="w-4 h-4 animate-spin" />
              <span>Loading SkyAlert Operations Console...</span>
            </div>
          ) : (
            <form onSubmit={handleAuthSubmit} className="space-y-4">
              {!authConfigured && (
                <div className="p-3 rounded-lg bg-amber-950/35 border border-amber-700/60 text-xs text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span>
                    No active operations PINs or server passcodes are configured yet. Set{' '}
                    <code className="font-mono text-amber-100">SKYALERT_ADMIN_PASSCODE</code> in
                    runtime secrets (or provision an active user account) before signing in.
                  </span>
                </div>
              )}

              <div>
                <label htmlFor="ops-pin-input" className="block text-xs text-slate-400 mb-1">
                  Individual Operations PIN
                </label>
                <input
                  id="ops-pin-input"
                  type="password"
                  autoComplete="current-password"
                  autoFocus
                  placeholder="Enter your individual PIN"
                  value={loginPin}
                  onChange={(e) => setLoginPin(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-lg bg-[#09101b] border border-slate-700 font-mono text-sm text-white placeholder-slate-500 focus:outline-none focus:border-sky-400"
                />
              </div>

              {authError && (
                <div className="p-3 rounded-lg bg-red-950/40 border border-red-700/60 text-xs text-red-200">
                  {authError}
                </div>
              )}

              <button
                type="submit"
                disabled={authSubmitting}
                className="w-full py-2.5 px-4 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-sm font-medium flex items-center justify-center gap-2 transition-colors"
              >
                {authSubmitting ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <KeyRound className="w-4 h-4" />
                )}
                <span>Sign In with PIN</span>
              </button>

              <div className="pt-2 border-t border-slate-800/80 text-center">
                <button
                  type="button"
                  onClick={() => navigateTo('/wallboard')}
                  className="w-full py-2 px-3 rounded-lg border border-slate-700 bg-[#09101b] hover:bg-slate-800/80 text-xs text-slate-200 flex items-center justify-center gap-2 transition-colors"
                >
                  <Monitor className="w-3.5 h-3.5 text-sky-400" />
                  <span>Open Read-Only TV Wallboard (No Login)</span>
                </button>
              </div>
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
    <div className="min-h-screen bg-[#070d17] text-slate-100 flex flex-col font-sans overflow-x-hidden selection:bg-sky-500/30 selection:text-white">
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
        onResetSystem={handleResetSystem}
        onLogout={handleLogout}
        onOpenWallboard={() => navigateTo('/wallboard')}
      />

      {/* Real-Time Toast Notification */}
      {activeToast && (
        <div className="fixed top-16 right-4 z-50 max-w-md animate-in slide-in-from-top-4 fade-in duration-300">
          <div
            className={`rounded-xl border p-4 shadow-2xl text-xs flex items-start gap-3 ${
              activeToast.isNoise
                ? 'bg-[#0e1726] border-slate-700 text-slate-200'
                : activeToast.severity === 'CRITICAL'
                ? 'bg-red-950/95 border-red-600/70 text-white'
                : 'bg-[#101c31] border-sky-600/60 text-white'
            }`}
          >
            <div className="p-2 rounded-lg bg-[#09101b] border border-slate-800">
              {activeToast.isNoise ? (
                <ShieldCheck className="w-4 h-4 text-sky-400" />
              ) : (
                <Send className="w-4 h-4 text-emerald-400" />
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
      <main className="flex-1 max-w-[1440px] w-full mx-auto px-3 sm:px-6 lg:px-8 py-5 space-y-5">
        {/* Console Workspace Switcher (Operations Overview / Internal Broadcasts / Department Response) */}
        <nav
          aria-label="SkyAlert Console Views"
          className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3.5"
        >
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setConsoleTab('DISRUPTIONS')}
              className={`px-3.5 py-2 rounded-lg text-xs font-medium flex items-center gap-2 border transition-colors ${
                consoleTab === 'DISRUPTIONS'
                  ? 'bg-slate-100 text-slate-950 border-slate-100 font-semibold'
                  : 'bg-[#0d1523] hover:bg-[#131e31] text-slate-300 border-slate-800'
              }`}
            >
              <Activity className="w-3.5 h-3.5" />
              <span>Operations Overview</span>
            </button>

            <button
              type="button"
              onClick={() => setConsoleTab('BROADCASTS')}
              className={`px-3.5 py-2 rounded-lg text-xs font-medium flex items-center gap-2 border transition-colors ${
                consoleTab === 'BROADCASTS'
                  ? 'bg-slate-100 text-slate-950 border-slate-100 font-semibold'
                  : 'bg-[#0d1523] hover:bg-[#131e31] text-slate-300 border-slate-800'
              }`}
            >
              <Megaphone className="w-3.5 h-3.5" />
              <span>Broadcast Management</span>
              <span
                className={`px-1.5 py-0.5 rounded font-mono text-[10px] tabular-nums ${
                  consoleTab === 'BROADCASTS' ? 'bg-slate-900 text-white' : 'bg-slate-800 text-slate-200'
                }`}
              >
                {publishedBroadcasts.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setConsoleTab('DEPARTMENT_RESPONSE')}
              className={`px-3.5 py-2 rounded-lg text-xs font-medium flex items-center gap-2 border transition-colors ${
                consoleTab === 'DEPARTMENT_RESPONSE'
                  ? 'bg-slate-100 text-slate-950 border-slate-100 font-semibold'
                  : 'bg-[#0d1523] hover:bg-[#131e31] text-slate-300 border-slate-800'
              }`}
            >
              <Inbox className="w-3.5 h-3.5" />
              <span>Department Response</span>
              <span
                className={`px-1.5 py-0.5 rounded font-mono text-[10px] tabular-nums ${
                  consoleTab === 'DEPARTMENT_RESPONSE'
                    ? 'bg-slate-900 text-white'
                    : pendingDeptAckCount > 0
                    ? 'bg-amber-950 text-amber-200 border border-amber-700/60'
                    : 'bg-slate-800 text-slate-300'
                }`}
              >
                {pendingDeptAckCount}
              </span>
            </button>

            {currentUser.role === 'ADMIN' && (
              <button
                type="button"
                onClick={() => {
                  setConsoleTab('USERS');
                  void fetchOpsUsers(true);
                }}
                className={`px-3.5 py-2 rounded-lg text-xs font-medium flex items-center gap-2 border transition-colors ${
                  consoleTab === 'USERS'
                    ? 'bg-slate-100 text-slate-950 border-slate-100 font-semibold'
                    : 'bg-[#0d1523] hover:bg-[#131e31] text-slate-300 border-slate-800'
                }`}
              >
                <Users className="w-3.5 h-3.5" />
                <span>Users &amp; PINs</span>
              </button>
            )}
          </div>

          <div className="hidden md:flex items-center gap-2 text-xs font-mono tabular-nums text-slate-400">
            <Radio className={`w-3.5 h-3.5 ${config.systemArmed ? 'text-emerald-400' : 'text-amber-400'}`} />
            <span>Last feed check: {latestFeedTimestamp}</span>
          </div>
        </nav>

        {consoleTab === 'USERS' && currentUser.role === 'ADMIN' ? (
          <UserManagementPanel
            users={opsUsers}
            currentUsername={currentUser.username}
            loading={opsUsersLoading}
            error={opsUsersError}
            onRefresh={() => fetchOpsUsers(true)}
            onCreateUser={handleCreateOpsUser}
            onUpdateUser={handleUpdateOpsUser}
            onResetPin={handleResetOpsUserPin}
          />
        ) : consoleTab === 'BROADCASTS' ? (
          <BroadcastManagementPanel
            userRole={currentUser.role}
            incidents={newsItems}
            departments={departments}
            broadcasts={broadcasts}
            loading={broadcastLoading}
            error={broadcastError}
            preselectedIncidentId={preselectedBroadcastIncidentId}
            onCreateDepartment={handleCreateDepartment}
            onUpdateDepartment={handleUpdateDepartment}
            onCreateBroadcast={handleCreateBroadcast}
            onUpdateDraftBroadcast={handleUpdateDraftBroadcast}
            onPublishBroadcast={handlePublishBroadcast}
            onCancelBroadcast={handleCancelBroadcast}
            onFetchAuditLogs={handleFetchBroadcastAuditLogs}
          />
        ) : consoleTab === 'DEPARTMENT_RESPONSE' ? (
          <DepartmentResponsePanel
            userRole={currentUser.role}
            departments={departments}
            broadcasts={broadcasts}
            incidents={newsItems}
            onMarkViewed={handleMarkBroadcastViewed}
            onAcknowledge={handleAcknowledgeBroadcast}
          />
        ) : (
          <>
            {/* 1. Global Operational Situation & System Health Bar */}
            <section
              aria-label="Global Operational Situation"
              className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 rounded-xl border border-slate-800 bg-[#0d1523] divide-y lg:divide-y-0 sm:divide-x divide-slate-800"
            >
              <div className="p-3.5 sm:p-4">
                <div className="text-xs font-medium text-slate-400">Critical Incidents</div>
                <div
                  className={`mt-1 text-2xl sm:text-3xl font-bold font-mono tabular-nums ${
                    operationalOverview.criticalCount > 0 ? 'text-red-400' : 'text-white'
                  }`}
                >
                  {operationalOverview.criticalCount}
                </div>
                <div className="mt-1 text-xs text-slate-400">
                  {operationalOverview.criticalCount > 0 ? 'Immediate escalation' : 'None active'}
                </div>
              </div>

              <div className="p-3.5 sm:p-4">
                <div className="text-xs font-medium text-slate-400">High Incidents</div>
                <div
                  className={`mt-1 text-2xl sm:text-3xl font-bold font-mono tabular-nums ${
                    operationalOverview.highCount > 0 ? 'text-amber-300' : 'text-white'
                  }`}
                >
                  {operationalOverview.highCount}
                </div>
                <div className="mt-1 text-xs text-slate-400">
                  {operationalOverview.highCount > 0 ? 'Monitor closely' : 'None active'}
                </div>
              </div>

              <div className="p-3.5 sm:p-4">
                <div className="text-xs font-medium text-slate-400">Active Disruptions</div>
                <div className="mt-1 text-2xl sm:text-3xl font-bold font-mono tabular-nums text-white">
                  {operationalOverview.activeCount}
                </div>
                <div className="mt-1 text-xs font-mono tabular-nums text-emerald-300">
                  {operationalOverview.resolvedCount} resolved
                </div>
              </div>

              <div className="p-3.5 sm:p-4">
                <div className="text-xs font-medium text-slate-400">Verified Scope</div>
                {operationalOverview.affectedAirportCodes.length > 0 ? (
                  <>
                    <div className="mt-1 text-xl sm:text-2xl font-bold font-mono tabular-nums text-white">
                      {operationalOverview.affectedAirportCodes.length} airports
                    </div>
                    <div
                      className="mt-1 text-xs text-slate-300 truncate"
                      title={
                        operationalOverview.affectedAirlines.length > 0
                          ? operationalOverview.affectedAirlines.join(', ')
                          : 'Affected airlines not yet verified'
                      }
                    >
                      {operationalOverview.affectedAirlines.length > 0
                        ? `${operationalOverview.affectedAirlines.length} carrier(s): ${operationalOverview.affectedAirlines.slice(0, 2).join(', ')}`
                        : `${operationalOverview.affectedAirportCodes.slice(0, 4).join(', ')}`}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="mt-1.5 text-sm font-semibold text-amber-200/90">
                      {operationalOverview.activeCount > 0 ? 'Not yet verified' : 'None active'}
                    </div>
                    <div className="mt-1 text-xs text-slate-500">
                      {operationalOverview.activeCount > 0 ? 'Hub scope pending' : 'All hubs nominal'}
                    </div>
                  </>
                )}
              </div>

              <button
                type="button"
                onClick={() =>
                  setConsoleTab(pendingDeptAckCount > 0 ? 'DEPARTMENT_RESPONSE' : 'BROADCASTS')
                }
                className="p-3.5 sm:p-4 text-left hover:bg-[#111b2d] transition-colors"
              >
                <div className="text-xs font-medium text-slate-400">Internal Broadcasts</div>
                <div className="mt-1 text-2xl sm:text-3xl font-bold font-mono tabular-nums text-sky-300">
                  {publishedBroadcasts.length}
                </div>
                <div
                  className={`mt-1 text-xs font-mono tabular-nums ${
                    pendingDeptAckCount > 0 ? 'text-amber-300' : 'text-slate-400'
                  }`}
                >
                  {publishedBroadcasts.length > 0
                    ? `${pendingDeptAckCount} pending dept ack`
                    : 'No active broadcasts'}
                </div>
              </button>

              <div className="p-3.5 sm:p-4">
                <div className="text-xs font-medium text-slate-400">System Health</div>
                <div className="mt-1.5 flex items-center gap-2">
                  <span
                    className={`px-2 py-0.5 rounded border text-xs font-mono font-semibold ${
                      config.systemArmed
                        ? 'border-emerald-700/70 bg-emerald-950/50 text-emerald-200'
                        : 'border-amber-700/70 bg-amber-950/50 text-amber-200'
                    }`}
                  >
                    {config.systemArmed ? 'LIVE' : 'PAUSED'}
                  </span>
                  <span className="text-xs font-mono tabular-nums text-slate-300">
                    {config.pollingIntervalSeconds}s
                  </span>
                </div>
                <div className="mt-1.5 text-xs font-mono tabular-nums text-slate-400 truncate">
                  {latestFeedTimestamp}
                </div>
              </div>
            </section>

            {/* 2. Global Heatmap + Management Attention & Internal Coordination */}
            <section
              aria-label="Global Operational Picture"
              className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch"
            >
              <div className="lg:col-span-7 flex flex-col">
                <DisruptionHeatMap
                  newsItems={newsItems}
                  selectedItem={selectedItem}
                  onSelectItem={(item) => setSelectedItem(item)}
                  variant="console"
                />
              </div>

              <div className="lg:col-span-5 flex flex-col gap-4">
                {/* Management Attention */}
                <aside
                  aria-label="Management Attention"
                  className="rounded-xl border border-slate-800 bg-[#0d1523] p-4 flex-1 flex flex-col justify-between space-y-3"
                >
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
                      <div>
                        <h2 className="text-sm sm:text-base font-semibold text-white flex items-center gap-2">
                          <ShieldAlert className="w-4 h-4 text-amber-300 shrink-0" />
                          <span>Management Attention</span>
                        </h2>
                        <p className="text-xs text-slate-400">
                          Top active disruptions sorted by severity &amp; verification
                        </p>
                      </div>
                      <span className="text-xs font-mono tabular-nums text-slate-300">
                        {operationalOverview.activeCount} active
                      </span>
                    </div>

                    {managementAttention.length === 0 ? (
                      <div className="rounded-lg border border-emerald-900/60 bg-emerald-950/20 p-5 text-center space-y-1.5">
                        <CheckCircle2 className="w-6 h-6 text-emerald-400 mx-auto" />
                        <div className="text-sm font-semibold text-emerald-200">
                          Operations Stable
                        </div>
                        <p className="text-xs text-slate-300">
                          No active Critical or High disruptions require management action.
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {managementAttention.map((inc, idx) => {
                          const isSelected = selectedItem?.id === inc.id;
                          const airportCode =
                            inc.affectedAirports[0]?.code || inc.impactedFIRs[0] || 'Global';
                          const leftBorder =
                            inc.severity === 'CRITICAL'
                              ? 'border-l-4 border-l-red-500'
                              : inc.severity === 'HIGH'
                              ? 'border-l-4 border-l-amber-500'
                              : 'border-l-4 border-l-sky-500';

                          return (
                            <button
                              key={inc.id}
                              type="button"
                              onClick={() => {
                                const match = newsItems.find((n) => n.id === inc.id);
                                if (match) setSelectedItem(match);
                              }}
                              className={`w-full text-left rounded-lg border ${leftBorder} p-3 transition-colors space-y-1 ${
                                isSelected
                                  ? 'border-sky-500/70 bg-[#131e31]'
                                  : 'border-slate-800 bg-[#0a111d] hover:bg-[#111b2d]'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2 text-xs font-mono">
                                <div className="flex items-center gap-1.5">
                                  <span className="text-slate-500">0{idx + 1}</span>
                                  <span
                                    className={`px-1.5 py-0.5 rounded border font-bold ${
                                      inc.severity === 'CRITICAL'
                                        ? 'border-red-600/80 bg-red-950/60 text-red-100'
                                        : inc.severity === 'HIGH'
                                        ? 'border-amber-600/80 bg-amber-950/55 text-amber-100'
                                        : 'border-sky-600/70 bg-sky-950/45 text-sky-200'
                                    }`}
                                  >
                                    {inc.severity}
                                  </span>
                                  <span
                                    className={`px-1.5 py-0.5 rounded border ${
                                      inc.verificationState === 'CONFIRMED'
                                        ? 'border-emerald-600/60 bg-emerald-950/45 text-emerald-200'
                                        : 'border-dashed border-amber-500/70 bg-amber-950/35 text-amber-200'
                                    }`}
                                  >
                                    {inc.verificationState === 'UNDER_VERIFICATION'
                                      ? 'UNDER VERIFICATION'
                                      : inc.verificationState}
                                  </span>
                                </div>
                                <span className="text-sky-300 font-bold">{airportCode}</span>
                              </div>
                              <div className="text-xs sm:text-sm font-semibold text-white leading-snug line-clamp-1">
                                {inc.headline}
                              </div>
                              <div className="text-xs text-slate-400 truncate">
                                {inc.delayCancellationSummary}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </aside>

                {/* Active Internal Broadcasts & Department Acknowledgement Status */}
                <section
                  aria-label="Active Internal Broadcasts Status"
                  className="rounded-xl border border-slate-800 bg-[#0d1523] p-4 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2">
                    <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                      <Megaphone className="w-4 h-4 text-sky-400 shrink-0" />
                      <span>Internal Coordination Status</span>
                    </h2>
                    <div className="flex items-center gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() => setConsoleTab('BROADCASTS')}
                        className="text-sky-300 hover:text-sky-200 font-medium"
                      >
                        Manage
                      </button>
                      <span className="text-slate-700" aria-hidden="true">·</span>
                      <button
                        type="button"
                        onClick={() => setConsoleTab('DEPARTMENT_RESPONSE')}
                        className="text-amber-300 hover:text-amber-200 font-medium"
                      >
                        Inbox ({pendingDeptAckCount})
                      </button>
                    </div>
                  </div>

                  {publishedBroadcasts.length === 0 ? (
                    <div className="text-xs text-slate-400 py-1.5 flex items-center justify-between gap-2">
                      <span>No active published internal instructions.</span>
                      {(currentUser.role === 'ADMIN' || currentUser.role === 'OPERATOR') && (
                        <button
                          type="button"
                          onClick={() => setConsoleTab('BROADCASTS')}
                          className="px-2.5 py-1 rounded-md border border-slate-700 bg-[#111b2d] hover:bg-[#17253d] text-sky-200 font-medium whitespace-nowrap"
                        >
                          Issue Instruction
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {publishedBroadcasts.slice(0, 3).map((bc) => {
                        const pct =
                          bc.summary.totalRecipients > 0
                            ? Math.round(
                                (bc.summary.acknowledgedCount / bc.summary.totalRecipients) * 100
                              )
                            : 0;
                        return (
                          <div
                            key={bc.id}
                            className="rounded-lg border border-slate-800 bg-[#0a111d] p-2.5 space-y-1.5 text-xs"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-white truncate">{bc.title}</span>
                              <span className="font-mono tabular-nums text-slate-300 shrink-0">
                                {bc.summary.acknowledgedCount}/{bc.summary.totalRecipients} ack
                              </span>
                            </div>
                            <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                              <div
                                className="h-full bg-emerald-500 transition-all"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <div className="text-[11px] font-mono truncate">
                              {bc.summary.outstandingCount > 0 ? (
                                <span className="text-amber-300">
                                  Outstanding: {bc.summary.outstandingDepartments.join(', ')}
                                </span>
                              ) : (
                                <span className="text-emerald-300">All target departments acknowledged</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              </div>
            </section>

            {/* 3. Primary Active Disruption Incident Cards */}
            <NewsStreamView
              newsItems={newsItems}
              config={config}
              userRole={currentUser.role}
              selectedItem={selectedItem}
              broadcasts={broadcasts}
              onSelectItem={(item) => setSelectedItem(item)}
              onOpenTeamsPreview={(item) => setPreviewItem(item)}
              onDispatchToTeams={handleDispatchToTeams}
              onDispatchToWhatsApp={handleDispatchToWhatsApp}
              onDispatchToEmail={handleDispatchToEmail}
              onResolveItem={handleResolveItem}
              onIssueBroadcast={(item) => {
                setPreselectedBroadcastIncidentId(item.id);
                setConsoleTab('BROADCASTS');
              }}
              onViewBroadcasts={() => setConsoleTab('BROADCASTS')}
              isDispatching={isDispatching}
              isDispatchingWhatsApp={isDispatchingWhatsApp}
              isDispatchingEmail={isDispatchingEmail}
            />

            {/* 4. Secondary Collapsible Technical Diagnostics & External Delivery Channels */}
            <section
              aria-label="External Delivery Channels and Pipeline Diagnostics"
              className="rounded-xl border border-slate-800 bg-[#0d1523]"
            >
              <button
                type="button"
                onClick={() => setShowChannelDiagnostics((prev) => !prev)}
                className="w-full px-4 sm:px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-left hover:bg-[#111b2d] transition-colors rounded-xl"
              >
                <div className="flex flex-wrap items-center gap-2.5 text-xs sm:text-sm">
                  <Sliders className="w-4 h-4 text-slate-400 shrink-0" />
                  <span className="font-semibold text-white">
                    External Delivery Channels &amp; Pipeline Diagnostics
                  </span>
                  <span className="text-slate-500 hidden sm:inline" aria-hidden="true">·</span>
                  <span className="text-xs font-mono text-slate-400">
                    WhatsApp {config.secrets.whatsAppPhone.configured ? 'Configured' : 'Not Configured'} · MS Teams{' '}
                    {config.secrets.msTeamsWebhookUrl.configured ? 'Connected' : 'Not Configured'} ·{' '}
                    {stats.droppedNoiseCount} noise filtered
                  </span>
                </div>
                <span className="text-xs font-medium text-sky-300 flex items-center gap-1 shrink-0">
                  <span>{showChannelDiagnostics ? 'Hide Settings & Pipeline' : 'Configure Channels & Pipeline'}</span>
                  {showChannelDiagnostics ? (
                    <ChevronUp className="w-4 h-4" />
                  ) : (
                    <ChevronDown className="w-4 h-4" />
                  )}
                </span>
              </button>

              {showChannelDiagnostics && (
                <div className="p-4 sm:p-5 pt-2 border-t border-slate-800 space-y-5">
                  <TeamsConnectionBanner
                    config={config}
                    userRole={currentUser.role}
                    latestItem={selectedItem || newsItems[0] || null}
                    onSaveConfig={handleSaveConfig}
                    onTestWelcomeMessage={handleTestWelcomeMessage}
                    onTestWhatsApp={handleTestWhatsApp}
                    onTestEmail={handleTestEmail}
                  />

                  <PipelineVisualizer stats={stats} config={config} />
                </div>
              )}
            </section>
          </>
        )}
      </main>

      <footer className="border-t border-slate-800 py-5 px-4 text-center text-xs text-slate-500">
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
    </div>
  );
}
