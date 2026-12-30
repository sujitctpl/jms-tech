import React, { useState, useEffect, useCallback } from 'react';
import { Eye, EyeOff, KeyRound, ShieldCheck, Trash2, UserPlus, Ban, CheckCircle2, History } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { ADMIN_PERMISSION_DEFS, AdminPermission, AdminPermissionsMap } from '../../types';
import { validatePassword } from '../../utils/security';
import { Notice, NoticeState, SectionCard, SettingRow, Field, SettingsSectionProps } from './ui';
import { useReportDirty } from './useReportDirty';
import { btnPrimary, inputClass } from './styles';

export const AccountSecuritySection: React.FC<SettingsSectionProps> = ({ onDirtyChange }) => {
  const { user } = useAuth();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [notice, setNotice] = useState<NoticeState>(null);

  const hasAllFields = Boolean(currentPassword && newPassword && confirmPassword);
  const hasChange = newPassword !== currentPassword;
  const canSubmit = hasAllFields && hasChange && !isSubmitting;

  const isSuperadmin = user?.role === 'superadmin';
  const [admins, setAdmins] = useState<Array<{
    id: number;
    name: string;
    email: string;
    role: string;
    is_active?: boolean;
    permissions?: AdminPermissionsMap;
    created_at: string;
  }>>([]);
  const [auditLogs, setAuditLogs] = useState<Array<{
    id: number;
    actor_email: string;
    actor_name: string;
    action: string;
    target?: string | null;
    details?: string | null;
    created_at: string;
  }>>([]);
  const [adminNotice, setAdminNotice] = useState<NoticeState>(null);
  const [newAdminName, setNewAdminName] = useState('');
  const [newAdminEmail, setNewAdminEmail] = useState('');
  const [newAdminPassword, setNewAdminPassword] = useState('');
  const [newAdminPermissions, setNewAdminPermissions] = useState<AdminPermissionsMap>({ tag_visitors: true });
  const [isCreatingAdmin, setIsCreatingAdmin] = useState(false);
  const [resetTargetId, setResetTargetId] = useState<number | null>(null);
  const [resetPasswordValue, setResetPasswordValue] = useState('');

  const loadAdmins = useCallback(async () => {
    if (!isSuperadmin || !user?.token) return;
    try {
      const [admRes, audRes] = await Promise.all([
        fetch('/api/auth/admins', { headers: { Authorization: `Bearer ${user.token}` } }),
        fetch('/api/auth/audit', { headers: { Authorization: `Bearer ${user.token}` } }),
      ]);
      const admData = await admRes.json();
      if (admRes.ok && admData.success) {
        setAdmins(admData.admins || []);
      }
      const audData = await audRes.json();
      if (audRes.ok && audData.success) {
        setAuditLogs(audData.logs || []);
      }
    } catch {
      // Ignore transient network errors
    }
  }, [isSuperadmin, user?.token]);

  useEffect(() => {
    loadAdmins();
  }, [loadAdmins]);

  const handleCreateAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdminNotice(null);
    if (!newAdminName.trim() || !newAdminEmail.trim() || !newAdminPassword) return;
    const passCheck = validatePassword(newAdminPassword);
    if (!passCheck.isValid) {
      setAdminNotice({ tone: 'error', text: passCheck.errors[0] || 'Password does not meet requirements.' });
      return;
    }
    setIsCreatingAdmin(true);
    try {
      const res = await fetch('/api/auth/register', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${user?.token || ''}`,
        },
        body: JSON.stringify({
          name: newAdminName.trim(),
          email: newAdminEmail.trim().toLowerCase(),
          password: newAdminPassword,
          permissions: newAdminPermissions,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setAdminNotice({ tone: 'error', text: data.error || 'Failed to create admin.' });
        return;
      }
      setNewAdminName('');
      setNewAdminEmail('');
      setNewAdminPassword('');
      setNewAdminPermissions({ tag_visitors: true });
      setAdminNotice({ tone: 'success', text: `Admin account created for ${data.user.email}.` });
      loadAdmins();
    } catch {
      setAdminNotice({ tone: 'error', text: 'Unable to reach authentication server.' });
    } finally {
      setIsCreatingAdmin(false);
    }
  };

  const handlePatchAdmin = async (
    id: number,
    payload: { permissions?: AdminPermissionsMap; is_active?: boolean; password?: string },
    successMsg: string
  ) => {
    setAdminNotice(null);
    try {
      const res = await fetch(`/api/auth/admins/${id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${user?.token || ''}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setAdminNotice({ tone: 'error', text: data.error || 'Failed to update admin.' });
        return false;
      }
      setAdminNotice({ tone: 'success', text: successMsg });
      loadAdmins();
      return true;
    } catch {
      setAdminNotice({ tone: 'error', text: 'Unable to reach authentication server.' });
      return false;
    }
  };

  const handleTogglePermission = (adm: { id: number; email: string; permissions?: AdminPermissionsMap }, perm: AdminPermission) => {
    const nextPerms: AdminPermissionsMap = { ...(adm.permissions || {}), [perm]: !adm.permissions?.[perm] };
    handlePatchAdmin(adm.id, { permissions: nextPerms }, `Updated permissions for ${adm.email}.`);
  };

  const handleResetAdminPassword = async (id: number, email: string) => {
    const passCheck = validatePassword(resetPasswordValue);
    if (!passCheck.isValid) {
      setAdminNotice({ tone: 'error', text: passCheck.errors[0] || 'Password does not meet requirements.' });
      return;
    }
    const ok = await handlePatchAdmin(id, { password: resetPasswordValue }, `Password reset for ${email}.`);
    if (ok) {
      setResetTargetId(null);
      setResetPasswordValue('');
    }
  };

  const handleDeleteAdmin = async (id: number, email: string) => {
    setAdminNotice(null);
    try {
      const res = await fetch(`/api/auth/admins/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${user?.token || ''}` },
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setAdminNotice({ tone: 'error', text: data.error || 'Failed to remove admin.' });
        return;
      }
      setAdminNotice({ tone: 'success', text: `Removed admin ${email}.` });
      loadAdmins();
    } catch {
      setAdminNotice({ tone: 'error', text: 'Unable to reach authentication server.' });
    }
  };

  useReportDirty(Boolean(currentPassword || newPassword || confirmPassword), onDirtyChange);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);

    if (!canSubmit) return;

    const passCheck = validatePassword(newPassword);
    if (!passCheck.isValid) {
      setNotice({
        tone: 'error',
        text: passCheck.errors[0] || 'New password does not meet security requirements.',
      });
      return;
    }

    if (newPassword !== confirmPassword) {
      setNotice({ tone: 'error', text: 'New password and confirm password do not match.' });
      return;
    }

    if (!user?.email) {
      setNotice({ tone: 'error', text: 'No signed-in administrator email found.' });
      return;
    }

    setIsSubmitting(true);
    try {
      const response = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: user.email,
          currentPassword,
          newPassword,
        }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) {
        setNotice({ tone: 'error', text: data.error || 'Failed to update password.' });
        return;
      }

      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setNotice({ tone: 'success', text: data.message || 'Admin password updated successfully.' });
    } catch {
      setNotice({ tone: 'error', text: 'Unable to reach the authentication server. Please try again.' });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
    <SectionCard
      title="Admin password"
      description="Change the administrator password used to sign in to this dashboard."
      notice={<Notice notice={notice} onDismiss={() => setNotice(null)} />}
    >
      <SettingRow
        title="Change password"
        // description={
        //   user?.email
        //     ? `Updating password for ${user.email}.`
        //     : 'Enter your current password and choose a new password.'
        // }
      >
        <form onSubmit={handleSubmit} autoComplete="off" className="max-w-md space-y-4">
          <Field label="Current password" htmlFor="admin-current-password">
            <div className="relative">
              <input
                id="admin-current-password"
                type={showCurrent ? 'text' : 'password'}
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => {
                  setCurrentPassword(e.target.value);
                  if (notice) setNotice(null);
                }}
                placeholder="Enter current password"
                className={`${inputClass} pr-10`}
              />
              <button
                type="button"
                onClick={() => setShowCurrent((v) => !v)}
                aria-label={showCurrent ? 'Hide current password' : 'Show current password'}
                className="absolute inset-y-0 right-0 flex items-center pr-3 text-slate-400 hover:text-slate-600"
              >
                {showCurrent ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </Field>

          <Field
            label="New password"
            htmlFor="admin-new-password"
            hint="At least 8 characters with uppercase, lowercase, number, and symbol."
          >
            <div className="relative">
              <input
                id="admin-new-password"
                type={showNew ? 'text' : 'password'}
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => {
                  setNewPassword(e.target.value);
                  if (notice) setNotice(null);
                }}
                placeholder="Enter new password"
                className={`${inputClass} pr-10`}
              />
              <button
                type="button"
                onClick={() => setShowNew((v) => !v)}
                aria-label={showNew ? 'Hide new password' : 'Show new password'}
                className="absolute inset-y-0 right-0 flex items-center pr-3 text-slate-400 hover:text-slate-600"
              >
                {showNew ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </Field>

          <Field label="Confirm password" htmlFor="admin-confirm-password">
            <div className="relative">
              <input
                id="admin-confirm-password"
                type={showConfirm ? 'text' : 'password'}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => {
                  setConfirmPassword(e.target.value);
                  if (notice) setNotice(null);
                }}
                placeholder="Re-enter new password"
                className={`${inputClass} pr-10`}
              />
              <button
                type="button"
                onClick={() => setShowConfirm((v) => !v)}
                aria-label={showConfirm ? 'Hide confirm password' : 'Show confirm password'}
                className="absolute inset-y-0 right-0 flex items-center pr-3 text-slate-400 hover:text-slate-600"
              >
                {showConfirm ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </Field>

          <div className="pt-1">
            <button type="submit" disabled={!canSubmit} className={btnPrimary}>
              <KeyRound className="h-4 w-4" />
              <span>{isSubmitting ? 'Updating...' : 'Update password'}</span>
            </button>
          </div>
        </form>
      </SettingRow>
    </SectionCard>

    {isSuperadmin && (
      <>
      <SectionCard
        title="Team administrators"
        description="Only the superadmin can create admins, assign action permissions, suspend accounts, or reset passwords."
        notice={<Notice notice={adminNotice} onDismiss={() => setAdminNotice(null)} />}
      >
        <SettingRow
          title="Add administrator"
          description="Create a new admin login and choose their permissions."
        >
          <form onSubmit={handleCreateAdmin} className="space-y-3 max-w-lg">
            <Field label="Full name" htmlFor="new-admin-name">
              <input
                id="new-admin-name"
                type="text"
                value={newAdminName}
                onChange={(e) => setNewAdminName(e.target.value)}
                placeholder="e.g. Showroom Manager"
                className={inputClass}
              />
            </Field>
            <Field label="Email address" htmlFor="new-admin-email">
              <input
                id="new-admin-email"
                type="email"
                value={newAdminEmail}
                onChange={(e) => setNewAdminEmail(e.target.value)}
                placeholder="manager@example.com"
                className={inputClass}
              />
            </Field>
            <Field label="Password" htmlFor="new-admin-password">
              <input
                id="new-admin-password"
                type="password"
                value={newAdminPassword}
                onChange={(e) => setNewAdminPassword(e.target.value)}
                placeholder="Min 8 chars, upper, lower, number, symbol"
                className={inputClass}
              />
            </Field>
            <div className="space-y-2 pt-1">
              <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Permissions</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {ADMIN_PERMISSION_DEFS.map((p) => (
                  <label
                    key={p.key}
                    className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs cursor-pointer hover:bg-slate-100"
                  >
                    <input
                      type="checkbox"
                      checked={Boolean(newAdminPermissions[p.key])}
                      onChange={(e) =>
                        setNewAdminPermissions((prev) => ({ ...prev, [p.key]: e.target.checked }))
                      }
                      className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    <div>
                      <div className="font-medium text-slate-800">{p.label}</div>
                      <div className="text-[11px] text-slate-500">{p.description}</div>
                    </div>
                  </label>
                ))}
              </div>
            </div>
            <button
              type="submit"
              disabled={!newAdminName.trim() || !newAdminEmail.trim() || !newAdminPassword || isCreatingAdmin}
              className={btnPrimary}
            >
              <UserPlus className="h-4 w-4" />
              <span>{isCreatingAdmin ? 'Creating...' : 'Create admin'}</span>
            </button>
          </form>
        </SettingRow>

        <SettingRow
          title="Active administrators"
          description="Toggle permissions, suspend/reactivate, or reset passwords."
        >
          <div className="space-y-3 max-w-2xl">
            {admins.map((adm) => {
              const active = adm.is_active !== false;
              return (
                <div
                  key={adm.id}
                  className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm space-y-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 font-medium text-slate-800 truncate">
                        <span>{adm.name}</span>
                        <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-semibold text-blue-700">
                          {adm.role === 'superadmin' && <ShieldCheck className="h-3 w-3" />}
                          {adm.role}
                        </span>
                        {!active && (
                          <span className="inline-flex items-center rounded-full bg-red-50 px-2 py-0.5 text-[11px] font-semibold text-red-700">
                            Suspended
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-500 truncate">{adm.email}</div>
                    </div>
                    {adm.role !== 'superadmin' && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            handlePatchAdmin(
                              adm.id,
                              { is_active: !active },
                              active ? `Suspended ${adm.email}.` : `Reactivated ${adm.email}.`
                            )
                          }
                          className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium border ${
                            active
                              ? 'border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100'
                              : 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                          }`}
                        >
                          {active ? <Ban className="h-3.5 w-3.5" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                          <span>{active ? 'Suspend' : 'Activate'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setResetTargetId(resetTargetId === adm.id ? null : adm.id);
                            setResetPasswordValue('');
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                        >
                          <KeyRound className="h-3.5 w-3.5" />
                          <span>Reset password</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteAdmin(adm.id, adm.email)}
                          className="rounded-md p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600"
                          title="Remove admin"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    )}
                  </div>

                  {adm.role !== 'superadmin' && (
                    <div className="flex flex-wrap gap-1.5 pt-1 border-t border-slate-200/80">
                      {ADMIN_PERMISSION_DEFS.map((p) => {
                        const enabled = Boolean(adm.permissions?.[p.key]);
                        return (
                          <button
                            key={p.key}
                            type="button"
                            onClick={() => handleTogglePermission(adm, p.key)}
                            className={`rounded-md px-2 py-1 text-[11px] font-medium border transition-colors ${
                              enabled
                                ? 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'
                                : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-100'
                            }`}
                          >
                            {enabled ? '✓ ' : '+ '}
                            {p.label}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {resetTargetId === adm.id && (
                    <div className="flex items-center gap-2 pt-1">
                      <input
                        type="password"
                        value={resetPasswordValue}
                        onChange={(e) => setResetPasswordValue(e.target.value)}
                        placeholder="Enter new password"
                        className={`${inputClass} max-w-xs py-1.5 text-xs`}
                      />
                      <button
                        type="button"
                        onClick={() => handleResetAdminPassword(adm.id, adm.email)}
                        className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700"
                      >
                        Save
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </SettingRow>
      </SectionCard>

      <SectionCard
        title="Activity & audit log"
        description="Recent sensitive actions performed by administrators."
      >
        <div className="space-y-1.5 max-h-72 overflow-y-auto pr-1">
          {auditLogs.length === 0 ? (
            <div className="flex items-center gap-2 text-xs text-slate-500 py-2">
              <History className="h-4 w-4" />
              <span>No audit events recorded yet.</span>
            </div>
          ) : (
            auditLogs.map((log) => (
              <div
                key={log.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-semibold text-slate-800">{log.actor_name}</span>{' '}
                  <span className="text-slate-500">({log.actor_email})</span>{' '}
                  <span className="rounded bg-slate-200 px-1.5 py-0.5 font-mono text-[11px] text-slate-700">
                    {log.action}
                  </span>
                  {log.target && <span className="ml-1.5 font-medium text-slate-700">{log.target}</span>}
                  {log.details && <span className="ml-1.5 text-slate-500">— {log.details}</span>}
                </div>
                <div className="text-[11px] text-slate-400 shrink-0">
                  {new Date(log.created_at).toLocaleString()}
                </div>
              </div>
            ))
          )}
        </div>
      </SectionCard>
      </>
    )}
    </div>
  );
};
