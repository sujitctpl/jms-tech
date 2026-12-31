import React from 'react';
import {
  LayoutDashboard,
  Users,
  Clock,
  TrendingUp,
  Tags,
  FileSpreadsheet,
  ShieldCheck,
  KeyRound,
  Settings,
  ChevronRight,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import { useShowroom } from '../../context/ShowroomContext';
import { useAuth } from '../../context/AuthContext';

export type ActiveTab =
  | 'dashboard'
  | 'visitors'
  | 'attendance'
  | 'peak-hours'
  | 'visit-purpose'
  | 'reports'
  | 'admins'
  | 'roles'
  | 'settings';

interface SidebarProps {
  activeTab: ActiveTab;
  setActiveTab: (tab: ActiveTab) => void;
  isMobileOpen: boolean;
  setIsMobileOpen: (open: boolean) => void;
  isCollapsed: boolean;
  onToggleCollapse: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeTab,
  setActiveTab,
  isMobileOpen,
  setIsMobileOpen,
  isCollapsed,
  onToggleCollapse,
}) => {
  const { metrics } = useShowroom();
  const { user } = useAuth();
  const isSuperadmin = user?.role === 'superadmin';

  const navigationItems = [
    {
      id: 'dashboard' as ActiveTab,
      label: 'Dashboard',
      icon: LayoutDashboard,
      badge: null,
    },
    {
      id: 'visitors' as ActiveTab,
      label: 'Visitors',
      icon: Users,
      badge: metrics.totalVisitors > 0 ? `${metrics.totalVisitors}` : null,
    },
    {
      id: 'visit-purpose' as ActiveTab,
      label: 'Visit Purpose',
      icon: Tags,
      badge: metrics.untaggedCount > 0 ? `${metrics.untaggedCount} untagged` : null,
      badgeColor: 'bg-red-100 text-red-700',
    },
    {
      id: 'attendance' as ActiveTab,
      label: 'Employee Attendance',
      icon: Clock,
      badge: `${metrics.employeesOnDuty}/${metrics.employeesTotal}`,
    },
    {
      id: 'peak-hours' as ActiveTab,
      label: 'Peak Hours',
      icon: TrendingUp,
      badge: metrics.busiestHourCount > 0 ? `Peak: ${metrics.busiestHour.replace(/:00/g, '')}` : null,
      badgeColor: 'bg-amber-100 text-amber-800',
    },
    {
      id: 'reports' as ActiveTab,
      label: 'Reports & Export',
      icon: FileSpreadsheet,
      badge: null,
    },
    ...(isSuperadmin
      ? [
          {
            id: 'admins' as ActiveTab,
            label: 'Admins',
            icon: ShieldCheck,
            badge: null,
          },
          {
            id: 'roles' as ActiveTab,
            label: 'Roles & Responsibility',
            icon: KeyRound,
            badge: null,
          },
          {
            id: 'settings' as ActiveTab,
            label: 'Settings',
            icon: Settings,
            badge: null,
          },
        ]
      : []),
  ];

  const handleNavClick = (tab: ActiveTab) => {
    setActiveTab(tab);
    setIsMobileOpen(false);
  };

  return (
    <>
      {/* Mobile Backdrop */}
      {isMobileOpen && (
        <div
          className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs z-40 lg:hidden"
          onClick={() => setIsMobileOpen(false)}
        />
      )}

      {/* Permanently Fixed Sidebar */}
      <aside
        className={`fixed top-0 left-0 bottom-0 z-40 h-screen bg-gradient-to-b from-[#0b1329] via-[#0f172a] to-[#090e1d] border-r border-slate-800/80 flex flex-col overflow-y-auto transition-all duration-300 ease-in-out shadow-2xl w-64 ${
          isCollapsed ? 'lg:w-16' : 'lg:w-56'
        } ${
          isMobileOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        }`}
      >
        <div>
          {/* Logo & Header */}
          <div className={`border-b border-slate-800/80 ${isCollapsed ? 'p-3 lg:px-2.5 lg:py-3' : 'px-3.5 py-3'}`}>
            <div className={`flex items-center ${isCollapsed ? 'justify-between lg:flex-col lg:gap-2.5' : 'justify-between gap-2'}`}>
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-gradient-to-tr from-blue-600 via-sky-500 to-indigo-600 flex items-center justify-center shadow-lg shadow-blue-600/30 text-white font-extrabold text-xs tracking-wider border border-white/20 shrink-0">
                  CP
                </div>
                <div className={`overflow-hidden ${isCollapsed ? 'lg:hidden' : ''}`}>
                  <h1 className="font-bold text-white text-[13px] leading-tight tracking-tight truncate font-['Outfit']">
                    Capermint Intelligence
                  </h1>
                  <span className="inline-block mt-0.5 text-[10px] bg-blue-500/20 text-blue-300 font-bold px-2 py-0.5 rounded-full border border-blue-400/30">
                    Administrator
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={onToggleCollapse}
                title={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                aria-label={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                className="hidden lg:flex items-center justify-center p-1.5 rounded-lg text-slate-400 hover:text-blue-300 hover:bg-blue-600/20 border border-transparent hover:border-blue-500/40 transition shrink-0"
              >
                {isCollapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {/* Navigation Links */}
          <nav className="p-2.5 space-y-0.5">
            <p className={`px-2.5 pt-1.5 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-400 ${isCollapsed ? 'lg:hidden' : ''}`}>
              Analytics
            </p>
            {navigationItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => handleNavClick(item.id)}
                  title={isCollapsed ? item.label : undefined}
                  className={`w-full flex items-center px-2.5 py-2 rounded-lg text-xs font-semibold transition-all group border ${
                    isCollapsed ? 'justify-between lg:justify-center lg:px-2' : 'justify-between'
                  } ${
                    isActive
                      ? 'bg-gradient-to-r from-blue-600 to-indigo-600 text-white border-blue-400/30 shadow-md shadow-blue-600/30'
                      : 'border-transparent text-slate-400 hover:text-white hover:bg-blue-600/20 hover:border-blue-500/40'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Icon
                      className={`w-4 h-4 shrink-0 transition-transform group-hover:scale-110 ${
                        isActive ? 'text-white' : 'text-slate-400 group-hover:text-blue-400'
                      }`}
                    />
                    <span className={`truncate ${isCollapsed ? 'lg:hidden' : ''}`}>{item.label}</span>
                  </div>

                  <div className={`flex items-center gap-1.5 ${isCollapsed ? 'lg:hidden' : ''}`}>
                    {item.badge && (
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-full font-bold transition ${
                          isActive
                            ? 'bg-white/20 text-white border border-white/20'
                            : item.badgeColor
                            ? `${item.badgeColor} border border-amber-300/40`
                            : 'bg-slate-800 text-slate-300 border border-slate-700 group-hover:bg-blue-900/40 group-hover:text-blue-300 group-hover:border-blue-700/60'
                        }`}
                      >
                        {item.badge}
                      </span>
                    )}
                    <ChevronRight
                      className={`w-3.5 h-3.5 transition-transform ${
                        isActive ? 'text-white translate-x-0.5' : 'text-slate-600 opacity-0 group-hover:opacity-100 group-hover:text-blue-400'
                      }`}
                    />
                  </div>
                </button>
              );
            })}
          </nav>
        </div>
      </aside>
    </>
  );
};
