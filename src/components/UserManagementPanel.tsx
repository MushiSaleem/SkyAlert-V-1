import React, { useState } from 'react';
import type { OpsUserAccount, UserRole } from '../types/alert';
import {
  Users,
  UserPlus,
  KeyRound,
  ShieldCheck,
  Power,
  RefreshCw,
  AlertTriangle,
  CheckCircle2,
  Edit3,
} from 'lucide-react';

interface UserManagementPanelProps {
  users: OpsUserAccount[];
  currentUsername: string;
  loading: boolean;
  error: string | null;
  onRefresh: () => Promise<void>;
  onCreateUser: (payload: {
    userKey: string;
    displayName: string;
    role: UserRole;
    pin: string;
  }) => Promise<void>;
  onUpdateUser: (
    id: number,
    payload: { displayName?: string; role?: UserRole; isActive?: boolean }
  ) => Promise<void>;
  onResetPin: (id: number, pin: string) => Promise<void>;
}

function suggestUserKey(displayName: string): string {
  return displayName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 48);
}

function formatUtcDate(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Never';
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function roleBadgeClass(role: UserRole): string {
  switch (role) {
    case 'ADMIN':
      return 'border-amber-600/70 bg-amber-950/50 text-amber-200';
    case 'OPERATOR':
      return 'border-sky-600/70 bg-sky-950/50 text-sky-200';
    case 'VIEWER':
    default:
      return 'border-slate-700 bg-slate-900 text-slate-300';
  }
}

export const UserManagementPanel: React.FC<UserManagementPanelProps> = ({
  users,
  currentUsername,
  loading,
  error,
  onRefresh,
  onCreateUser,
  onUpdateUser,
  onResetPin,
}) => {
  const [displayName, setDisplayName] = useState('');
  const [userKey, setUserKey] = useState('');
  const [userKeyTouched, setUserKeyTouched] = useState(false);
  const [role, setRole] = useState<UserRole>('OPERATOR');
  const [pin, setPin] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const [resetTargetId, setResetTargetId] = useState<number | null>(null);
  const [resetPinValue, setResetPinValue] = useState('');

  const [editingUserId, setEditingUserId] = useState<number | null>(null);
  const [editDisplayName, setEditDisplayName] = useState('');
  const [editRole, setEditRole] = useState<UserRole>('OPERATOR');

  const handleDisplayNameChange = (val: string) => {
    setDisplayName(val);
    if (!userKeyTouched) {
      setUserKey(suggestUserKey(val));
    }
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionError(null);
    setActionSuccess(null);

    if (!displayName.trim() || !userKey.trim() || !pin) {
      setActionError('Display name, user identity key, and individual PIN are required.');
      return;
    }

    setSubmitting(true);
    try {
      await onCreateUser({
        userKey: userKey.trim().toLowerCase(),
        displayName: displayName.trim(),
        role,
        pin,
      });
      setActionSuccess(`Created account for ${displayName.trim()} (${role}).`);
      setDisplayName('');
      setUserKey('');
      setUserKeyTouched(false);
      setRole('OPERATOR');
      setPin('');
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'Unable to create user account.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleActive = async (user: OpsUserAccount) => {
    setActionError(null);
    setActionSuccess(null);
    setSubmitting(true);
    try {
      await onUpdateUser(user.id, { isActive: !user.isActive });
      setActionSuccess(
        `${user.displayName} is now ${!user.isActive ? 'ACTIVE' : 'INACTIVE'}.`
      );
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'Unable to update user status.');
    } finally {
      setSubmitting(false);
    }
  };

  const startEditUser = (user: OpsUserAccount) => {
    setEditingUserId(user.id);
    setEditDisplayName(user.displayName);
    setEditRole(user.role);
    setResetTargetId(null);
    setActionError(null);
  };

  const handleSaveEdit = async (id: number) => {
    setActionError(null);
    setActionSuccess(null);
    setSubmitting(true);
    try {
      await onUpdateUser(id, {
        displayName: editDisplayName.trim(),
        role: editRole,
      });
      setEditingUserId(null);
      setActionSuccess('Updated operations account details.');
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'Unable to save user changes.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetPinSubmit = async (id: number, targetName: string) => {
    setActionError(null);
    setActionSuccess(null);
    if (!resetPinValue) {
      setActionError('Enter a new individual PIN.');
      return;
    }
    setSubmitting(true);
    try {
      await onResetPin(id, resetPinValue);
      setResetTargetId(null);
      setResetPinValue('');
      setActionSuccess(`PIN reset for ${targetName}. Existing sessions were revoked.`);
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'Unable to reset user PIN.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-[#0d1523] p-4 sm:p-5">
        <div>
          <h2 className="text-base font-bold text-white flex items-center gap-2">
            <Users className="w-4 h-4 text-sky-400" />
            <span>Operations User &amp; PIN Access Directory</span>
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Provision individual hashed PINs for supervisors, managers, and viewers. Every alert and broadcast action records the signed-in operator&apos;s identity.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void onRefresh()}
          disabled={loading}
          className="px-3 py-1.5 rounded-lg border border-slate-700 bg-[#0a111d] hover:bg-slate-800 text-xs text-slate-200 flex items-center gap-1.5 transition-colors disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh Directory</span>
        </button>
      </div>

      {(error || actionError) && (
        <div className="rounded-xl border border-red-700/70 bg-red-950/35 px-4 py-3 text-xs text-red-200 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
          <span>{actionError || error}</span>
        </div>
      )}

      {actionSuccess && (
        <div className="rounded-xl border border-emerald-700/70 bg-emerald-950/35 px-4 py-3 text-xs text-emerald-200 flex items-start gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
          <span>{actionSuccess}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Create New User & Individual PIN */}
        <form
          onSubmit={handleCreateSubmit}
          className="lg:col-span-4 rounded-xl border border-slate-800 bg-[#0d1523] p-4 sm:p-5 space-y-4"
        >
          <div className="flex items-center gap-2 border-b border-slate-800 pb-3">
            <UserPlus className="w-4 h-4 text-sky-400" />
            <h3 className="text-sm font-semibold text-white">Add Supervisor / Manager PIN</h3>
          </div>

          <div className="space-y-3 text-xs">
            <div>
              <label className="block text-slate-400 mb-1">Display Name</label>
              <input
                type="text"
                value={displayName}
                onChange={(e) => handleDisplayNameChange(e.target.value)}
                placeholder="e.g. Sarah Chen"
                className="w-full px-3 py-2 rounded-lg bg-[#09101b] border border-slate-700 text-white placeholder-slate-500 focus:outline-none focus:border-sky-400"
                required
              />
            </div>

            <div>
              <label className="block text-slate-400 mb-1">User Identity Key (Audit ID)</label>
              <input
                type="text"
                value={userKey}
                onChange={(e) => {
                  setUserKeyTouched(true);
                  setUserKey(e.target.value);
                }}
                placeholder="e.g. sarah.chen"
                className="w-full px-3 py-2 rounded-lg bg-[#09101b] border border-slate-700 font-mono text-white placeholder-slate-500 focus:outline-none focus:border-sky-400"
                required
              />
            </div>

            <div>
              <label className="block text-slate-400 mb-1">Permission Role</label>
              <select
                value={role}
                onChange={(e) => setRole(e.target.value as UserRole)}
                className="w-full px-3 py-2 rounded-lg bg-[#09101b] border border-slate-700 text-white focus:outline-none focus:border-sky-400"
              >
                <option value="OPERATOR">OPERATOR (Operations Supervisor)</option>
                <option value="ADMIN">ADMIN (Operations Administrator)</option>
                <option value="VIEWER">VIEWER (Read-Only Console)</option>
              </select>
            </div>

            <div>
              <label className="block text-slate-400 mb-1">
                Individual PIN (6–32 chars, stored scrypt-hashed)
              </label>
              <input
                type="password"
                autoComplete="new-password"
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                placeholder="Enter unique PIN (min 6 characters)"
                className="w-full px-3 py-2 rounded-lg bg-[#09101b] border border-slate-700 font-mono text-white placeholder-slate-500 focus:outline-none focus:border-sky-400"
                required
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full py-2.5 px-4 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-xs font-semibold flex items-center justify-center gap-2 transition-colors"
          >
            <KeyRound className="w-3.5 h-3.5" />
            <span>{submitting ? 'Provisioning Account...' : 'Create PIN Account'}</span>
          </button>
        </form>

        {/* Active & Inactive User Table */}
        <div className="lg:col-span-8 rounded-xl border border-slate-800 bg-[#0d1523] p-4 sm:p-5 space-y-3">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <h3 className="text-sm font-semibold text-white flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              <span>Provisioned Accounts ({users.length})</span>
            </h3>
            <span className="text-[11px] font-mono text-slate-400">
              {users.filter((u) => u.isActive).length} active
            </span>
          </div>

          {loading && users.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-400">
              Loading provisioned operations accounts...
            </div>
          ) : users.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-400 space-y-1">
              <p className="text-slate-300 font-medium">
                No individual Cloud SQL PIN accounts created yet.
              </p>
              <p>
                Create accounts on the left so each duty supervisor and manager can access SkyAlert with their own PIN.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {users.map((u) => {
                const isSelf = u.userKey.toLowerCase() === currentUsername.toLowerCase();
                const isEditing = editingUserId === u.id;
                const isResetting = resetTargetId === u.id;

                return (
                  <div
                    key={u.id}
                    className={`rounded-lg border p-3.5 space-y-2.5 ${
                      u.isActive
                        ? 'border-slate-800 bg-[#09101b]'
                        : 'border-slate-800/60 bg-[#080d16] opacity-75'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="space-y-0.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-white">
                            {u.displayName}
                          </span>
                          <span className="text-xs font-mono text-slate-400">@{u.userKey}</span>
                          <span
                            className={`px-1.5 py-0.5 rounded border text-[10px] font-mono font-semibold ${roleBadgeClass(
                              u.role
                            )}`}
                          >
                            {u.role}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded border text-[10px] font-mono font-semibold ${
                              u.isActive
                                ? 'border-emerald-700/70 bg-emerald-950/45 text-emerald-200'
                                : 'border-red-700/70 bg-red-950/45 text-red-200'
                            }`}
                          >
                            {u.isActive ? 'ACTIVE' : 'INACTIVE'}
                          </span>
                        </div>
                        <div className="text-[11px] font-mono text-slate-500">
                          Created by {u.createdBy} · Last sign-in: {formatUtcDate(u.lastLoginAt)}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => startEditUser(u)}
                          className="px-2.5 py-1 rounded border border-slate-700 bg-[#0d1523] hover:bg-slate-800 text-[11px] text-slate-200 flex items-center gap-1"
                        >
                          <Edit3 className="w-3 h-3" />
                          <span>Edit</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setResetTargetId(isResetting ? null : u.id);
                            setResetPinValue('');
                            setEditingUserId(null);
                          }}
                          className="px-2.5 py-1 rounded border border-sky-700/60 bg-sky-950/40 hover:bg-sky-900/50 text-[11px] text-sky-200 flex items-center gap-1"
                        >
                          <KeyRound className="w-3 h-3" />
                          <span>Reset PIN</span>
                        </button>

                        <button
                          type="button"
                          disabled={submitting || (isSelf && u.isActive)}
                          onClick={() => void handleToggleActive(u)}
                          title={
                            isSelf && u.isActive
                              ? 'Cannot deactivate your own signed-in account'
                              : u.isActive
                              ? 'Deactivate PIN and revoke sessions'
                              : 'Reactivate account'
                          }
                          className={`px-2.5 py-1 rounded border text-[11px] flex items-center gap-1 disabled:opacity-40 ${
                            u.isActive
                              ? 'border-red-700/60 bg-red-950/35 hover:bg-red-900/50 text-red-200'
                              : 'border-emerald-700/60 bg-emerald-950/35 hover:bg-emerald-900/50 text-emerald-200'
                          }`}
                        >
                          <Power className="w-3 h-3" />
                          <span>{u.isActive ? 'Deactivate' : 'Activate'}</span>
                        </button>
                      </div>
                    </div>

                    {isEditing && (
                      <div className="pt-2.5 border-t border-slate-800 grid grid-cols-1 sm:grid-cols-3 gap-2 items-end text-xs">
                        <div>
                          <label className="block text-slate-400 mb-1">Display Name</label>
                          <input
                            type="text"
                            value={editDisplayName}
                            onChange={(e) => setEditDisplayName(e.target.value)}
                            className="w-full px-2.5 py-1.5 rounded bg-[#070d17] border border-slate-700 text-white"
                          />
                        </div>
                        <div>
                          <label className="block text-slate-400 mb-1">Role</label>
                          <select
                            value={editRole}
                            onChange={(e) => setEditRole(e.target.value as UserRole)}
                            className="w-full px-2.5 py-1.5 rounded bg-[#070d17] border border-slate-700 text-white"
                          >
                            <option value="OPERATOR">OPERATOR</option>
                            <option value="ADMIN">ADMIN</option>
                            <option value="VIEWER">VIEWER</option>
                          </select>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => void handleSaveEdit(u.id)}
                            className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white font-semibold"
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingUserId(null)}
                            className="px-3 py-1.5 rounded border border-slate-700 text-slate-300"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {isResetting && (
                      <div className="pt-2.5 border-t border-slate-800 flex flex-wrap items-end gap-2 text-xs">
                        <div className="flex-1 min-w-[200px]">
                          <label className="block text-slate-400 mb-1">
                            New Individual PIN for {u.displayName}
                          </label>
                          <input
                            type="password"
                            autoComplete="new-password"
                            value={resetPinValue}
                            onChange={(e) => setResetPinValue(e.target.value)}
                            placeholder="Enter new PIN (min 6 characters)"
                            className="w-full px-2.5 py-1.5 rounded bg-[#070d17] border border-slate-700 font-mono text-white"
                          />
                        </div>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => void handleResetPinSubmit(u.id, u.displayName)}
                          className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white font-semibold"
                        >
                          Save New PIN
                        </button>
                        <button
                          type="button"
                          onClick={() => setResetTargetId(null)}
                          className="px-3 py-1.5 rounded border border-slate-700 text-slate-300"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
