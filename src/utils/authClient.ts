import type { AuthSessionUser } from '../types/alert';

export type ParsedLoginOutcome =
  | {
      ok: true;
      token: string;
      user: AuthSessionUser;
    }
  | {
      ok: false;
      error: string;
    };

export async function parseAuthLoginResponse(res: Response): Promise<ParsedLoginOutcome> {
  const contentType = res.headers.get('content-type') || '';
  const isJson = contentType.toLowerCase().includes('application/json');
  if (!isJson) {
    return {
      ok: false,
      error: res.ok
        ? `Authentication endpoint returned an unexpected non-JSON response (HTTP ${res.status}). Verify the backend API server is active.`
        : `Authentication service error (HTTP ${res.status}).`,
    };
  }

  let data: {
    ok?: boolean;
    token?: unknown;
    user?: { username?: unknown; displayName?: unknown; role?: unknown; expiresAt?: unknown };
    error?: unknown;
  };
  try {
    data = (await res.json()) as typeof data;
  } catch {
    return {
      ok: false,
      error: `Authentication service returned malformed JSON (HTTP ${res.status}).`,
    };
  }

  if (!res.ok) {
    const msg =
      typeof data?.error === 'string' && data.error.trim()
        ? data.error
        : `Authentication failed (HTTP ${res.status}).`;
    return { ok: false, error: msg };
  }

  const validUser =
    data?.user &&
    typeof data.user.username === 'string' &&
    data.user.username.length > 0 &&
    (data.user.role === 'ADMIN' ||
      data.user.role === 'OPERATOR' ||
      data.user.role === 'VIEWER') &&
    typeof data.user.expiresAt === 'string' &&
    data.user.expiresAt.length > 0;

  if (data?.ok === false || typeof data?.token !== 'string' || !data.token || !validUser) {
    const msg =
      typeof data?.error === 'string' && data.error.trim()
        ? data.error
        : 'Authentication response did not contain valid session credentials.';
    return { ok: false, error: msg };
  }

  return {
    ok: true,
    token: data.token,
    user: {
      username: data.user!.username as string,
      ...(typeof data.user!.displayName === 'string' && data.user!.displayName.trim()
        ? { displayName: data.user!.displayName.trim() }
        : {}),
      role: data.user!.role as AuthSessionUser['role'],
      expiresAt: data.user!.expiresAt as string,
    },
  };
}
