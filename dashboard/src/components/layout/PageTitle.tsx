import React from 'react';

interface PageTitleProps {
  icon: React.ElementType;
  title: string;
  subtitle?: React.ReactNode;
}

/** Blue title box used at the top of each page, inside the sticky `.page-header`. */
export const PageTitle: React.FC<PageTitleProps> = ({ icon: Icon, title, subtitle }) => (
  <div className="min-w-0 flex items-center gap-3 rounded-xl border border-blue-200 bg-blue-50 px-3.5 py-2 transition-[background-color,border-color,box-shadow] duration-200 ease-out hover:bg-blue-100/70 hover:border-blue-300 hover:shadow-[0_2px_12px_-4px_rgba(37,99,235,0.3)]">
    <span className="w-9 h-9 rounded-lg bg-blue-600 text-white flex items-center justify-center shrink-0">
      <Icon className="w-5 h-5" aria-hidden />
    </span>
    <div className="min-w-0">
      <h1 className="text-xl font-bold font-['Outfit'] text-blue-950 tracking-tight leading-tight">{title}</h1>
      {subtitle && <p className="text-sm text-blue-800/80 truncate">{subtitle}</p>}
    </div>
  </div>
);
