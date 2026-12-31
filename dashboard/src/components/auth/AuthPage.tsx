import React, { useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import { validateEmail, validatePassword } from '../../utils/security';
import {
  Eye,
  EyeOff,
  Lock,
  Mail,
  ShieldCheck,
  AlertCircle,
  ArrowRight,
  CheckCircle2,
} from 'lucide-react';

export const AuthPage: React.FC = () => {
  const { login, sessionError, clearSessionError } = useAuth();

  // Sign In fields
  const [signInEmail, setSignInEmail] = useState('');
  const [signInPassword, setSignInPassword] = useState('');
  const [showSignInPassword, setShowSignInPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [inputsUnlocked, setInputsUnlocked] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Forgot Password modal
  const [showForgotModal, setShowForgotModal] = useState(false);
  const [forgotStep, setForgotStep] = useState<'email' | 'reset' | 'done'>('email');
  const [forgotEmail, setForgotEmail] = useState('');
  const [resetCode, setResetCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [forgotError, setForgotError] = useState<string | null>(null);
  const [forgotLoading, setForgotLoading] = useState(false);

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setSignInError(null);
    clearSessionError();

    if (!signInEmail) {
      setSignInError('Please enter your Capermint admin email.');
      return;
    }
    if (!validateEmail(signInEmail)) {
      setSignInError('Please enter a valid email format (e.g. admin@example.com).');
      return;
    }
    if (!signInPassword) {
      setSignInError('Please enter your password.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await login(signInEmail, signInPassword, rememberMe);
      if (!res.success) {
        const msg =
          res.error ||
          'Incorrect email or password. Please verify your credentials and try again.';
        setSignInError(msg);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const resetForgotModal = () => {
    setShowForgotModal(false);
    setForgotStep('email');
    setForgotEmail('');
    setResetCode('');
    setNewPassword('');
    setConfirmNewPassword('');
    setForgotError(null);
    setForgotLoading(false);
  };

  const handleSendResetCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setForgotError(null);

    if (!validateEmail(forgotEmail)) {
      setForgotError('Please enter a valid admin email address.');
      return;
    }

    setForgotLoading(true);
    try {
      const response = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: forgotEmail.trim().toLowerCase() }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) {
        setForgotError(data.error || 'Failed to send reset code.');
      } else {
        setForgotStep('reset');
      }
    } catch {
      setForgotError('Unable to reach the authentication server. Please try again.');
    } finally {
      setForgotLoading(false);
    }
  };

  const handleConfirmResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setForgotError(null);

    if (!resetCode.trim()) {
      setForgotError('Please enter the 6-digit verification code sent to your email.');
      return;
    }

    const passCheck = validatePassword(newPassword);
    if (!passCheck.isValid) {
      setForgotError(passCheck.errors[0] || 'Password does not meet security requirements.');
      return;
    }

    if (newPassword !== confirmNewPassword) {
      setForgotError('Passwords do not match.');
      return;
    }

    setForgotLoading(true);
    try {
      const response = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: forgotEmail.trim().toLowerCase(),
          code: resetCode.trim(),
          newPassword,
        }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) {
        setForgotError(data.error || 'Failed to reset password.');
      } else {
        setForgotStep('done');
      }
    } catch {
      setForgotError('Unable to reach the authentication server. Please try again.');
    } finally {
      setForgotLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-950 to-slate-900 flex flex-col justify-center items-center p-4 sm:p-6 lg:p-8 relative overflow-hidden">
      {/* Decorative Brand Accent Gradients */}
      <div className="absolute top-0 -left-20 w-96 h-96 bg-blue-600/20 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute bottom-0 -right-20 w-96 h-96 bg-red-600/15 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute top-1/2 left-1/3 w-80 h-80 bg-amber-500/10 rounded-full blur-3xl pointer-events-none" />

      {/* Main Container */}
      <div className="w-full max-w-4xl bg-white rounded-2xl shadow-2xl border border-slate-100 overflow-hidden grid grid-cols-1 lg:grid-cols-12 relative z-10">
        {/* Left Side: Capermint Brand Showcase */}
        <div className="lg:col-span-5 bg-gradient-to-br from-blue-900 via-slate-900 to-navy-950 p-8 sm:p-10 text-white flex flex-col justify-between relative border-b lg:border-b-0 lg:border-r border-blue-900/50">
          <div>
            {/* Logo Badge */}
            <div className="flex items-center gap-3 mb-8">
              <div className="w-11 h-11 rounded-xl bg-gradient-to-tr from-blue-600 via-sky-500 to-indigo-600 flex items-center justify-center shadow-lg shadow-blue-500/30">
                <span className="font-extrabold text-white text-xl tracking-wider">CP</span>
              </div>
              <div>
                <h1 className="font-bold text-lg leading-tight text-white font-['Outfit']">
                  Capermint Intelligence
                </h1>
                <p className="text-xs text-blue-200 font-medium tracking-wide">Capermint Proprietary Analytics</p>
              </div>
            </div>

            {/* Value Highlights */}
            <div className="space-y-4 my-8">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-sky-400 flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-sky-400" />
                Capermint Two-Wheeler Analytics
              </h2>
              <ul className="space-y-3 text-xs text-slate-300">
                <li className="flex items-start gap-2.5">
                  <div className="w-5 h-5 rounded-full bg-blue-500/20 text-blue-400 flex items-center justify-center shrink-0 mt-0.5">
                    ✓
                  </div>
                  <span>Real-time visitor footfall & AI visitor tracking</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <div className="w-5 h-5 rounded-full bg-blue-500/20 text-blue-400 flex items-center justify-center shrink-0 mt-0.5">
                    ✓
                  </div>
                  <span>Interactive hourly footfall distribution & peak hour zones</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <div className="w-5 h-5 rounded-full bg-blue-500/20 text-blue-400 flex items-center justify-center shrink-0 mt-0.5">
                    ✓
                  </div>
                  <span>1-Click visit purpose tagging (Test Ride, Booking, Service)</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <div className="w-5 h-5 rounded-full bg-blue-500/20 text-blue-400 flex items-center justify-center shrink-0 mt-0.5">
                    ✓
                  </div>
                  <span>Today Average duration with previous week & month comparison</span>
                </li>
              </ul>
            </div>
          </div>
        </div>

        {/* Right Side: Authentication Form */}
        <div className="lg:col-span-7 p-8 sm:p-10 flex flex-col justify-center">
          {/* Header Tab */}
          <div className="flex border-b border-slate-200 mb-6">
            <div className="pb-3 font-semibold text-sm text-blue-600 relative">
              Admin Sign In
              <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-600 rounded-full" />
            </div>
          </div>

          {/* ==================== ADMIN SIGN IN ==================== */}
          <form onSubmit={handleSignIn} autoComplete="off" className="space-y-4">
              <div>
                <h3 className="text-xl font-bold text-slate-900 font-['Outfit']">Admin Portal</h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Sign in with Capermint administrator credentials to access the intelligence dashboard.
                </p>
              </div>

              {(signInError || sessionError) && (
                <div className="p-3.5 bg-red-50/95 border border-red-300 rounded-xl text-red-900 text-xs shadow-2xs animate-fadeIn flex items-start gap-2.5">
                  <AlertCircle className="w-4 h-4 shrink-0 text-red-600 mt-0.5" />
                  <p className="text-red-800 leading-relaxed">{signInError || sessionError}</p>
                </div>
              )}

              {/* Email */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Admin Email Address</label>
                <div className="relative">
                  <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
                    <Mail className="w-4 h-4" />
                  </div>
                  <input
                    type="email"
                    name="admin-email"
                    autoComplete="off"
                    readOnly={!inputsUnlocked}
                    onFocus={() => setInputsUnlocked(true)}
                    onPointerDown={() => setInputsUnlocked(true)}
                    value={signInEmail}
                    onChange={(e) => {
                      setSignInEmail(e.target.value);
                      if (signInError) setSignInError(null);
                      if (sessionError) clearSessionError();
                    }}
                    placeholder="Enter your email"
                    className={`w-full pl-9 pr-3 py-2.5 text-sm rounded-xl outline-none transition ${
                      signInError
                        ? 'bg-red-50/40 border-2 border-red-400 focus:border-red-500 shadow-2xs'
                        : 'bg-slate-50 border border-slate-300 hover:border-slate-400 focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100'
                    }`}
                  />
                </div>
              </div>

              {/* Password */}
              <div>
                <div className="flex justify-between items-center mb-1">
                  <label className="block text-xs font-semibold text-slate-700">Password</label>
                  <button
                    type="button"
                    onClick={() => {
                      setForgotEmail(signInEmail);
                      setForgotError(null);
                      setForgotStep('email');
                      setShowForgotModal(true);
                    }}
                    className="text-xs text-blue-600 hover:text-blue-800 font-medium"
                  >
                    Forgot password?
                  </button>
                </div>
                <div className="relative">
                  <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
                    <Lock className="w-4 h-4" />
                  </div>
                  <input
                    type={showSignInPassword ? 'text' : 'password'}
                    name="admin-password"
                    autoComplete="new-password"
                    readOnly={!inputsUnlocked}
                    onFocus={() => setInputsUnlocked(true)}
                    onPointerDown={() => setInputsUnlocked(true)}
                    value={signInPassword}
                    onChange={(e) => {
                      setSignInPassword(e.target.value);
                      if (signInError) setSignInError(null);
                      if (sessionError) clearSessionError();
                    }}
                    placeholder="Enter your password"
                    className={`w-full pl-9 pr-10 py-2.5 text-sm rounded-xl outline-none transition ${
                      signInError
                        ? 'bg-red-50/40 border-2 border-red-400 focus:border-red-500 shadow-2xs'
                        : 'bg-slate-50 border border-slate-300 hover:border-slate-400 focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100'
                    }`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowSignInPassword(!showSignInPassword)}
                    className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400 hover:text-slate-600"
                  >
                    {showSignInPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {/* Remember Me */}
              <div className="flex items-center">
                <input
                  id="remember-me"
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  className="w-4 h-4 text-blue-600 border-slate-300 rounded focus:ring-blue-500"
                />
                <label htmlFor="remember-me" className="ml-2 text-xs text-slate-600 select-none">
                  Remember admin session on this terminal
                </label>
              </div>

              {/* Submit Button with improved border */}
              <button
                type="submit"
                disabled={isSubmitting || !signInEmail.trim() || !signInPassword}
                className="w-full py-2.5 px-4 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-sm font-semibold border-2 border-blue-700 shadow-md shadow-blue-500/25 hover:shadow-lg hover:shadow-blue-500/30 active:scale-[0.99] flex items-center justify-center gap-2 transition disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isSubmitting ? (
                  <span className="inline-block w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                ) : (
                  <>
                    <span>Sign In as Admin</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>
            </form>
        </div>
      </div>

      {/* Forgot Password Modal */}
      {showForgotModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200">
            <h4 className="text-lg font-bold text-slate-900 font-['Outfit']">Admin Password Recovery</h4>
            <p className="text-xs text-slate-500 mt-1">
              {forgotStep === 'email' &&
                'Superadmin only: enter your superadmin email address to receive a 6-digit verification code. Regular admins must contact their superadmin to reset their password.'}
              {forgotStep === 'reset' &&
                `Enter the 6-digit code sent to ${forgotEmail} and choose a new password.`}
              {forgotStep === 'done' && 'Your administrator password has been updated.'}
            </p>

            {forgotError && (
              <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-xl text-red-700 text-xs flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                <span>{forgotError}</span>
              </div>
            )}

            {forgotStep === 'done' ? (
              <div className="my-5 p-4 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-800">
                <div className="flex items-center gap-2 font-semibold mb-1">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                  <span>Password Reset Complete</span>
                </div>
                <p>You can now sign in with your new administrator password.</p>
                <button
                  type="button"
                  onClick={resetForgotModal}
                  className="mt-3 w-full py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-xl text-xs border border-emerald-700 shadow-xs transition"
                >
                  Return to Sign In
                </button>
              </div>
            ) : forgotStep === 'reset' ? (
              <form onSubmit={handleConfirmResetPassword} autoComplete="off" className="my-4 space-y-3">
                <div>
                  <label htmlFor="forgot-reset-code" className="block text-xs font-semibold text-slate-700 mb-1">6-Digit Verification Code</label>
                  <input
                    id="forgot-reset-code"
                    name="otp-verification-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={resetCode}
                    onChange={(e) => setResetCode(e.target.value)}
                    placeholder="123456"
                    className="w-full px-3 py-2 text-sm font-mono tracking-widest border border-slate-300 rounded-xl focus:border-blue-600 outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="forgot-new-password" className="block text-xs font-semibold text-slate-700 mb-1">New Password</label>
                  <input
                    id="forgot-new-password"
                    name="new-password"
                    type="password"
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Min 8 chars, upper, lower, number, symbol"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-xl focus:border-blue-600 outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="forgot-confirm-password" className="block text-xs font-semibold text-slate-700 mb-1">Confirm New Password</label>
                  <input
                    id="forgot-confirm-password"
                    name="confirm-new-password"
                    type="password"
                    autoComplete="new-password"
                    value={confirmNewPassword}
                    onChange={(e) => setConfirmNewPassword(e.target.value)}
                    placeholder="Re-enter new password"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-xl focus:border-blue-600 outline-none"
                  />
                </div>
                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    onClick={resetForgotModal}
                    className="flex-1 py-2 border border-slate-300 text-slate-700 font-semibold rounded-xl text-xs hover:bg-slate-50 transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={forgotLoading || !resetCode.trim() || !newPassword || !confirmNewPassword}
                    className="flex-1 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-xl text-xs border border-blue-700 shadow-xs transition disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {forgotLoading ? 'Updating...' : 'Reset Password'}
                  </button>
                </div>
              </form>
            ) : (
              <form onSubmit={handleSendResetCode} className="my-4 space-y-3">
                <input
                  type="email"
                  value={forgotEmail}
                  onChange={(e) => setForgotEmail(e.target.value)}
                  placeholder="Enter your email"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-xl focus:border-blue-600 outline-none"
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={resetForgotModal}
                    className="flex-1 py-2 border border-slate-300 text-slate-700 font-semibold rounded-xl text-xs hover:bg-slate-50 transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={forgotLoading || !forgotEmail.trim()}
                    className="flex-1 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-xl text-xs border border-blue-700 shadow-xs transition disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {forgotLoading ? 'Sending...' : 'Send Reset Code'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
