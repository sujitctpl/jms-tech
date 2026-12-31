import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Ban,
  CheckCircle2,
  Eye,
  EyeOff,
  History,
  KeyRound,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  UserCheck,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useConfirmDialog } from '../common/ConfirmDialog';
import { HeaderActions } from '../layout/HeaderActions';
import { PageTitle } from '../layout/PageTitle';
import { Notice, NoticeState } from '../settings/ui';
import { btnPrimary, btnSecondary, inputClass } from '../settings/styles';
import { ADMIN_PERMISSION_DEFS, AdminPermission, AdminPermissionsMap } from '../../types';
import { validateEmail, validatePassword } from '../../utils/security';

interface AdminAccount {
  id: number;
  name: string;
  email: string;
  role: string;
  is_active?: boolean;
  permissions?: AdminPermissionsMap;
  role_id?: number | null;
  role_name?: string | null;
  created_at: string;
}

interface RoleOption {
  id: number;
  name: string;
}

interface AuditLogEntry {
  id: number;
  actor_email: string;
  actor_name: string;
  action: string;
  target?: string | null;
  details?: string | null;
  created_at: string;
}

type StatusFilter = 'all' | 'active' | 'suspended';
type SubTab = 'admins' | 'audit';

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'A';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return iso;
  }
}

