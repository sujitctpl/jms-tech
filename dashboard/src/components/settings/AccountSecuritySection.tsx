import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Eye, EyeOff, KeyRound, ShieldCheck } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { validatePassword } from '../../utils/security';
import { Notice, NoticeState, SectionCard, SettingRow, Field, SettingsSectionProps } from './ui';
import { useReportDirty } from './useReportDirty';
import { btnPrimary, btnSecondary, inputClass } from './styles';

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
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${user?.token || ''}`,
        },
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
        <SettingRow title="Change password">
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

        {isSuperadmin && (
          <SettingRow
            title="Team administrators"
            description="Create, suspend, or manage permissions for team admin accounts."
          >
            <Link to="/admins" className={btnSecondary}>
              <ShieldCheck className="h-4 w-4 text-blue-600" />
              <span>Open Admins tab</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </SettingRow>
        )}
      </SectionCard>
    </div>
  );
};
