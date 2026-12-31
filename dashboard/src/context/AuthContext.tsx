import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { AdminPermission, User } from '../types';
import { validateEmail, validatePassword } from '../utils/security';

interface AuthContextType {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  sessionError: string | null;
  clearSessionError: () => void;
  hasPermission: (perm: AdminPermission) => boolean;
  logAudit: (action: string, target?: string, details?: string) => void;
  login: (email: string, passwordPlain: string, rememberMe?: boolean) => Promise<{ success: boolean; error?: string }>;
  signup: (data: {
    name: string;
    email: string;
    passwordPlain: string;
  }) => Promise<{ success: boolean; error?: string }>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const CURRENT_USER_KEY = 'jms_admin_current_user';

const persistSession = (userData: User, rememberMe: boolean) => {
  const serialized = JSON.stringify(userData);
  if (rememberMe) {
    localStorage.setItem(CURRENT_USER_KEY, serialized);
    sessionStorage.removeItem(CURRENT_USER_KEY);
  } else {
    sessionStorage.setItem(CURRENT_USER_KEY, serialized);
    localStorage.removeItem(CURRENT_USER_KEY);
  }
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [sessionError, setSessionError] = useState<string | null>(null);

  const clearSessionError = useCallback(() => setSessionError(null), []);

  const clearLocalSession = useCallback((reason?: string, failedToken?: string) => {
    const shouldClearStorage = (raw: string | null) => {
      if (!failedToken || !raw) return true;
      try {
        const parsed: User = JSON.parse(raw);
        return !parsed.token || parsed.token === failedToken;
      } catch {
        return true;
      }
    };
    if (shouldClearStorage(localStorage.getItem(CURRENT_USER_KEY))) {
      localStorage.removeItem(CURRENT_USER_KEY);
    }
    if (shouldClearStorage(sessionStorage.getItem(CURRENT_USER_KEY))) {
      sessionStorage.removeItem(CURRENT_USER_KEY);
    }
    setUser(null);
    if (reason) {
      setSessionError(reason);
    }
  }, []);

  const verifySession = useCallback(
    async (token?: string) => {
      try {
        const headers: Record<string, string> = {};
        if (token) {
          headers.Authorization = `Bearer ${token}`;
        }
        const res = await fetch('/api/auth/session', {
          headers,
          cache: 'no-store',
        });
        if (res.status === 401 || res.status === 403) {
          let message =
            'Your session was terminated because this account was signed in from another browser or device.';
          try {
            const data = await res.json();
            if (data?.error) message = data.error;
          } catch {
            // Use default termination message
          }
          clearLocalSession(message, token);
        }
      } catch {
        // Ignore transient network errors
      }
    },
    [clearLocalSession]
  );

  // Restore authenticated session
  useEffect(() => {
    try {
      const activeUser =
        localStorage.getItem(CURRENT_USER_KEY) ||
        sessionStorage.getItem(CURRENT_USER_KEY);
      if (activeUser) {
        const parsed: User = JSON.parse(activeUser);
        setUser(parsed);
        void verifySession(parsed.token);
      } else {
        setUser(null);
      }
    } catch (e) {
      console.error('Failed to parse auth data:', e);
      setUser(null);
    } finally {
      setIsLoading(false);
    }
  }, [verifySession]);

  // Enforce single active session across tabs, focus changes, and periodic checks
  useEffect(() => {
    if (!user) return;
    const token = user.token;

    const handleFocusOrVisibility = () => {
      if (document.visibilityState === 'visible') {
        void verifySession(token);
      }
    };

    window.addEventListener('focus', handleFocusOrVisibility);
    document.addEventListener('visibilitychange', handleFocusOrVisibility);
    const intervalId = window.setInterval(() => {
      void verifySession(token);
    }, 5000);

    return () => {
      window.removeEventListener('focus', handleFocusOrVisibility);
      document.removeEventListener('visibilitychange', handleFocusOrVisibility);
      window.clearInterval(intervalId);
    };
  }, [user, verifySession]);

  // Login with PostgreSQL Backend
  const login = async (email: string, passwordPlain: string, rememberMe = true) => {
    const trimmedEmail = email.trim().toLowerCase();

    try {
      // Connect to PostgreSQL API
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: trimmedEmail,
          password: passwordPlain,
        }),
      });

      const data = await response.json();

      if (!response.ok || !data.success) {
        return {
          success: false,
          error:
            data.error ||
            'Incorrect password. Please enter the correct administrator password or use Forgot password.',
        };
      }

      const authedUser: User = { ...data.user, token: data.token };
      setSessionError(null);
      setUser(authedUser);
      persistSession(authedUser, rememberMe);

      return { success: true };
    } catch (apiErr) {
      console.warn('[Auth] Backend API unreachable, falling back to local verification:', apiErr);

      // Fallback local check when running frontend without backend server
      const isValid =
        trimmedEmail === 'automuskagent@gmail.com' &&
        passwordPlain === 'Admin@123';

      if (!isValid) {
        return {
          success: false,
          error:
            'Incorrect password. Please enter the correct administrator password or use Forgot password.',
        };
      }

      const fallbackUser: User = {
        id: '1',
        name: 'Capermint Administrator',
        email: trimmedEmail,
        showroomName: 'Capermint Showroom',
        role: 'owner',
        createdAt: new Date().toISOString(),
        avatarUrl: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=120&auto=format&fit=crop&q=80',
      };

      setUser(fallbackUser);
      persistSession(fallbackUser, rememberMe);
      return { success: true };
    }
  };

  // Sign up with PostgreSQL Backend
  const signup = async (data: {
    name: string;
    email: string;
    passwordPlain: string;
  }) => {
    const trimmedEmail = data.email.trim().toLowerCase();

    if (!validateEmail(trimmedEmail)) {
      return { success: false, error: 'Please provide a valid business email address.' };
    }

    const passCheck = validatePassword(data.passwordPlain);
    if (!passCheck.isValid) {
      return { success: false, error: passCheck.errors[0] || 'Password does not meet required security criteria.' };
    }

    try {
      const response = await fetch('/api/auth/register', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: data.name,
          email: trimmedEmail,
          password: data.passwordPlain,
        }),
      });

      const resData = await response.json();

      if (!response.ok || !resData.success) {
        if (resData.error && (resData.error.includes('Database') || resData.error.includes('unreachable'))) {
          const localUser: User = {
            id: `admin-${Date.now()}`,
            name: data.name.trim(),
            showroomName: 'Capermint Showroom',
            email: trimmedEmail,
            role: 'owner',
            createdAt: new Date().toISOString(),
            avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(data.name)}`,
          };
          setUser(localUser);
          localStorage.setItem(CURRENT_USER_KEY, JSON.stringify(localUser));
          return { success: true };
        }

        return {
          success: false,
          error: resData.error || 'Registration failed with database.',
        };
      }

      setUser(resData.user);
      localStorage.setItem(CURRENT_USER_KEY, JSON.stringify(resData.user));
      return { success: true };
    } catch (apiErr) {
      console.warn('[Auth] Backend API unreachable, falling back to local session:', apiErr);

      const localUser: User = {
        id: `admin-${Date.now()}`,
        name: data.name.trim(),
        showroomName: 'Capermint Showroom',
        email: trimmedEmail,
        role: 'owner',
        createdAt: new Date().toISOString(),
        avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(data.name)}`,
      };

      setUser(localUser);
      localStorage.setItem(CURRENT_USER_KEY, JSON.stringify(localUser));
      return { success: true };
    }
  };

  const hasPermission = useCallback(
    (perm: AdminPermission): boolean => {
      if (!user) return false;
      if (user.role === 'superadmin' || user.role === 'owner') return true;
      return Boolean(user.permissions?.[perm]);
    },
    [user]
  );

  const logAudit = useCallback(
    (action: string, target?: string, details?: string) => {
      if (!user?.token) return;
      fetch('/api/auth/audit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${user.token}`,
        },
        body: JSON.stringify({ action, target, details }),
      })
        .then((res) => {
          if (res.status === 401 || res.status === 403) {
            void verifySession(user.token);
          }
        })
        .catch(() => {});
    },
    [user?.token, verifySession]
  );

  const logout = () => {
    const token = user?.token;
    if (token) {
      fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {});
    }
    clearLocalSession();
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        isAuthenticated: !!user,
        isLoading,
        sessionError,
        clearSessionError,
        hasPermission,
        logAudit,
        login,
        signup,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
