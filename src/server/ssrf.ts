import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';

export type OutboundPurpose = 'TEAMS_WEBHOOK' | 'WHATSAPP_WEBHOOK' | 'OPENWA';

export interface OutboundValidationResult {
  allowed: boolean;
  url?: URL;
  reason?: string;
}

export type DnsLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

const TEAMS_ALLOWED_HOST_SUFFIXES = [
  'webhook.office.com',
  'webhook.office365.com',
  'outlook.office.com',
  'outlook.office365.com',
  'logic.azure.com',
  'api.powerplatform.com',
  'powerautomate.com',
  'api.teams.microsoft.com',
];

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const val = Number(part);
    if (val < 0 || val > 255) return null;
    num = (num << 8) | val;
  }
  return num >>> 0;
}

function inCidr4(ipInt: number, baseIp: string, prefixLen: number): boolean {
  const baseInt = ipv4ToInt(baseIp);
  if (baseInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export function isBlockedIpv4(ip: string): boolean {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return true;

  const blockedRanges: Array<[string, number]> = [
    ['0.0.0.0', 8],       // Current / unspecified network
    ['10.0.0.0', 8],      // RFC 1918 private
    ['100.64.0.0', 10],   // RFC 6598 CGNAT
    ['127.0.0.0', 8],     // Loopback
    ['169.254.0.0', 16],  // Link-local / Cloud metadata (AWS/GCP/Azure)
    ['172.16.0.0', 12],   // RFC 1918 private
    ['192.0.0.0', 24],    // IETF protocol assignments
    ['192.0.2.0', 24],    // TEST-NET-1
    ['192.88.99.0', 24],  // 6to4 relay
    ['192.168.0.0', 16],  // RFC 1918 private
    ['198.18.0.0', 15],   // Benchmarking
    ['198.51.100.0', 24], // TEST-NET-2
    ['203.0.113.0', 24],  // TEST-NET-3
    ['224.0.0.0', 4],     // Multicast
    ['240.0.0.0', 4],     // Reserved / Broadcast
  ];

  return blockedRanges.some(([base, prefix]) => inCidr4(ipInt, base, prefix));
}

function expandIpv6(ip: string): number[] | null {
  const clean = ip.split('%')[0].toLowerCase();
  if (!clean) return null;

  // Handle dotted-quad IPv4-embedded suffix (e.g. ::ffff:127.0.0.1)
  let work = clean;
  const lastColon = work.lastIndexOf(':');
  if (lastColon !== -1 && work.slice(lastColon + 1).includes('.')) {
    const v4Part = work.slice(lastColon + 1);
    const v4Int = ipv4ToInt(v4Part);
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const sides = work.split('::');
  if (sides.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };

  const left = parseGroups(sides[0]);
  if (left === null) return null;

  if (sides.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseGroups(sides[1]);
  if (right === null) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function isBlockedIpv6(ip: string): boolean {
  const groups = expandIpv6(ip);
  if (!groups) return true;

  const isAllZeroExceptLast = groups.slice(0, 7).every((g) => g === 0);
  // :: (unspecified) or ::1 (loopback)
  if (isAllZeroExceptLast && (groups[7] === 0 || groups[7] === 1)) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6) or ::0:0/96 (IPv4-compatible)
  const isV4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    (groups[5] === 0xffff || groups[5] === 0);
  if (isV4Mapped) {
    const embeddedV4 = [
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff,
    ].join('.');
    return isBlockedIpv4(embeddedV4);
  }

  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
    return true;
  }

  // 64:ff9b:1::/48 (NAT64 local-use)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) {
    return true;
  }

  // 100::/64 (Discard-only)
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) {
    return true;
  }

  // 2001:db8::/32 (Documentation)
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) {
    return true;
  }

  // 2002::/16 (6to4 - could embed private IPv4 in groups[1..2])
  if (groups[0] === 0x2002) {
    const embeddedV4 = [
      (groups[1] >> 8) & 0xff,
      groups[1] & 0xff,
      (groups[2] >> 8) & 0xff,
      groups[2] & 0xff,
    ].join('.');
    if (isBlockedIpv4(embeddedV4)) return true;
  }

  // fc00::/7 (Unique local address)
  if ((groups[0] & 0xfe00) === 0xfc00) {
    return true;
  }

  // fe80::/10 (Link-local)
  if ((groups[0] & 0xffc0) === 0xfe80) {
    return true;
  }

  // ff00::/8 (Multicast)
  if ((groups[0] & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

export function isBlockedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) return isBlockedIpv4(clean);
  if (version === 6) return isBlockedIpv6(clean);
  return true;
}

function isAllowedTeamsHost(hostname: string): boolean {
  return TEAMS_ALLOWED_HOST_SUFFIXES.some(
    (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`)
  );
}

function isNumericOrObfuscatedIpHost(hostname: string): boolean {
  // Catch decimal integer IPs (e.g., 2130706433), hex IPs (0x7f000001), octal dot segments (0177.0.0.1)
  if (/^\d+$/.test(hostname)) return true;
  if (/^0x[0-9a-f]+$/i.test(hostname)) return true;
  if (/^[0-9a-fx.]+$/i.test(hostname) && hostname.split('.').every((seg) => /^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(seg))) {
    return true;
  }
  return false;
}

export async function validateOutboundUrl(
  rawUrl: string,
  purpose: OutboundPurpose,
  lookupFn: DnsLookupFn = defaultDnsLookup
): Promise<OutboundValidationResult & { resolvedAddresses?: Array<{ address: string; family: number }> }> {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed || trimmed.length > 2048) {
    return { allowed: false, reason: 'Outbound URL is empty or exceeds maximum length.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false, reason: 'Malformed outbound URL.' };
  }

  if (parsed.protocol !== 'https:') {
    return { allowed: false, reason: 'Only HTTPS outbound URLs are permitted.' };
  }

  if (parsed.username || parsed.password) {
    return { allowed: false, reason: 'Embedded URL credentials are not permitted.' };
  }

  if (parsed.port && parsed.port !== '443') {
    return { allowed: false, reason: 'Non-standard outbound ports are blocked; HTTPS port 443 is required.' };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  if (!hostname) {
    return { allowed: false, reason: 'Missing outbound hostname.' };
  }

  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localdomain') ||
    hostname.endsWith('.arpa')
  ) {
    return { allowed: false, reason: `Blocked internal or reserved hostname: ${hostname}` };
  }

  if (net.isIP(hostname) !== 0 || isNumericOrObfuscatedIpHost(hostname)) {
    return { allowed: false, reason: 'Direct IP or obfuscated IP hostnames are not permitted.' };
  }

  if (purpose === 'TEAMS_WEBHOOK' && !isAllowedTeamsHost(hostname)) {
    return {
      allowed: false,
      reason: 'MS Teams webhook host must belong to an approved Microsoft Teams / Power Automate domain.',
    };
  }

  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = await lookupFn(hostname);
  } catch {
    return { allowed: false, reason: `DNS resolution failed for outbound host: ${hostname}` };
  }

  if (!resolved || resolved.length === 0) {
    return { allowed: false, reason: `No DNS records resolved for host: ${hostname}` };
  }

  for (const record of resolved) {
    if (isBlockedIp(record.address)) {
      return {
        allowed: false,
        reason: 'Outbound destination resolved to a restricted internal, loopback, or metadata IP address.',
      };
    }
  }

  return {
    allowed: true,
    url: parsed,
    resolvedAddresses: resolved,
  };
}

export interface SafeRequestOptions {
  method: 'GET' | 'POST';
  purpose: OutboundPurpose;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  lookupFn?: DnsLookupFn;
  ca?: string | Buffer | Array<string | Buffer>;
  signal?: AbortSignal;
}

export interface SafeResponse {
  ok: boolean;
  status: number;
  bodyText: string;
}

export async function safeOutboundHttpsRequest(
  rawUrl: string,
  options: SafeRequestOptions
): Promise<SafeResponse> {
  const timeoutMs = Math.max(1, options.timeoutMs ?? 6000);
  const maxBytes = options.maxResponseBytes ?? 64 * 1024;
  const startedAt = Date.now();
  const deadlineErrorMessage = `Outbound HTTPS request timed out after exceeding ${timeoutMs}ms absolute deadline.`;

  return new Promise<SafeResponse>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let deadlineTimer: NodeJS.Timeout | null = null;
    let activeReq: ReturnType<typeof https.request> | null = null;
    let activeRes: import('node:http').IncomingMessage | null = null;

    const cleanup = () => {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    };

    const destroyTransport = (reasonErr: Error) => {
      if (activeRes && !activeRes.destroyed) {
        activeRes.destroy(reasonErr);
      }
      if (activeReq && !activeReq.destroyed) {
        activeReq.destroy(reasonErr);
      }
    };

    const settleResolve = (value: SafeResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const settleReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const onExternalAbort = () => {
      const reason = options.signal?.reason;
      const err =
        reason instanceof Error ? reason : new Error('Outbound HTTPS request aborted by caller signal.');
      destroyTransport(err);
      settleReject(err);
    };

    if (options.signal?.aborted) {
      onExternalAbort();
      return;
    }

    if (options.signal) {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    // Absolute wall-clock deadline starting immediately (covers DNS, TLS, headers, and full body)
    deadlineTimer = setTimeout(() => {
      timedOut = true;
      const err = new Error(deadlineErrorMessage);
      destroyTransport(err);
      settleReject(err);
    }, timeoutMs);

    void (async () => {
      const validation = await validateOutboundUrl(rawUrl, options.purpose, options.lookupFn);
      if (settled || timedOut) return;

      if (!validation.allowed || !validation.url || !validation.resolvedAddresses?.length) {
        settleReject(new Error(validation.reason || 'Outbound URL rejected by security policy.'));
        return;
      }

      const remainingMs = timeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        timedOut = true;
        settleReject(new Error(deadlineErrorMessage));
        return;
      }

      const targetUrl = validation.url;
      const validatedAddresses = validation.resolvedAddresses.map((entry) => ({
        address: entry.address,
        family: entry.family,
      }));
      const pinned = validatedAddresses[0];

      const pinnedLookup: https.RequestOptions['lookup'] = (_host, opts, cb) => {
        const callback =
          typeof opts === 'function'
            ? (opts as unknown as (
                err: NodeJS.ErrnoException | null,
                address: string | dns.LookupAddress[],
                family?: number
              ) => void)
            : (cb as unknown as (
                err: NodeJS.ErrnoException | null,
                address: string | dns.LookupAddress[],
                family?: number
              ) => void);

        const allRequested = typeof opts === 'object' && opts !== null && opts.all === true;
        if (allRequested) {
          callback(null, validatedAddresses);
          return;
        }
        callback(null, pinned.address, pinned.family);
      };

      const req = https.request(
        {
          protocol: 'https:',
          hostname: targetUrl.hostname,
          port: 443,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: options.method,
          headers: options.headers,
          timeout: remainingMs,
          servername: targetUrl.hostname,
          ...(options.ca ? { ca: options.ca } : {}),
          // Pin socket connection strictly to the validated DNS address(es) to prevent DNS rebinding
          lookup: pinnedLookup,
        },
        (res) => {
          activeRes = res;
          if (settled || timedOut) {
            res.destroy();
            req.destroy();
            return;
          }

          const status = res.statusCode ?? 0;
          // Never follow redirects automatically (prevent open-redirect SSRF bypass)
          if (status >= 300 && status < 400) {
            res.resume();
            req.destroy();
            settleReject(new Error(`Outbound redirects are blocked by security policy (HTTP ${status}).`));
            return;
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('data', (chunk: Buffer) => {
            if (settled || timedOut) {
              res.destroy();
              req.destroy();
              return;
            }
            totalBytes += chunk.length;
            if (totalBytes > maxBytes) {
              res.destroy();
              req.destroy();
              settleReject(new Error('Outbound response exceeded maximum permitted size limit.'));
              return;
            }
            chunks.push(chunk);
          });

          res.on('end', () => {
            if (settled || timedOut) return;
            const bodyText = Buffer.concat(chunks).toString('utf-8');
            settleResolve({
              ok: status >= 200 && status < 300,
              status,
              bodyText,
            });
          });

          res.on('error', (err) => {
            settleReject(err);
          });
        }
      );

      activeReq = req;

      req.on('timeout', () => {
        req.destroy(new Error(deadlineErrorMessage));
      });

      req.on('error', (err) => {
        settleReject(err);
      });

      if (settled || timedOut) {
        destroyTransport(new Error(deadlineErrorMessage));
        return;
      }

      if (options.body) {
        req.write(options.body);
      }
      req.end();
    })().catch((err) => {
      settleReject(err);
    });
  });
}
