import React, { useCallback, useEffect, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { Edit2, KeyRound, Plus, ShieldCheck, Trash2, Users } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useConfirmDialog } from '../common/ConfirmDialog';
import { HeaderActions } from '../layout/HeaderActions';
import { PageTitle } from '../layout/PageTitle';
import { Notice, NoticeState } from '../settings/ui';

type CrudAction = 'read' | 'write' | 'update' | 'delete';

interface ModuleDefinition {
  key: string;
  label: string;
  actions: CrudAction[];
}

const JMS_MODULES: ModuleDefinition[] = [
  { key: 'dashboard', label: 'Dashboard Overview', actions: ['read'] },
  { key: 'visitors', label: 'Visitors', actions: ['read', 'write', 'update', 'delete'] },
  { key: 'visit_purpose', label: 'Visit Purpose', actions: ['read', 'update'] },
  { key: 'attendance', label: 'Employee Attendance', actions: ['read', 'write', 'update', 'delete'] },
  { key: 'peak_hours', label: 'Peak Hours', actions: ['read'] },
  { key: 'reports', label: 'Reports & Export', actions: ['read'] },
  { key: 'cameras_zones', label: 'Cameras & Floor Zones', actions: ['read', 'write', 'update', 'delete'] },
  { key: 'store_settings', label: 'Store & Tagging Settings', actions: ['read', 'update'] },
];

type ModulePermissionsState = Record<string, Partial<Record<CrudAction, boolean>>>;

interface AssignedAdminSummary {
  id: number;
  name: string;
  email: string;
}

interface AdminOption {
  id: number;
  name: string;
  email: string;
  role: string;
  is_active?: boolean;
  role_id?: number | null;
  role_name?: string | null;
}

interface RoleRecord {
  id: number;
  name: string;
  permissions: ModulePermissionsState;
  admin_count?: number;
  assigned_admins?: AssignedAdminSummary[];
  created_at: string;
  updated_at?: string;
}

const CRUD_COLUMNS: { key: CrudAction; label: string }[] = [
  { key: 'read', label: 'Read' },
  { key: 'write', label: 'Write' },
  { key: 'update', label: 'Update' },
  { key: 'delete', label: 'Delete' },
];

function countEnabledPermissions(perms: ModulePermissionsState | undefined): number {
  if (!perms) return 0;
  let count = 0;
  for (const mod of JMS_MODULES) {
    for (const act of mod.actions) {
      if (perms[mod.key]?.[act]) count += 1;
    }
  }
  return count;
}

