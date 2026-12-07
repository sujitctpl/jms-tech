import React, { useState, useEffect, useMemo } from 'react';
import { X, Settings, Loader2, AlertCircle, Camera, Building2, Briefcase, User } from 'lucide-react';
import { useShowroom } from '../../context/ShowroomContext';
import { Employee } from '../../types';

interface EditEmployeeModalProps {
  employee: Employee | null;
  onClose: () => void;
  onSaved?: (employeeName: string) => void;
  onOpenAddPhotos?: (employeeId: string) => void;
}

const DEFAULT_DEPARTMENTS = [
  'Sales',
  'Service',
  'Customer Relations',
  'Finance & Insurance',
  'Accessories & Spares',
];

export const EditEmployeeModal: React.FC<EditEmployeeModalProps> = ({
  employee,
  onClose,
  onSaved,
  onOpenAddPhotos,
}) => {
  const { updateEmployee, departments: configuredDepartments } = useShowroom();

  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [department, setDepartment] = useState('Sales');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const departmentOptions = useMemo(() => {
    const set = new Set<string>(DEFAULT_DEPARTMENTS);
    for (const d of configuredDepartments || []) {
      if (d.name) set.add(d.name);
    }
    if (employee?.department) set.add(employee.department);
    return Array.from(set);
  }, [configuredDepartments, employee?.department]);

  useEffect(() => {
    if (!employee) return;
    setName(employee.name || '');
    setRole(employee.role || '');
    setDepartment(employee.department || 'Sales');
    setError(null);
  }, [employee]);

  useEffect(() => {
    if (!employee) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSaving) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [employee, isSaving, onClose]);

  if (!employee) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving) return;

    const trimmedName = name.trim();
    const trimmedRole = role.trim();
    const trimmedDept = department.trim();

    if (!trimmedName) {
      setError('Employee name is required.');
      return;
    }
    if (!trimmedRole) {
      setError('Role / designation is required.');
      return;
    }

    setIsSaving(true);
    setError(null);
    const result = await updateEmployee(employee.id, {
      name: trimmedName,
      role: trimmedRole,
      department: trimmedDept || 'Sales',
    });
    setIsSaving(false);

    if (!result.ok) {
      setError(result.error || 'Could not update employee details.');
      return;
    }

    onSaved?.(trimmedName);
    onClose();
  };

  return (
    <div
      className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fadeIn"
      onClick={() => { if (!isSaving) onClose(); }}
    >
      <div
        className="bg-white rounded-2xl max-w-md w-full shadow-2xl border border-slate-200 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-employee-title"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/70">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-blue-50 text-blue-600 border border-blue-200/70">
              <Settings className="w-4 h-4" />
            </div>
            <div>
              <h3 id="edit-employee-title" className="font-bold text-slate-900 text-sm font-['Outfit']">
                Employee Settings
              </h3>
              <p className="text-[11px] text-slate-500 font-mono">
                ID: {employee.id.toUpperCase()}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            aria-label="Close"
            className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          {/* Employee Avatar + Quick Photo Action */}
          <div className="flex items-center justify-between gap-3 p-3 rounded-xl bg-slate-50 border border-slate-200/80">
            <div className="flex items-center gap-3 min-w-0">
              {employee.avatarUrl && !employee.avatarUrl.includes('unsplash.com') ? (
                <img
                  src={employee.avatarUrl}
                  alt={employee.name}
                  className="w-11 h-11 rounded-full object-cover border border-slate-200 shrink-0"
                />
              ) : (
                <div className="w-11 h-11 rounded-full bg-slate-200 flex items-center justify-center text-slate-600 font-bold text-sm shrink-0">
                  {employee.name ? employee.name.charAt(0).toUpperCase() : <User className="w-5 h-5" />}
                </div>
              )}
              <div className="min-w-0">
                <p className="text-xs font-bold text-slate-900 truncate">{employee.name}</p>
                <p className="text-[11px] text-slate-500">
                  {employee.facePhotosCount && employee.facePhotosCount > 0
                    ? `${employee.facePhotosCount} biometric ${employee.facePhotosCount === 1 ? 'photo' : 'photos'} enrolled`
                    : 'No biometric photos enrolled'}
                </p>
              </div>
            </div>
            {onOpenAddPhotos && (
              <button
                type="button"
                onClick={() => {
                  const id = employee.id;
                  onClose();
                  onOpenAddPhotos(id);
                }}
                className="px-2.5 py-1.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 text-[11px] font-bold flex items-center gap-1 transition shrink-0"
              >
                <Camera className="w-3.5 h-3.5" />
                <span>Photos</span>
              </button>
            )}
          </div>

          <div>
            <label htmlFor="edit-emp-name" className="text-[11px] font-bold uppercase tracking-wider text-slate-600 block mb-1.5">
              Full Name
            </label>
            <input
              id="edit-emp-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={100}
              required
              placeholder="e.g. Rahul Sharma"
              className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none font-semibold text-slate-800 transition"
            />
          </div>

          <div>
            <label htmlFor="edit-emp-role" className="text-[11px] font-bold uppercase tracking-wider text-slate-600 flex items-center gap-1.5 mb-1.5">
              <Briefcase className="w-3.5 h-3.5 text-slate-400" />
              <span>Role / Designation</span>
            </label>
            <input
              id="edit-emp-role"
              type="text"
              value={role}
              onChange={(e) => setRole(e.target.value)}
              maxLength={100}
              required
              placeholder="e.g. Senior Sales Executive"
              className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none font-semibold text-slate-800 transition"
            />
          </div>

          <div>
            <label htmlFor="edit-emp-dept" className="text-[11px] font-bold uppercase tracking-wider text-slate-600 flex items-center gap-1.5 mb-1.5">
              <Building2 className="w-3.5 h-3.5 text-slate-400" />
              <span>Department</span>
            </label>
            <select
              id="edit-emp-dept"
              value={department}
              onChange={(e) => setDepartment(e.target.value)}
              className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 outline-none font-semibold text-slate-800 transition cursor-pointer"
            >
              {departmentOptions.map((dept) => (
                <option key={dept} value={dept}>
                  {dept}
                </option>
              ))}
            </select>
          </div>

          {error && (
            <div className="flex items-start gap-2 text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex items-center gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              disabled={isSaving}
              className="flex-1 py-2 border border-slate-200 text-slate-600 font-semibold rounded-xl text-xs hover:bg-slate-50 disabled:opacity-60 transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSaving}
              className="flex-1 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-semibold rounded-xl text-xs shadow-xs flex items-center justify-center gap-1.5 transition"
            >
              {isSaving ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Saving...</span>
                </>
              ) : (
                <span>Save Changes</span>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
