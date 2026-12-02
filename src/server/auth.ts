import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { UserRole } from '../types/alert.ts';

export interface AuthenticatedUser {
  jti: string;
  username: string;
  displayName: string;
  role: UserRole;
  expiresAt: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

interface StoredCredential {
  username: string;
  displayName: string;
  role: UserRole;
  salt: string;
  hashHex: string;
}

interface SessionRecord {
  jti: string;
  username: string;
  displayName: string;
  role: UserRole;
  expiresAtMs: number;
  revoked: boolean;
}

const ROLE_WEIGHT: Record<UserRole, number> = {
  VIEWER: 1,
  OPERATOR: 2,
  ADMIN: 3,
};

function hashPasscode(passcode: string, saltHex?: string): { salt: string; hashHex: string } {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(passcode, salt, 64);
  return { salt, hashHex: derived.toString('hex') };
}

function verifyPasscodeHash(passcode: string, salt: string, expectedHex: string): boolean {
  try {
    const derived = crypto.scryptSync(passcode, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function isValidHttpUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function hasMinimumEntropy(secret: string): boolean {
  return new Set(secret).size >= 4;
}

export type TrustProxyConfig = boolean | number | string | string[];

export function parseTrustProxySetting(
  rawInput?: boolean | number | string | string[]
): TrustProxyConfig {
  if (rawInput === undefined || rawInput === null || rawInput === false || rawInput === 0) {
    return false;
  }
  if (typeof rawInput === 'number') {
    if (!Number.isInteger(rawInput) || rawInput < 1 || rawInput > 5) {
      throw new Error('Invalid SKYALERT_TRUST_PROXY hop count: must be an integer between 1 and 5.');
    }
    return rawInput;
  }
  if (Array.isArray(rawInput)) {
    const cleaned = rawInput.map((s) => s.trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : false;
  }
  if (rawInput === true) {
    throw new Error('Unsafe wildcard SKYALERT_TRUST_PROXY=true is forbidden; use explicit hop count (1-5), loopback/uniquelocal, or trusted proxy IPs.');
  }

  const trimmed = rawInput.trim();
  if (!trimmed || trimmed === 'false' || trimmed === '0' || trimmed === 'off') {
    return false;
  }
  if (trimmed === 'true' || trimmed === '*') {
    throw new Error('Unsafe wildcard SKYALERT_TRUST_PROXY=true is forbidden; use explicit hop count (1-5), loopback/uniquelocal, or trusted proxy IPs.');
  }
  if (/^\d+$/.test(trimmed)) {
    const hops = Number(trimmed);
    if (hops < 1 || hops > 5) {
      throw new Error('Invalid SKYALERT_TRUST_PROXY hop count: must be between 1 and 5.');
    }
    return hops;
  }
  const namedPresets = new Set(['loopback', 'linklocal', 'uniquelocal']);
  const tokens = trimmed.split(',').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 1 && namedPresets.has(tokens[0].toLowerCase())) {
    return tokens[0].toLowerCase();
  }
  for (const tok of tokens) {
    if (namedPresets.has(tok.toLowerCase())) continue;
    // Allow IPv4/IPv6 addresses or CIDR notation
    const base = tok.split('/')[0];
    if (!/^[0-9a-fA-F:.]+$/.test(base)) {
      throw new Error(`Invalid SKYALERT_TRUST_PROXY entry: "${tok}".`);
    }
  }
  return tokens.length === 1 ? tokens[0] : tokens;
}

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1';
}

export function parseTrustedOrigins(rawInput?: string | string[]): Set<string> {
  const effective = rawInput !== undefined ? rawInput : process.env.SKYALERT_TRUSTED_ORIGINS;
  const entries = Array.isArray(effective)
    ? effective.map((s) => s.trim()).filter(Boolean)
    : (effective ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  const origins = new Set<string>();
  for (const entry of entries) {
    if (entry.includes('*')) {
      throw new Error(
        `Invalid SKYALERT_TRUSTED_ORIGINS entry "${entry}": wildcards (*) are forbidden; specify exact origins.`
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error(
        `Invalid SKYALERT_TRUSTED_ORIGINS entry "${entry}": must be a valid HTTP(S) origin (e.g. https://preview.example.com).`
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(
        `Invalid SKYALERT_TRUSTED_ORIGINS entry "${entry}": only http:// (loopback) and https:// origins are permitted.`
      );
    }
    if (parsed.username || parsed.password) {
      throw new Error(
        `Invalid SKYALERT_TRUSTED_ORIGINS entry "${entry}": embedded credentials are forbidden.`
      );
    }
    if (
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      entry.endsWith('/') ||
      entry.includes('?') ||
      entry.includes('#')
    ) {
      throw new Error(
        `Invalid SKYALERT_TRUSTED_ORIGINS entry "${entry}": origin must not include paths, trailing slashes, query strings, or fragments.`
      );
    }
    if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
      throw new Error(
        `Invalid SKYALERT_TRUSTED_ORIGINS entry "${entry}": remote http:// origins are forbidden; use https:// or loopback http://.`
      );
    }
    origins.add(parsed.origin.toLowerCase());
  }

  return origins;
}

export class SkyAlertAuthManager {
  private readonly signingSecret: Buffer;
  private readonly credentials = new Map<string, StoredCredential>();
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly sessionTtlMs: number;
  private readonly isProduction: boolean;
  private readonly trustedOrigins: Set<string>;

  constructor(options?: {
    nodeEnv?: string;
    appUrl?: string;
    trustedOrigins?: string | string[];
    sessionSecret?: string;
    adminPasscode?: string;
    operatorPasscode?: string;
    viewerPasscode?: string;
    sessionTtlMs?: number;
  }) {
    const envName = (options?.nodeEnv ?? process.env.NODE_ENV ?? 'development').trim().toLowerCase();
    this.isProduction = envName === 'production';
    this.trustedOrigins = parseTrustedOrigins(options?.trustedOrigins);

    const envSecret = (options?.sessionSecret ?? process.env.SKYALERT_SESSION_SECRET ?? '').trim();
    const adminPass = (options?.adminPasscode ?? process.env.SKYALERT_ADMIN_PASSCODE ?? '').trim();
    const operatorPass = (options?.operatorPasscode ?? process.env.SKYALERT_OPERATOR_PASSCODE ?? '').trim();
    const viewerPass = (options?.viewerPasscode ?? process.env.SKYALERT_VIEWER_PASSCODE ?? '').trim();
    const appUrl = (options?.appUrl ?? process.env.APP_URL ?? '').trim();

    if (this.isProduction) {
      if (!adminPass) {
        console.warn(
          '[SkyAlert Auth] SKYALERT_ADMIN_PASSCODE is not configured; Admin login is disabled (fail-closed) until configured.'
        );
      } else if (adminPass.length < 12 || !hasMinimumEntropy(adminPass)) {
        console.warn(
          '[SkyAlert Auth] SKYALERT_ADMIN_PASSCODE does not meet production strength requirements (>= 12 chars with varied characters); ignoring insecure value (fail-closed).'
        );
      }

      if (!envSecret || envSecret.length < 32 || !hasMinimumEntropy(envSecret)) {
        console.warn(
          '[SkyAlert Auth] SKYALERT_SESSION_SECRET is missing or below 32 characters; using an ephemeral in-memory signing key.'
        );
      }

      if (operatorPass && (operatorPass.length < 12 || !hasMinimumEntropy(operatorPass))) {
        console.warn(
          '[SkyAlert Auth] SKYALERT_OPERATOR_PASSCODE does not meet production strength requirements (>= 12 chars with varied characters); operator login disabled.'
        );
      }

      if (viewerPass && (viewerPass.length < 12 || !hasMinimumEntropy(viewerPass))) {
        console.warn(
          '[SkyAlert Auth] SKYALERT_VIEWER_PASSCODE does not meet production strength requirements (>= 12 chars with varied characters); viewer login disabled.'
        );
      }

      if (!appUrl || appUrl === 'MY_APP_URL' || !isValidHttpUrl(appUrl)) {
        console.warn(
          '[SkyAlert Auth] APP_URL is missing or invalid in production mode; cross-origin protection remains fail-closed.'
        );
      }
    }

    const useEnvSigningSecret = this.isProduction
      ? envSecret.length >= 32 && hasMinimumEntropy(envSecret)
      : envSecret.length >= 16;

    this.signingSecret = useEnvSigningSecret
      ? Buffer.from(envSecret, 'utf-8')
      : crypto.randomBytes(32);

    this.sessionTtlMs = options?.sessionTtlMs ?? 8 * 60 * 60 * 1000;

    const adminValid =
      Boolean(adminPass) &&
      (!this.isProduction || (adminPass.length >= 12 && hasMinimumEntropy(adminPass)));
    const operatorValid =
      Boolean(operatorPass) &&
      (!this.isProduction || (operatorPass.length >= 12 && hasMinimumEntropy(operatorPass)));
    const viewerValid =
      Boolean(viewerPass) &&
      (!this.isProduction || (viewerPass.length >= 12 && hasMinimumEntropy(viewerPass)));

    if (adminValid) {
      this.setCredential('admin', 'ADMIN', adminPass, 'System Administrator');
    }
    if (operatorValid) {
      this.setCredential('operator', 'OPERATOR', operatorPass, 'Operations Supervisor');
    }
    if (viewerValid) {
      this.setCredential('viewer', 'VIEWER', viewerPass, 'Operations Viewer');
    }
  }

  private setCredential(username: string, role: UserRole, passcode: string, displayName?: string) {
    const { salt, hashHex } = hashPasscode(passcode);
    this.credentials.set(username.toLowerCase(), {
      username,
      displayName: displayName || username,
      role,
      salt,
      hashHex,
    });
  }

  isProductionMode(): boolean {
    return this.isProduction;
  }

  getTrustedOrigins(): string[] {
    return Array.from(this.trustedOrigins);
  }

  hasAdminAccount(): boolean {
    for (const cred of this.credentials.values()) {
      if (cred.role === 'ADMIN') return true;
    }
    return false;
  }

  hasAnyAccount(): boolean {
    return this.credentials.size > 0;
  }

  provisionRoleAccount(username: string, role: 'OPERATOR' | 'VIEWER', passcode: string, displayName?: string) {
    const cleanUser = username.trim().toLowerCase();
    if (cleanUser === 'admin') {
      throw new Error('Cannot overwrite reserved admin username.');
    }
    this.setCredential(cleanUser, role, passcode, displayName || cleanUser);
  }

  isPasscodeInUse(passcode: string): boolean {
    for (const cred of this.credentials.values()) {
      if (verifyPasscodeHash(passcode, cred.salt, cred.hashHex)) {
        return true;
      }
    }
    return false;
  }

  authenticate(passcode: string, username?: string): (AuthenticatedUser & { token: string }) | null {
    const cleanUser = username?.trim().toLowerCase();

    let matched: StoredCredential | null = null;
    if (cleanUser) {
      const cred = this.credentials.get(cleanUser);
      if (cred && verifyPasscodeHash(passcode, cred.salt, cred.hashHex)) {
        matched = cred;
      }
    } else {
      for (const cred of this.credentials.values()) {
        if (verifyPasscodeHash(passcode, cred.salt, cred.hashHex)) {
          matched = cred;
          break;
        }
      }
    }

    if (!matched) return null;

    return this.issueSession(matched.username, matched.role, undefined, matched.displayName);
  }

  issueSession(
    username: string,
    role: UserRole,
    customTtlMs?: number,
    displayName?: string
  ): AuthenticatedUser & { token: string } {
    const jti = crypto.randomUUID();
    const now = Date.now();
    const expiresAtMs = now + (customTtlMs ?? this.sessionTtlMs);
    const expiresAt = new Date(expiresAtMs).toISOString();
    const effectiveDisplayName = displayName?.trim() || username;

    this.sessions.set(jti, {
      jti,
      username,
      displayName: effectiveDisplayName,
      role,
      expiresAtMs,
      revoked: false,
    });

    const payloadObj = {
      jti,
      sub: username,
      name: effectiveDisplayName,
      role,
      iat: Math.floor(now / 1000),
      exp: Math.floor(expiresAtMs / 1000),
    };
    const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf-8').toString('base64url');
    const sigB64 = crypto
      .createHmac('sha256', this.signingSecret)
      .update(payloadB64)
      .digest('base64url');

    return {
      jti,
      username,
      displayName: effectiveDisplayName,
      role,
      expiresAt,
      token: `${payloadB64}.${sigB64}`,
    };
  }

  verifyToken(token: string): AuthenticatedUser | null {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;

    const [payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return null;

    const expectedSig = crypto
      .createHmac('sha256', this.signingSecret)
      .update(payloadB64)
      .digest();

    let actualSig: Buffer;
    try {
      actualSig = Buffer.from(sigB64, 'base64url');
    } catch {
      return null;
    }

    if (expectedSig.length !== actualSig.length || !crypto.timingSafeEqual(expectedSig, actualSig)) {
      return null;
    }

    let decoded: { jti?: string; sub?: string; role?: UserRole; exp?: number };
    try {
      decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
    } catch {
      return null;
    }

    if (!decoded.jti || !decoded.sub || !decoded.role || !decoded.exp) return null;

    const session = this.sessions.get(decoded.jti);
    if (!session || session.revoked) return null;

    const nowMs = Date.now();
    if (nowMs >= session.expiresAtMs || nowMs >= decoded.exp * 1000) {
      this.sessions.delete(decoded.jti);
      return null;
    }

    return {
      jti: session.jti,
      username: session.username,
      displayName: session.displayName,
      role: session.role,
      expiresAt: new Date(session.expiresAtMs).toISOString(),
    };
  }

  isSessionActive(jti: string): boolean {
    const session = this.sessions.get(jti);
    if (!session || session.revoked) return false;
    if (Date.now() >= session.expiresAtMs) {
      this.sessions.delete(jti);
      return false;
    }
    return true;
  }

  revokeSession(jti: string) {
    const rec = this.sessions.get(jti);
    if (rec) {
      rec.revoked = true;
      this.sessions.delete(jti);
    }
  }

  revokeSessionsForUser(username: string): string[] {
    const target = username.trim().toLowerCase();
    const revokedJtis: string[] = [];
    for (const [jti, rec] of this.sessions.entries()) {
      if (rec.username.trim().toLowerCase() === target) {
        rec.revoked = true;
        this.sessions.delete(jti);
        revokedJtis.push(jti);
      }
    }
    return revokedJtis;
  }

  // Test helper to force-expire a session cleanly without waiting 8 hours
  forceExpireSessionForTest(jti: string) {
    const rec = this.sessions.get(jti);
    if (rec) {
      rec.expiresAtMs = Date.now() - 1000;
    }
  }

  requireAuth = (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    const user = this.verifyToken(token);
    if (!user) {
      res.status(401).json({ error: 'Invalid, expired, or revoked session token.' });
      return;
    }

    req.user = user;
    next();
  };

  requireRole = (minRole: UserRole) => {
    return (req: Request, res: Response, next: NextFunction) => {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      if (ROLE_WEIGHT[req.user.role] < ROLE_WEIGHT[minRole]) {
        res.status(403).json({ error: `Forbidden: requires ${minRole} privilege or higher.` });
        return;
      }
      next();
    };
  };
}

export interface OriginCsrfOptions {
  isProduction: boolean;
  trustProxyEnabled: boolean;
  appUrl?: string;
  trustedOrigins?: string | string[];
}

function extractHostnameFromHostHeader(hostHeader: string): string | null {
  const trimmed = hostHeader.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username || parsed.password) return null;
    return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
}

function deriveCloudRunSiblingOrigins(parsedAppUrl: URL | null): {
  exactSiblings: Set<string>;
  projectRegionSuffix: string | null;
} {
  const exactSiblings = new Set<string>();
  let projectRegionSuffix: string | null = null;
  if (!parsedAppUrl || parsedAppUrl.protocol !== 'https:') {
    return { exactSiblings, projectRegionSuffix };
  }

  const host = parsedAppUrl.hostname.toLowerCase();
  const aisMatch = host.match(/^ais-(dev|pre)-([a-z0-9-]+)\.([a-z0-9-]+)\.run\.app$/);
  if (aisMatch) {
    const [, , idAndProject, region] = aisMatch;
    const portSuffix = parsedAppUrl.port ? `:${parsedAppUrl.port}` : '';
    exactSiblings.add(`https://ais-dev-${idAndProject}.${region}.run.app${portSuffix}`);
    exactSiblings.add(`https://ais-pre-${idAndProject}.${region}.run.app${portSuffix}`);
  }

  const gcpSuffixMatch = host.match(/-(\d+\.[a-z0-9-]+\.run\.app)$/);
  if (gcpSuffixMatch) {
    projectRegionSuffix = `-${gcpSuffixMatch[1]}`;
  }

  return { exactSiblings, projectRegionSuffix };
}

export function createOriginAndCsrfValidator(options: OriginCsrfOptions) {
  const configuredAppUrl = (options.appUrl ?? process.env.APP_URL ?? '').trim();
  const parsedAppUrl =
    configuredAppUrl && configuredAppUrl !== 'MY_APP_URL' ? isValidHttpUrl(configuredAppUrl) : null;
  const explicitTrustedOrigins = parseTrustedOrigins(options.trustedOrigins);
  const { exactSiblings, projectRegionSuffix } = deriveCloudRunSiblingOrigins(parsedAppUrl);
  const runningInCloudRun = Boolean(
    process.env.K_SERVICE || process.env.CLOUD_RUN_TIMEOUT_SECONDS
  );

  return function validateOriginAndCsrf(req: Request, res: Response, next: NextFunction) {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      next();
      return;
    }

    // 1. CSRF custom header enforcement (cannot be forged cleanly by naive cross-origin HTML forms)
    const csrfHeader = req.headers['x-requested-with'];
    if (csrfHeader !== 'SkyAlert-UI') {
      res.status(403).json({ error: 'CSRF validation failed: missing X-Requested-With header.' });
      return;
    }

    // 2. Strict Origin validation (rejects missing, null, malformed, or cross-origin Origin headers)
    const originHeader = req.headers.origin;
    if (!originHeader || typeof originHeader !== 'string' || originHeader.trim().toLowerCase() === 'null') {
      res.status(403).json({ error: 'Origin validation failed: valid Origin header is required.' });
      return;
    }

    const originUrl = isValidHttpUrl(originHeader.trim());
    if (!originUrl) {
      res.status(403).json({ error: 'Origin validation failed: malformed Origin header.' });
      return;
    }

    const requestOrigin = originUrl.origin.toLowerCase();
    const allowedOrigins = new Set<string>();

    if (parsedAppUrl) {
      allowedOrigins.add(parsedAppUrl.origin.toLowerCase());
    }

    const fwdHost = options.trustProxyEnabled
      ? req.headers['x-forwarded-host']?.toString().split(',')[0].trim()
      : undefined;
    const host = (fwdHost || req.headers.host || '').toString().split(',')[0].trim();
    const hostName = host ? extractHostnameFromHostHeader(host) : null;

    // Allow paired AI Studio dev/shared origins for the exact same applet deployment
    for (const sibling of exactSiblings) {
      allowedOrigins.add(sibling);
    }

    if (options.isProduction) {
      // Allow same-origin HTTPS Cloud Run host belonging to the same GCP project+region suffix
      // or deployed directly on Cloud Run when APP_URL is unset/placeholder
      if (originUrl.protocol === 'https:' && hostName && originUrl.hostname.toLowerCase() === hostName) {
        if (projectRegionSuffix && hostName.endsWith(projectRegionSuffix)) {
          allowedOrigins.add(requestOrigin);
        } else if (!parsedAppUrl && runningInCloudRun && hostName.endsWith('.run.app')) {
          allowedOrigins.add(requestOrigin);
        }
      }
    } else {
      for (const trustedOrigin of explicitTrustedOrigins) {
        allowedOrigins.add(trustedOrigin);
      }

      if (host && hostName && isLoopbackHost(hostName)) {
        const loopbackHttp = isValidHttpUrl(`http://${host}`);
        const loopbackHttps = isValidHttpUrl(`https://${host}`);
        if (loopbackHttps) {
          allowedOrigins.add(loopbackHttps.origin.toLowerCase());
        }
        if (loopbackHttp) {
          const isDowngradeOfAppUrlHost =
            parsedAppUrl?.protocol === 'https:' &&
            parsedAppUrl.origin.toLowerCase() === `https://${loopbackHttp.host.toLowerCase()}`;
          if (!isDowngradeOfAppUrlHost) {
            allowedOrigins.add(loopbackHttp.origin.toLowerCase());
          }
        }
      }
    }

    if (!allowedOrigins.has(requestOrigin)) {
      res.status(403).json({ error: 'Cross-origin or untrusted-origin request rejected.' });
      return;
    }

    next();
  };
}