export const RolesView: React.FC = () => {
  const { user } = useAuth();
  const { confirm } = useConfirmDialog();
  const isSuperadmin = user?.role === 'superadmin';

  const [roles, setRoles] = useState<RoleRecord[]>([]);
  const [admins, setAdmins] = useState<AdminOption[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [notice, setNotice] = useState<NoticeState>(null);

  // Form state (null = new role, number = editing existing role ID)
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingRoleId, setEditingRoleId] = useState<number | null>(null);
  const [roleName, setRoleName] = useState('');
  const [modulePerms, setModulePerms] = useState<ModulePermissionsState>({});
  const [selectedAdminIds, setSelectedAdminIds] = useState<number[]>([]);
  const [isSaving, setIsSaving] = useState(false);

  const loadRoles = useCallback(async () => {
    if (!isSuperadmin || !user?.token) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    try {
      const [roleRes, admRes] = await Promise.all([
        fetch('/api/auth/roles', { headers: { Authorization: `Bearer ${user.token}` } }),
        fetch('/api/auth/admins', { headers: { Authorization: `Bearer ${user.token}` } }),
      ]);
      const data = await roleRes.json();
      if (roleRes.ok && data.success) {
        const list: RoleRecord[] = data.roles || [];
        setRoles(list);
        if (list.length === 0) {
          setIsFormOpen(true);
        }
      } else {
        setNotice({ tone: 'error', text: data.error || 'Failed to load roles.' });
      }
      const admData = await admRes.json();
      if (admRes.ok && admData.success) {
        setAdmins((admData.admins || []).filter((a: AdminOption) => a.role !== 'superadmin'));
      }
    } catch {
      setNotice({ tone: 'error', text: 'Unable to reach authentication server.' });
    } finally {
      setIsLoading(false);
    }
  }, [isSuperadmin, user?.token]);

  useEffect(() => {
    void loadRoles();
  }, [loadRoles]);

  if (!isSuperadmin) {
    return <Navigate to="/dashboard" replace />;
  }

  const startCreateRole = () => {
    setEditingRoleId(null);
    setRoleName('');
    setModulePerms({});
    setSelectedAdminIds([]);
    setNotice(null);
    setIsFormOpen(true);
  };

  const startEditRole = (role: RoleRecord) => {
    setEditingRoleId(role.id);
    setRoleName(role.name);
    setModulePerms(role.permissions || {});
    setSelectedAdminIds((role.assigned_admins || []).map((a) => a.id));
    setNotice(null);
    setIsFormOpen(true);
  };

  const handleCancelForm = () => {
    setEditingRoleId(null);
    setRoleName('');
    setModulePerms({});
    setSelectedAdminIds([]);
    setIsFormOpen(false);
  };

  const toggleAdminSelection = (adminId: number) => {
    setSelectedAdminIds((prev) =>
      prev.includes(adminId) ? prev.filter((id) => id !== adminId) : [...prev, adminId]
    );
  };

  const handleSelectAll = () => {
    const next: ModulePermissionsState = {};
    for (const mod of JMS_MODULES) {
      next[mod.key] = {};
      for (const act of mod.actions) {
        next[mod.key][act] = true;
      }
    }
    setModulePerms(next);
  };

  const handleClearAll = () => {
    setModulePerms({});
  };

  const isRowAllChecked = (mod: ModuleDefinition): boolean =>
    mod.actions.every((act) => Boolean(modulePerms[mod.key]?.[act]));

  const handleToggleRowAll = (mod: ModuleDefinition) => {
    const allChecked = isRowAllChecked(mod);
    setModulePerms((prev) => {
      const nextRow: Partial<Record<CrudAction, boolean>> = {};
      for (const act of mod.actions) {
        nextRow[act] = !allChecked;
      }
      return { ...prev, [mod.key]: nextRow };
    });
  };

  const handleToggleCell = (modKey: string, act: CrudAction) => {
    setModulePerms((prev) => {
      const currentRow = prev[modKey] || {};
      return {
        ...prev,
        [modKey]: {
          ...currentRow,
          [act]: !currentRow[act],
        },
      };
    });
  };

  const handleSaveRole = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    const trimmed = roleName.trim();
    if (!trimmed) {
      setNotice({ tone: 'error', text: 'Role name is required.' });
      return;
    }

    setIsSaving(true);
    try {
      const isEdit = editingRoleId !== null;
      const url = isEdit ? `/api/auth/roles/${editingRoleId}` : '/api/auth/roles';
      const res = await fetch(url, {
        method: isEdit ? 'PATCH' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${user?.token || ''}`,
        },
        body: JSON.stringify({
          name: trimmed,
          permissions: modulePerms,
          admin_ids: selectedAdminIds,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setNotice({ tone: 'error', text: data.error || 'Failed to save role.' });
        return;
      }
      setNotice({
        tone: 'success',
        text: isEdit ? `Updated role "${trimmed}".` : `Created role "${trimmed}".`,
      });
      setIsFormOpen(false);
      setEditingRoleId(null);
      setRoleName('');
      setModulePerms({});
      setSelectedAdminIds([]);
      void loadRoles();
    } catch {
      setNotice({ tone: 'error', text: 'Unable to reach authentication server.' });
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteRole = async (role: RoleRecord) => {
    const ok = await confirm({
      title: 'Delete Role',
      message: `Delete the role "${role.name}"? Any admins assigned to this role will be unassigned.`,
      confirmLabel: 'Delete Role',
      cancelLabel: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;

    setNotice(null);
    try {
      const res = await fetch(`/api/auth/roles/${role.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${user?.token || ''}` },
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setNotice({ tone: 'error', text: data.error || 'Failed to delete role.' });
        return;
      }
      if (editingRoleId === role.id) {
        handleCancelForm();
      }
      setNotice({ tone: 'success', text: `Deleted role "${role.name}".` });
      void loadRoles();
    } catch {
      setNotice({ tone: 'error', text: 'Unable to reach authentication server.' });
    }
  };

  return (
    <div className="w-full space-y-4 pb-6">
      <header className="page-header flex items-center justify-between gap-3">
        <PageTitle
          icon={KeyRound}
          title="Roles & Responsibility"
          subtitle={`${roles.length} role${roles.length === 1 ? '' : 's'} configured`}
        />
        <HeaderActions className="hidden lg:flex" />
      </header>

      {notice && <Notice notice={notice} onDismiss={() => setNotice(null)} />}

      {/* Existing Roles List */}
      {!isFormOpen && (
        <section className="rounded-2xl border border-slate-200 bg-white shadow-2xs overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4 sm:px-6">
            <div>
              <h2 className="font-['Outfit'] text-base font-semibold text-slate-900">Saved Roles</h2>
              <p className="text-xs text-slate-500">
                Define reusable permission profiles and assign them to administrators.
              </p>
            </div>
            <button
              type="button"
              onClick={startCreateRole}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 transition-colors"
            >
              <Plus className="h-4 w-4" />
              <span>New Role</span>
            </button>
          </div>

          {isLoading ? (
            <div className="p-8 text-center text-xs text-slate-500">Loading roles...</div>
          ) : roles.length === 0 ? (
            <div className="p-10 text-center">
              <ShieldCheck className="mx-auto h-8 w-8 text-slate-300" />
              <p className="mt-2 text-sm font-medium text-slate-700">No roles created yet</p>
              <p className="mt-0.5 text-xs text-slate-500">Create a role to configure module permissions.</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-100 bg-slate-50/70 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    <th className="py-3 pl-5 pr-3 sm:pl-6">Role Name</th>
                    <th className="py-3 px-3">Permissions Enabled</th>
                    <th className="py-3 px-3">Assigned Admins</th>
                    <th className="py-3 pl-3 pr-5 sm:pr-6 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {roles.map((role) => {
                    const enabledCount = countEnabledPermissions(role.permissions);
                    return (
                      <tr key={role.id} className="hover:bg-slate-50/70 transition-colors">
                        <td className="py-3.5 pl-5 pr-3 sm:pl-6 font-semibold text-slate-900">
                          {role.name}
                        </td>
                        <td className="py-3.5 px-3">
                          <span className="inline-flex items-center rounded-full bg-blue-50 border border-blue-200 px-2.5 py-0.5 text-xs font-medium text-blue-700">
                            {enabledCount} permission{enabledCount === 1 ? '' : 's'}
                          </span>
                        </td>
                        <td className="py-3.5 px-3 text-xs text-slate-600">
                          {role.assigned_admins && role.assigned_admins.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {role.assigned_admins.map((a) => (
                                <span
                                  key={a.id}
                                  className="inline-flex items-center rounded-md bg-slate-100 border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                                >
                                  {a.name}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="inline-flex items-center gap-1.5 text-slate-400">
                              <Users className="h-3.5 w-3.5" />
                              Unassigned
                            </span>
                          )}
                        </td>
                        <td className="py-3.5 pl-3 pr-5 sm:pr-6 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => startEditRole(role)}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                            >
                              <Edit2 className="h-3.5 w-3.5" />
                              <span>Edit</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDeleteRole(role)}
                              title="Delete role"
                              className="rounded-lg p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600 transition-colors"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Role & Module Permissions Form Card (Reference Pattern) */}
      {isFormOpen && (
        <form
          onSubmit={handleSaveRole}
          className="rounded-2xl border border-slate-200 bg-white p-6 sm:p-7 shadow-2xs space-y-6"
        >
          {/* Role Name Input */}
          <div>
            <label htmlFor="role-name-input" className="block text-sm font-medium text-slate-800 mb-1.5">
              Role Name <span className="text-red-500">*</span>
            </label>
            <input
              id="role-name-input"
              type="text"
              required
              value={roleName}
              onChange={(e) => setRoleName(e.target.value)}
              placeholder="Enter role name"
              className="w-full sm:w-[40%] rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
            />
          </div>

          {/* Module Permissions Header & Bulk Controls */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900">Module Permissions</h2>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleSelectAll}
                  className="rounded-lg border border-blue-500 bg-white px-3 py-1.5 text-xs font-semibold text-blue-600 hover:bg-blue-50 transition-colors"
                >
                  Select All
                </button>
                <button
                  type="button"
                  onClick={handleClearAll}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors"
                >
                  Clear All
                </button>
              </div>
            </div>

            {/* Bordered 6-Column Matrix Table */}
            <div className="overflow-x-auto rounded-lg border border-slate-200">
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="bg-slate-50/80 border-b border-slate-200 text-xs font-semibold text-slate-700">
                    <th className="w-[46%] px-4 py-3 text-left border-r border-slate-200">Module</th>
                    <th className="px-3 py-3 text-center border-r border-slate-200">All</th>
                    {CRUD_COLUMNS.map((col, idx) => (
                      <th
                        key={col.key}
                        className={`px-3 py-3 text-center ${
                          idx < CRUD_COLUMNS.length - 1 ? 'border-r border-slate-200' : ''
                        }`}
                      >
                        {col.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {JMS_MODULES.map((mod) => {
                    const rowAllChecked = isRowAllChecked(mod);
                    return (
                      <tr key={mod.key} className="hover:bg-slate-50/50 transition-colors">
                        <td className="px-4 py-3 text-slate-800 font-medium border-r border-slate-200">
                          {mod.label}
                        </td>
                        <td className="px-3 py-3 text-center border-r border-slate-200">
                          <input
                            type="checkbox"
                            checked={rowAllChecked}
                            onChange={() => handleToggleRowAll(mod)}
                            aria-label={`Select all permissions for ${mod.label}`}
                            className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer align-middle"
                          />
                        </td>
                        {CRUD_COLUMNS.map((col, idx) => {
                          const supported = mod.actions.includes(col.key);
                          const cellBorder = idx < CRUD_COLUMNS.length - 1 ? 'border-r border-slate-200' : '';
                          return (
                            <td key={col.key} className={`px-3 py-3 text-center ${cellBorder}`}>
                              {supported ? (
                                <input
                                  type="checkbox"
                                  checked={Boolean(modulePerms[mod.key]?.[col.key])}
                                  onChange={() => handleToggleCell(mod.key, col.key)}
                                  aria-label={`${mod.label} ${col.label}`}
                                  className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer align-middle"
                                />
                              ) : (
                                <span className="text-slate-400 select-none">–</span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Assign to Administrators */}
          <div className="space-y-2.5">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Assign to Administrators</h2>
              <p className="text-xs text-slate-500">
                Select which admin accounts should receive these permissions when you save.
              </p>
            </div>
            {admins.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-4 py-3 text-xs text-slate-500">
                No admin accounts yet. Create an admin in the <span className="font-semibold text-slate-700">Admins</span> tab first, or save this role now and assign it later.
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {admins.map((adm) => {
                  const checked = selectedAdminIds.includes(adm.id);
                  const otherRole =
                    adm.role_name && adm.role_id !== editingRoleId ? adm.role_name : null;
                  return (
                    <label
                      key={adm.id}
                      className={`flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs cursor-pointer transition-colors ${
                        checked
                          ? 'border-blue-300 bg-blue-50/70 text-blue-950'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleAdminSelection(adm.id)}
                        className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold truncate">{adm.name}</div>
                        <div className="text-[11px] text-slate-500 truncate">{adm.email}</div>
                        {otherRole && (
                          <div className="mt-0.5 text-[10px] font-medium text-amber-700">
                            Currently: {otherRole}
                          </div>
                        )}
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          {/* Form Footer Actions */}
          <div className="flex items-center justify-end gap-2.5 pt-2">
            {roles.length > 0 && (
              <button
                type="button"
                onClick={handleCancelForm}
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors"
              >
                Cancel
              </button>
            )}
            <button
              type="submit"
              disabled={!roleName.trim() || isSaving}
              className="rounded-lg bg-slate-900 px-5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {isSaving ? 'Saving...' : 'Save'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
