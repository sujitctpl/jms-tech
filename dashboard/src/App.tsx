import React, { useEffect, useState } from 'react';
import { Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ShowroomProvider } from './context/ShowroomContext';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { ConfirmDialogProvider } from './components/common/ConfirmDialog';
import { AuthPage } from './components/auth/AuthPage';
import { Sidebar, ActiveTab } from './components/layout/Sidebar';
import { Navbar } from './components/layout/Navbar';
import { OverviewView } from './components/dashboard/OverviewView';
import { VisitorsView } from './components/visitors/VisitorsView';
import { AttendanceView } from './components/attendance/AttendanceView';
import { PeakHoursView } from './components/peak-hours/PeakHoursView';
import { VisitPurposeView } from './components/visit-purpose/VisitPurposeView';
import { ReportsView } from './components/reports/ReportsView';
import { AdminsView } from './components/admins/AdminsView';
import { RolesView } from './components/roles/RolesView';
import { SettingsView } from './components/settings/SettingsView';
import { TagVisitorModal } from './components/modals/TagVisitorModal';
import { QuickAddVisitorModal } from './components/modals/QuickAddVisitorModal';
import { VisitorRecord } from './types';

const VALID_TABS: ActiveTab[] = [
  'dashboard',
  'visitors',
  'attendance',
  'peak-hours',
  'visit-purpose',
  'reports',
  'admins',
  'roles',
  'settings',
];

const DashboardContent: React.FC = () => {
  const { isAuthenticated, isLoading } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const pathTab = location.pathname.replace(/^\//, '').split('/')[0] as ActiveTab;
  const activeTab: ActiveTab = VALID_TABS.includes(pathTab) ? pathTab : 'dashboard';
  const setActiveTab = (tab: ActiveTab, query?: string) => {
    navigate({ pathname: `/${tab}`, search: query ? `?${query}` : '' });
  };

  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  }, [location.pathname]);
  const [isMobileOpen, setIsMobileOpen] = useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);

  // Modals state
  const [selectedVisitorForTag, setSelectedVisitorForTag] = useState<VisitorRecord | null>(null);
  const [isQuickAddOpen, setIsQuickAddOpen] = useState(false);

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-900 flex flex-col items-center justify-center text-white">
        <div className="w-12 h-12 rounded-xl bg-gradient-to-tr from-blue-600 via-sky-500 to-indigo-600 flex items-center justify-center shadow-lg shadow-blue-500/30 mb-4 animate-pulse">
          <span className="font-extrabold text-white text-xl">CP</span>
        </div>
        <div className="inline-block w-6 h-6 border-2 border-blue-500 border-t-transparent rounded-full animate-spin mb-2" />
        <p className="text-xs text-slate-400 font-medium">Initializing Capermint Showroom Intelligence...</p>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <Routes>
        <Route path="/login" element={<AuthPage />} />
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    );
  }

  return (
    <ShowroomProvider>
      <div className="min-h-screen bg-slate-50 flex flex-col lg:flex-row text-slate-800">
      {/* Sidebar Navigation */}
      <Sidebar
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        isMobileOpen={isMobileOpen}
        setIsMobileOpen={setIsMobileOpen}
        isCollapsed={isSidebarCollapsed}
        onToggleCollapse={() => setIsSidebarCollapsed((prev) => !prev)}
      />

      {/* Main Content Area (Offset by sidebar width on desktop) */}
      <div className={`flex-1 flex flex-col min-w-0 transition-[padding] duration-300 ease-in-out ${isSidebarCollapsed ? 'lg:pl-16' : 'lg:pl-56'}`}>
        <Navbar
          onToggleMobileSidebar={() => setIsMobileOpen(true)}
          onNavigateTab={(tab) => setActiveTab(tab)}
        />

        <main className="flex-1 p-3 sm:p-4 lg:p-5 w-full">
          <Routes>
            <Route path="/login" element={<Navigate to={{ pathname: '/dashboard', search: location.search }} replace />} />
            <Route path="/" element={<Navigate to={{ pathname: '/dashboard', search: location.search }} replace />} />
            <Route path="/overview" element={<Navigate to={{ pathname: '/dashboard', search: location.search }} replace />} />
            <Route
              path="/dashboard"
              element={
                <OverviewView
                  onNavigateTab={(tab, query) => setActiveTab(tab, query)}
                  onTagVisitor={(vis) => setSelectedVisitorForTag(vis)}
                  onOpenQuickAdd={() => setIsQuickAddOpen(true)}
                />
              }
            />
            <Route
              path="/visitors"
              element={
                <VisitorsView
                  onTagVisitor={(vis) => setSelectedVisitorForTag(vis)}
                  onOpenQuickAdd={() => setIsQuickAddOpen(true)}
                />
              }
            />
            <Route path="/attendance" element={<AttendanceView />} />
            <Route path="/peak-hours" element={<PeakHoursView />} />
            <Route
              path="/visit-purpose"
              element={<VisitPurposeView onTagVisitor={(vis) => setSelectedVisitorForTag(vis)} />}
            />
            <Route path="/reports" element={<ReportsView />} />
            <Route path="/admins" element={<AdminsView />} />
            <Route path="/roles" element={<RolesView />} />
            <Route path="/settings" element={<SettingsView />} />
            <Route path="*" element={<Navigate to="/dashboard" replace />} />
          </Routes>
        </main>
      </div>

      {/* Global Modals */}
      <TagVisitorModal
        visitor={selectedVisitorForTag}
        onClose={() => setSelectedVisitorForTag(null)}
      />

      <QuickAddVisitorModal
        isOpen={isQuickAddOpen}
        onClose={() => setIsQuickAddOpen(false)}
      />
      </div>
    </ShowroomProvider>
  );
};

export function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <ConfirmDialogProvider>
          <DashboardContent />
        </ConfirmDialogProvider>
      </AuthProvider>
    </ErrorBoundary>
  );
}

export default App;