export const AdminsView: React.FC = () => {
  const { user } = useAuth();
  const { confirm } = useConfirmDialog();
  const isSuperadmin = user?.role === 'superadmin';

  const [admins, setAdmins] = useState<AdminAccount[]>([]);
  const [roles, setRoles] = useState<RoleOption[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [notice, setNotice] = useState<NoticeState>(null);

  const [subTab, setSubTab] = useState<SubTab>('admins');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');

  // Expanded permissions editor row
  const [expandedAdminId, setExpandedAdminId] = useState<number | null>(null);

  // Add Admin modal state
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [newAdminName, setNewAdminName] = useState('');
  const [newAdminEmail, setNewAdminEmail] = useState('');
  const [newAdminPassword, setNewAdminPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [newAdminRoleId, setNewAdminRoleId] = useState<string>('');
  const [newAdminPermissions, setNewAdminPermissions] = useState<AdminPermissionsMap>({ tag_visitors: true });
  const [isCreatingAdmin, setIsCreatingAdmin] = useState(false);
  const [modalNotice, setModalNotice] = useState<NoticeState>(null);

  // Reset Password modal state
  const [resetTarget, setResetTarget] = useState<AdminAccount | null>(null);
  const [resetPasswordValue, setResetPasswordValue] = useState('');
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [isResettingPassword, setIsResettingPassword] = useState(false);
  const [resetNotice, setResetNotice] = useState<NoticeState>(null);

  const loadData = useCallback(async () => {
    if (!isSuperadmin || !user?.token) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    try {
      const [admRes, audRes, roleRes] = await Promise.all([
        fetch('/api/auth/admins', { headers: { Authorization: `Bearer ${user.token}` } }),
        fetch('/api/auth/audit', { headers: { Authorization: `Bearer ${user.token}` } }),
        fetch('/api/auth/roles', { headers: { Authorization: `Bearer ${user.token}` } }),
      ]);
      const admData = await admRes.json();
      if (admRes.ok && admData.success) {
        setAdmins(admData.admins || []);
      } else {
        setNotice({ tone: 'error', text: admData.error || 'Failed to load administrators.' });
      }
      const audData = await audRes.json();
      if (audRes.ok && audData.success) {
        setAuditLogs(audData.logs || []);
      }
      const roleData = await roleRes.json();
      if (roleRes.ok && roleData.success) {
        setRoles(roleData.roles || []);
      }
    } catch {
      setNotice({ tone: 'error', text: 'Unable to reach authentication server.' });
    } finally {
      setIsLoading(false);
    }
  }, [isSuperadmin, user?.token]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const stats = useMemo(() => {
    const total = admins.length;
    const active = admins.filter((a) => a.is_active !== false).length;
    const suspended = total - active;
    const superadmins = admins.filter((a) => a.role === 'superadmin').length;
    return { total, active, suspended, superadmins };
  }, [admins]);

  const filteredAdmins = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return admins.filter((adm) => {
      const isActive = adm.is_active !== false;
      if (statusFilter === 'active' && !isActive) return false;
      if (statusFilter === 'suspended' && isActive) return false;
      if (!q) return true;
      return (
        adm.name.toLowerCase().includes(q) ||
        adm.email.toLowerCase().includes(q) ||
        adm.role.toLowerCase().includes(q)
      );
    });
  }, [admins, searchQuery, statusFilter]);

  const filteredLogs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return auditLogs;
    return auditLogs.filter(
      (log) =>
        log.actor_name.toLowerCase().includes(q) ||
        log.actor_email.toLowerCase().includes(q) ||
        log.action.toLowerCase().includes(q) ||
        (log.target && log.target.toLowerCase().includes(q)) ||
        (log.details && log.details.toLowerCase().includes(q))
    );
  }, [auditLogs, searchQuery]);

  const handlePatchAdmin = async (
    id: number,
    payload: { permissions?: AdminPermissionsMap; is_active?: boolean; password?: string; role_id?: number | null },
    successMsg: string
  ): Promise<boolean> => {
    setNotice(null);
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
        setNotice({ tone: 'error', text: data.error || 'Failed to update administrator.' });
        return false;
      }
      setNotice({ tone: 'success', text: successMsg });
      void loadData();
      return true;
    } catch {
      setNotice({ tone: 'error', text: 'Unable to reach authentication server.' });
      return false;
    }
  };

  const handleTogglePermission = (adm: AdminAccount, perm: AdminPermission) => {
    const nextPerms: AdminPermissionsMap = {
      ...(adm.permissions || {}),
      [perm]: !adm.permissions?.[perm],
    };
    void handlePatchAdmin(adm.id, { permissions: nextPerms }, `Updated permissions for ${adm.email}.`);
  };

  const handleToggleActive = async (adm: AdminAccount) => {
    const active = adm.is_active !== false;
    if (active) {
      const ok = await confirm({
        title: 'Suspend Administrator',
        message: `Suspend ${adm.name} (${adm.email})? They will be signed out immediately and unable to log in until reactivated.`,
        confirmLabel: 'Suspend',
        cancelLabel: 'Cancel',
        tone: 'warning',
      });
      if (!ok) return;
    }
    await handlePatchAdmin(
      adm.id,
      { is_active: !active },
      active ? `Suspended ${adm.email}.` : `Reactivated ${adm.email}.`
    );
  };

  const handleDeleteAdmin = async (adm: AdminAccount) => {
    const ok = await confirm({
      title: 'Remove Administrator',
      message: `Permanently delete ${adm.name} (${adm.email})? This action cannot be undone.`,
      confirmLabel: 'Delete Admin',
      cancelLabel: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;

    setNotice(null);
    try {
      const res = await fetch(`/api/auth/admins/${adm.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${user?.token || ''}` },
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setNotice({ tone: 'error', text: data.error || 'Failed to remove administrator.' });
        return;
      }
      if (expandedAdminId === adm.id) setExpandedAdminId(null);
      setNotice({ tone: 'success', text: `Removed administrator ${adm.email}.` });
      void loadData();
    } catch {
      setNotice({ tone: 'error', text: 'Unable to reach authentication server.' });
    }
  };

  const openAddModal = () => {
    setNewAdminName('');
    setNewAdminEmail('');
    setNewAdminPassword('');
    setShowNewPassword(false);
    setNewAdminRoleId('');
    setNewAdminPermissions({ tag_visitors: true });
    setModalNotice(null);
    setIsAddModalOpen(true);
  };

  const handleCreateAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalNotice(null);
    const trimmedName = newAdminName.trim();
    const trimmedEmail = newAdminEmail.trim().toLowerCase();
    if (!trimmedName || !trimmedEmail || !newAdminPassword) return;

    if (!validateEmail(trimmedEmail)) {
      setModalNotice({ tone: 'error', text: 'Please enter a valid email address.' });
      return;
    }

    const passCheck = validatePassword(newAdminPassword);
    if (!passCheck.isValid) {
      setModalNotice({ tone: 'error', text: passCheck.errors[0] || 'Password does not meet requirements.' });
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
          name: trimmedName,
          email: trimmedEmail,
          password: newAdminPassword,
          ...(newAdminRoleId ? { role_id: Number(newAdminRoleId) } : { permissions: newAdminPermissions }),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setModalNotice({ tone: 'error', text: data.error || 'Failed to create administrator.' });
        return;
      }
      setIsAddModalOpen(false);
      setNotice({ tone: 'success', text: `Admin account created for ${data.user.email}.` });
      void loadData();
    } catch {
      setModalNotice({ tone: 'error', text: 'Unable to reach authentication server.' });
    } finally {
      setIsCreatingAdmin(false);
    }
  };

  const handleResetPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    setResetNotice(null);
    const passCheck = validatePassword(resetPasswordValue);
    if (!passCheck.isValid) {
      setResetNotice({ tone: 'error', text: passCheck.errors[0] || 'Password does not meet requirements.' });
      return;
    }
    setIsResettingPassword(true);
    try {
      const ok = await handlePatchAdmin(
        resetTarget.id,
        { password: resetPasswordValue },
        `Password reset for ${resetTarget.email}.`
      );
      if (ok) {
        setResetTarget(null);
        setResetPasswordValue('');
      }
    } finally {
      setIsResettingPassword(false);
    }
  };

  if (!isSuperadmin) {
    return (
      <div className="w-full space-y-4 pb-6">
        <header className="page-header flex items-center justify-between gap-3">
          <PageTitle icon={ShieldCheck} title="Admins" subtitle="Administrator management" />
          <HeaderActions className="hidden lg:flex" />
        </header>
        <div className="rounded-2xl border border-amber-200 bg-amber-50/70 p-6 flex items-start gap-3">
          <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <h2 className="text-sm font-semibold text-amber-900">Superadmin access required</h2>
            <p className="mt-1 text-xs text-amber-800">
              Only the superadmin account can view and manage team administrators, permissions, and audit logs.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="w-full space-y-4 pb-6">
      <header className="page-header flex items-center justify-between gap-3">
        <PageTitle
          icon={ShieldCheck}
          title="Admins"
          subtitle={`${stats.total} account${stats.total === 1 ? '' : 's'} · ${stats.active} active`}
        />
        <HeaderActions className="hidden lg:flex" />
      </header>

      {/* Summary KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500">Total Admins</span>
            <span className="w-7 h-7 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center">
              <Users className="w-4 h-4" />
            </span>
          </div>
          <p className="mt-1.5 text-2xl font-bold font-['Outfit'] text-slate-900">{stats.total}</p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500">Active</span>
            <span className="w-7 h-7 rounded-lg bg-emerald-50 text-emerald-600 flex items-center justify-center">
              <UserCheck className="w-4 h-4" />
            </span>
          </div>
          <p className="mt-1.5 text-2xl font-bold font-['Outfit'] text-slate-900">{stats.active}</p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500">Suspended</span>
            <span className="w-7 h-7 rounded-lg bg-amber-50 text-amber-600 flex items-center justify-center">
              <Ban className="w-4 h-4" />
            </span>
          </div>
          <p className="mt-1.5 text-2xl font-bold font-['Outfit'] text-slate-900">{stats.suspended}</p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500">Audit Events</span>
            <span className="w-7 h-7 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center">
              <History className="w-4 h-4" />
            </span>
          </div>
          <p className="mt-1.5 text-2xl font-bold font-['Outfit'] text-slate-900">{auditLogs.length}</p>
        </div>
      </div>

      {notice && <Notice notice={notice} onDismiss={() => setNotice(null)} />}

      {/* Main Card */}
      <section className="rounded-2xl border border-slate-200 bg-white shadow-2xs overflow-hidden">
        {/* Toolbar */}
        <div className="flex flex-col gap-3 border-b border-slate-100 px-4 py-3.5 sm:px-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSubTab('admins')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                subTab === 'admins'
                  ? 'bg-blue-50 text-blue-700 ring-1 ring-blue-200'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <Users className="h-3.5 w-3.5" />
              <span>Administrators ({admins.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setSubTab('audit')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                subTab === 'audit'
                  ? 'bg-blue-50 text-blue-700 ring-1 ring-blue-200'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <History className="h-3.5 w-3.5" />
              <span>Audit Log ({auditLogs.length})</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 sm:w-64 sm:flex-none">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={subTab === 'admins' ? 'Search name or email...' : 'Search audit events...'}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            </div>

            {subTab === 'admins' && (
              <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
                {(['all', 'active', 'suspended'] as StatusFilter[]).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setStatusFilter(f)}
                    className={`rounded-md px-2.5 py-1 text-[11px] font-semibold capitalize transition-colors ${
                      statusFilter === f
                        ? 'bg-white text-slate-900 shadow-2xs'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    {f}
                  </button>
                ))}
              </div>
            )}

            <button
              type="button"
              onClick={() => void loadData()}
              disabled={isLoading}
              title="Refresh"
              className="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50"
            >
              <RefreshCw className={`h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} />
            </button>

            <button type="button" onClick={openAddModal} className={btnPrimary}>
              <UserPlus className="h-4 w-4" />
              <span>Add Admin</span>
            </button>
          </div>
        </div>

        {/* Content */}
        {subTab === 'admins' ? (
          isLoading && admins.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">Loading administrators...</div>
          ) : filteredAdmins.length === 0 ? (
            <div className="p-10 text-center">
              <Users className="mx-auto h-8 w-8 text-slate-300" />
              <p className="mt-2 text-sm font-medium text-slate-700">No administrators found</p>
              <p className="mt-0.5 text-xs text-slate-500">
                {searchQuery || statusFilter !== 'all'
                  ? 'Try adjusting your search or status filter.'
                  : 'Create a new administrator account to get started.'}
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-100 bg-slate-50/70 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    <th className="py-3 pl-4 pr-3 sm:pl-6">Administrator</th>
                    <th className="py-3 px-3">Role</th>
                    <th className="py-3 px-3">Status</th>
                    <th className="py-3 px-3">Permissions</th>
                    <th className="py-3 px-3">Created</th>
                    <th className="py-3 pl-3 pr-4 sm:pr-6 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {filteredAdmins.map((adm) => {
                    const active = adm.is_active !== false;
                    const isSelf = adm.email.toLowerCase() === user?.email?.toLowerCase();
                    const isExpanded = expandedAdminId === adm.id;
                    const enabledPerms = ADMIN_PERMISSION_DEFS.filter((p) => Boolean(adm.permissions?.[p.key]));

                    return (
                      <React.Fragment key={adm.id}>
                        <tr className="hover:bg-slate-50/70 transition-colors">
                          {/* Administrator */}
                          <td className="py-3.5 pl-4 pr-3 sm:pl-6">
                            <div className="flex items-center gap-3 min-w-0">
                              <div
                                className={`w-9 h-9 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                                  adm.role === 'superadmin'
                                    ? 'bg-gradient-to-tr from-blue-600 to-indigo-600 text-white'
                                    : active
                                    ? 'bg-blue-50 text-blue-700 border border-blue-200'
                                    : 'bg-slate-100 text-slate-500 border border-slate-200'
                                }`}
                              >
                                {getInitials(adm.name)}
                              </div>
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 font-semibold text-slate-900 truncate">
                                  <span className="truncate">{adm.name}</span>
                                  {isSelf && (
                                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600">
                                      You
                                    </span>
                                  )}
                                </div>
                                <div className="text-xs text-slate-500 truncate">{adm.email}</div>
                              </div>
                            </div>
                          </td>

                          {/* Role */}
                          <td className="py-3.5 px-3 whitespace-nowrap">
                            {adm.role === 'superadmin' ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 border border-blue-200 px-2.5 py-0.5 text-xs font-semibold text-blue-700">
                                <ShieldCheck className="h-3.5 w-3.5" />
                                Superadmin
                              </span>
                            ) : (
                              <span className="inline-flex items-center rounded-full bg-slate-100 border border-slate-200 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                                {adm.role_name || adm.role}
                              </span>
                            )}
                          </td>

                          {/* Status */}
                          <td className="py-3.5 px-3 whitespace-nowrap">
                            {active ? (
                              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-xs font-semibold text-emerald-700">
                                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                                Active
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 rounded-full bg-red-50 border border-red-200 px-2.5 py-0.5 text-xs font-semibold text-red-700">
                                <span className="h-1.5 w-1.5 rounded-full bg-red-500" />
                                Suspended
                              </span>
                            )}
                          </td>

                          {/* Permissions */}
                          <td className="py-3.5 px-3">
                            {adm.role === 'superadmin' ? (
                              <span className="text-xs font-medium text-slate-500">Full system access</span>
                            ) : (
                              <div className="flex flex-wrap items-center gap-1 max-w-xs">
                                {enabledPerms.length === 0 ? (
                                  <span className="text-xs text-slate-400">No permissions</span>
                                ) : (
                                  <>
                                    {enabledPerms.slice(0, 2).map((p) => (
                                      <span
                                        key={p.key}
                                        className="rounded-md bg-blue-50 border border-blue-100 px-1.5 py-0.5 text-[11px] font-medium text-blue-700"
                                      >
                                        {p.label}
                                      </span>
                                    ))}
                                    {enabledPerms.length > 2 && (
                                      <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                                        +{enabledPerms.length - 2} more
                                      </span>
                                    )}
                                  </>
                                )}
                              </div>
                            )}
                          </td>

                          {/* Created */}
                          <td className="py-3.5 px-3 whitespace-nowrap text-xs text-slate-500">
                            {formatDate(adm.created_at)}
                          </td>

                          {/* Actions */}
                          <td className="py-3.5 pl-3 pr-4 sm:pr-6 whitespace-nowrap text-right">
                            {adm.role === 'superadmin' ? (
                              <span className="text-xs text-slate-400">Protected</span>
                            ) : (
                              <div className="inline-flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setExpandedAdminId(isExpanded ? null : adm.id)}
                                  className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                                    isExpanded
                                      ? 'border-blue-300 bg-blue-50 text-blue-700'
                                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100'
                                  }`}
                                >
                                  <SlidersHorizontal className="h-3.5 w-3.5" />
                                  <span>Permissions</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleToggleActive(adm)}
                                  className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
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
                                    setResetTarget(adm);
                                    setResetPasswordValue('');
                                    setShowResetPassword(false);
                                    setResetNotice(null);
                                  }}
                                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                                >
                                  <KeyRound className="h-3.5 w-3.5" />
                                  <span>Reset</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteAdmin(adm)}
                                  title="Delete administrator"
                                  className="rounded-lg p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600 transition-colors"
                                >
                                  <Trash2 className="h-4 w-4" />
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>

                        {/* Expanded Permissions Row */}
                        {isExpanded && adm.role !== 'superadmin' && (
                          <tr className="bg-slate-50/80">
                            <td colSpan={6} className="px-4 py-4 sm:px-6 border-t border-slate-100">
                              <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
                                <div>
                                  <p className="text-xs font-semibold text-slate-800">
                                    Permissions for {adm.name}
                                  </p>
                                  <p className="text-[11px] text-slate-500">
                                    Assign a role profile or toggle individual permissions below.
                                  </p>
                                </div>
                                <div className="flex items-center gap-2">
                                  {roles.length > 0 && (
                                    <select
                                      value={adm.role_id ?? ''}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        void handlePatchAdmin(
                                          adm.id,
                                          { role_id: val ? Number(val) : null },
                                          val ? `Assigned role to ${adm.email}.` : `Unassigned role for ${adm.email}.`
                                        );
                                      }}
                                      aria-label={`Assign role for ${adm.name}`}
                                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
                                    >
                                      <option value="">Custom permissions</option>
                                      {roles.map((r) => (
                                        <option key={r.id} value={r.id}>
                                          Role: {r.name}
                                        </option>
                                      ))}
                                    </select>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => setExpandedAdminId(null)}
                                    className="text-xs font-medium text-slate-500 hover:text-slate-800"
                                  >
                                    Done
                                  </button>
                                </div>
                              </div>
                              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                                {ADMIN_PERMISSION_DEFS.map((p) => {
                                  const enabled = Boolean(adm.permissions?.[p.key]);
                                  return (
                                    <button
                                      key={p.key}
                                      type="button"
                                      onClick={() => handleTogglePermission(adm, p.key)}
                                      className={`flex items-start gap-2.5 rounded-xl border p-2.5 text-left transition-colors ${
                                        enabled
                                          ? 'border-blue-300 bg-blue-50/80 text-blue-900'
                                          : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'
                                      }`}
                                    >
                                      <span
                                        className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[10px] font-bold ${
                                          enabled
                                            ? 'border-blue-600 bg-blue-600 text-white'
                                            : 'border-slate-300 bg-white'
                                        }`}
                                      >
                                        {enabled ? '✓' : ''}
                                      </span>
                                      <div className="min-w-0">
                                        <div className="text-xs font-semibold">{p.label}</div>
                                        <div className="text-[11px] opacity-75 leading-snug mt-0.5">
                                          {p.description}
                                        </div>
                                      </div>
                                    </button>
                                  );
                                })}
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : (
          <div className="divide-y divide-slate-100">
            {filteredLogs.length === 0 ? (
              <div className="p-10 text-center">
                <History className="mx-auto h-8 w-8 text-slate-300" />
                <p className="mt-2 text-sm font-medium text-slate-700">No audit events found</p>
                <p className="mt-0.5 text-xs text-slate-500">
                  Sensitive actions performed by administrators will appear here.
                </p>
              </div>
            ) : (
              filteredLogs.map((log) => (
                <div
                  key={log.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs sm:px-6 hover:bg-slate-50/70"
                >
                  <div className="min-w-0">
                    <span className="font-semibold text-slate-800">{log.actor_name}</span>{' '}
                    <span className="text-slate-500">({log.actor_email})</span>{' '}
                    <span className="rounded bg-slate-100 border border-slate-200 px-1.5 py-0.5 font-mono text-[11px] text-slate-700">
                      {log.action}
                    </span>
                    {log.target && <span className="ml-1.5 font-medium text-slate-800">{log.target}</span>}
                    {log.details && <span className="ml-1.5 text-slate-500">— {log.details}</span>}
                  </div>
                  <div className="text-[11px] text-slate-400 shrink-0">
                    {new Date(log.created_at).toLocaleString()}
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </section>

      {/* Add Admin Modal */}
      {isAddModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4">
          <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
              <div>
                <h2 className="font-['Outfit'] text-lg font-semibold text-slate-900">Add Administrator</h2>
                <p className="text-xs text-slate-500">Create a new admin login and assign permissions.</p>
              </div>
              <button
                type="button"
                onClick={() => setIsAddModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleCreateAdmin} autoComplete="off" className="p-5 space-y-4 max-h-[80vh] overflow-y-auto">
              {modalNotice && <Notice notice={modalNotice} onDismiss={() => setModalNotice(null)} />}

              <div>
                <label htmlFor="modal-admin-name" className="block text-xs font-semibold text-slate-700 mb-1">
                  Full name
                </label>
                <input
                  id="modal-admin-name"
                  type="text"
                  required
                  value={newAdminName}
                  onChange={(e) => setNewAdminName(e.target.value)}
                  placeholder="e.g. Showroom Manager"
                  className={inputClass}
                />
              </div>

              <div>
                <label htmlFor="modal-admin-email" className="block text-xs font-semibold text-slate-700 mb-1">
                  Email address
                </label>
                <input
                  id="modal-admin-email"
                  type="email"
                  required
                  value={newAdminEmail}
                  onChange={(e) => setNewAdminEmail(e.target.value)}
                  placeholder="manager@example.com"
                  className={inputClass}
                />
              </div>

              <div>
                <label htmlFor="modal-admin-password" className="block text-xs font-semibold text-slate-700 mb-1">
                  Password
                </label>
                <div className="relative">
                  <input
                    id="modal-admin-password"
                    type={showNewPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    required
                    value={newAdminPassword}
                    onChange={(e) => setNewAdminPassword(e.target.value)}
                    placeholder="Min 8 chars, upper, lower, number, symbol"
                    className={`${inputClass} pr-10`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowNewPassword((v) => !v)}
                    aria-label={showNewPassword ? 'Hide password' : 'Show password'}
                    className="absolute inset-y-0 right-0 flex items-center pr-3 text-slate-400 hover:text-slate-600"
                  >
                    {showNewPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              {roles.length > 0 && (
                <div>
                  <label htmlFor="modal-admin-role" className="block text-xs font-semibold text-slate-700 mb-1">
                    Role (optional)
                  </label>
                  <select
                    id="modal-admin-role"
                    value={newAdminRoleId}
                    onChange={(e) => setNewAdminRoleId(e.target.value)}
                    className={inputClass}
                  >
                    <option value="">Custom permissions</option>
                    {roles.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {!newAdminRoleId && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">Permissions</span>
                    <button
                      type="button"
                      onClick={() => {
                        const allSelected = ADMIN_PERMISSION_DEFS.every((p) => Boolean(newAdminPermissions[p.key]));
                        if (allSelected) {
                          setNewAdminPermissions({});
                        } else {
                          const all: AdminPermissionsMap = {};
                          ADMIN_PERMISSION_DEFS.forEach((p) => {
                            all[p.key] = true;
                          });
                          setNewAdminPermissions(all);
                        }
                      }}
                      className="text-xs font-medium text-blue-600 hover:text-blue-700"
                    >
                      {ADMIN_PERMISSION_DEFS.every((p) => Boolean(newAdminPermissions[p.key]))
                        ? 'Clear all'
                        : 'Select all'}
                    </button>
                  </div>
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
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button type="button" onClick={() => setIsAddModalOpen(false)} className={btnSecondary}>
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!newAdminName.trim() || !newAdminEmail.trim() || !newAdminPassword || isCreatingAdmin}
                  className={btnPrimary}
                >
                  <UserPlus className="h-4 w-4" />
                  <span>{isCreatingAdmin ? 'Creating...' : 'Create Admin'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Reset Password Modal */}
      {resetTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
              <div>
                <h2 className="font-['Outfit'] text-lg font-semibold text-slate-900">Reset Password</h2>
                <p className="text-xs text-slate-500">Set a new password for {resetTarget.email}</p>
              </div>
              <button
                type="button"
                onClick={() => setResetTarget(null)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleResetPasswordSubmit} autoComplete="off" className="p-5 space-y-4">
              {resetNotice && <Notice notice={resetNotice} onDismiss={() => setResetNotice(null)} />}

              <div>
                <label htmlFor="reset-admin-password" className="block text-xs font-semibold text-slate-700 mb-1">
                  New password
                </label>
                <div className="relative">
                  <input
                    id="reset-admin-password"
                    type={showResetPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    required
                    value={resetPasswordValue}
                    onChange={(e) => setResetPasswordValue(e.target.value)}
                    placeholder="Min 8 chars, upper, lower, number, symbol"
                    className={`${inputClass} pr-10`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowResetPassword((v) => !v)}
                    aria-label={showResetPassword ? 'Hide password' : 'Show password'}
                    className="absolute inset-y-0 right-0 flex items-center pr-3 text-slate-400 hover:text-slate-600"
                  >
                    {showResetPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button type="button" onClick={() => setResetTarget(null)} className={btnSecondary}>
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!resetPasswordValue || isResettingPassword}
                  className={btnPrimary}
                >
                  <KeyRound className="h-4 w-4" />
                  <span>{isResettingPassword ? 'Saving...' : 'Reset Password'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
