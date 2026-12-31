import React, { useState, useEffect } from 'react';
import { VisitorRecord, VisitPurpose, VisitOutcome, VISIT_OUTCOMES } from '../../types';
import { isSalesPurpose, isBookingPurpose } from '../../data/taggingPresets';
import { useShowroom } from '../../context/ShowroomContext';
import { COUNTRY_CODES, DEFAULT_COUNTRY_CODE, formatPhoneNumber, mobileNumberError, splitPhoneNumber } from '../../utils/formatters';
import { X, UserCheck, CheckCircle2, ZoomIn, User, Phone, BadgeCheck } from 'lucide-react';

interface TagVisitorModalProps {
  visitor: VisitorRecord | null;
  onClose: () => void;
}

export const TagVisitorModal: React.FC<TagVisitorModalProps> = ({ visitor, onClose }) => {
  const { tagVisitor, markVisitorAsEmployee, employees, activePurposes, purposeColorMap, taggingConfig } = useShowroom();

  const [selectedPurpose, setSelectedPurpose] = useState<VisitPurpose>('');
  const [selectedSalesperson, setSelectedSalesperson] = useState<string>('');
  const [selectedOutcome, setSelectedOutcome] = useState<VisitOutcome | null>(null);
  const [notes, setNotes] = useState<string>('');
  const [customerName, setCustomerName] = useState<string>('');
  const [countryCode, setCountryCode] = useState<string>(DEFAULT_COUNTRY_CODE);
  const [customerPhone, setCustomerPhone] = useState<string>('');
  const [isSaved, setIsSaved] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isZoomed, setIsZoomed] = useState(false);
  const [showMarkStaff, setShowMarkStaff] = useState(false);
  const [staffEmployeeId, setStaffEmployeeId] = useState('');
  const [isMarkingStaff, setIsMarkingStaff] = useState(false);
  const [staffError, setStaffError] = useState<string | null>(null);

  const formatDate = (dateStr?: string) => {
    if (!dateStr) {
      return new Date().toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
    }
    try {
      const parts = dateStr.split('-');
      if (parts.length === 3) {
        const dateObj = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
        return dateObj.toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
      }
    } catch (_) { }
    return dateStr;
  };

  const zoneEntries: [string, string][] = visitor
    ? visitor.zoneDwell && Object.keys(visitor.zoneDwell).length > 0
      ? Object.entries(visitor.zoneDwell)
      : [[visitor.zoneEntered || 'Main Showroom', `${visitor.durationMinutes || 1} mins`]]
    : [];

  const departureTime = visitor?.exitTime || (
    visitor?.lastSeenTime && visitor.lastSeenTime !== visitor.firstSeenTime
      ? visitor.lastSeenTime
      : null
  );

  const resetFormToActual = React.useCallback(() => {
    if (!visitor) return;
    const defaultPurpose = taggingConfig.requireManualPurpose
      ? ''
      : (activePurposes[0]?.label || '');
    setSelectedPurpose(visitor.visitPurpose || defaultPurpose);
    setSelectedSalesperson(visitor.assignedSalesperson || '');
    setSelectedOutcome(visitor.visitOutcome ?? (isBookingPurpose(visitor.visitPurpose) ? 'Booked' : null));
    // Staff notes only. The system notes (tracker tokens, exit-match scores) are read-only here:
    // editing them broke exit attribution for tagged visitors.
    setNotes(visitor.staffNotes || '');
    setCustomerName(visitor.customerName || '');
    const parsedPhone = splitPhoneNumber(visitor.customerPhone);
    setCountryCode(parsedPhone.countryCode);
    setCustomerPhone(parsedPhone.number);
    setSaveError(null);
  }, [visitor, taggingConfig.requireManualPurpose, activePurposes]);

  useEffect(() => {
    if (visitor) {
      resetFormToActual();
      setIsSaved(false);
      setIsSaving(false);
      setIsZoomed(false);
      setShowMarkStaff(false);
      setStaffEmployeeId('');
      setIsMarkingStaff(false);
      setStaffError(null);
    }
  }, [visitor, resetFormToActual]);

  if (!visitor) return null;

  const displayPurposes = activePurposes.some((p) => p.label === visitor.visitPurpose) || !visitor.visitPurpose
    ? activePurposes
    : [
      ...activePurposes,
      {
        id: `legacy_${visitor.visitPurpose}`,
        label: visitor.visitPurpose,
        color: purposeColorMap[visitor.visitPurpose] || '#94a3b8',
        isActive: true,
      },
    ];

  // Outcome applies to sales visits only; after-sales purposes (service, spares, delivery) clear it.
  const selectedPurposeOpt = displayPurposes.find((p) => p.label === selectedPurpose);
  const showOutcome = !!selectedPurpose && isSalesPurpose(selectedPurposeOpt ?? { label: selectedPurpose });

  const initialPurpose = visitor.visitPurpose || '';
  const initialOutcome = visitor.visitOutcome ?? (isBookingPurpose(visitor.visitPurpose) ? 'Booked' : null);
  const effectiveOutcome = showOutcome ? selectedOutcome : null;
  const initialPhoneFormatted = formatPhoneNumber(
    splitPhoneNumber(visitor.customerPhone).countryCode,
    splitPhoneNumber(visitor.customerPhone).number,
  );
  const currentPhoneFormatted = formatPhoneNumber(countryCode, customerPhone);
  const hasChanges =
    selectedPurpose !== initialPurpose ||
    selectedSalesperson !== (visitor.assignedSalesperson || '') ||
    effectiveOutcome !== initialOutcome ||
    notes.trim() !== (visitor.staffNotes || '').trim() ||
    customerName.trim() !== (visitor.customerName || '').trim() ||
    currentPhoneFormatted !== initialPhoneFormatted;

  const choosePurpose = (label: string) => {
    setSelectedPurpose(label);
    if (isBookingPurpose(label)) setSelectedOutcome('Booked');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedPurpose || !hasChanges || isSaving) return;
    const phoneErr = mobileNumberError(countryCode, customerPhone);
    if (phoneErr) {
      setSaveError(phoneErr);
      return;
    }
    setSaveError(null);
    setIsSaving(true);
    const result = await tagVisitor(
      visitor.id, selectedPurpose, selectedSalesperson, notes, showOutcome ? selectedOutcome : null,
      { name: customerName, phone: currentPhoneFormatted },
    );
    setIsSaving(false);
    if (!result.ok) {
      setSaveError(result.error || 'Could not save the visitor tag.');
      return;
    }
    setIsSaved(true);
    setTimeout(() => {
      onClose();
    }, 600);
  };

  const appearanceText = visitor.notes && visitor.notes.includes('Appearance:')
    ? visitor.notes.split('|')[0].replace('Appearance:', '').trim()
    : null;

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-fadeIn">
      {/* High-res Image Zoom Lightbox */}
      {isZoomed && (
        <div
          onClick={() => setIsZoomed(false)}
          className="fixed inset-0 bg-black/85 z-60 flex flex-col items-center justify-center p-4 cursor-zoom-out animate-fadeIn"
        >
          <div className="relative max-w-sm w-full bg-slate-900 rounded-3xl p-3 border border-slate-700 shadow-2xl">
            <button
              onClick={() => setIsZoomed(false)}
              className="absolute top-4 right-4 p-2 bg-black/60 hover:bg-black text-white rounded-full transition"
            >
              <X className="w-5 h-5" />
            </button>
            {visitor.avatarUrl ? (
              <img
                src={visitor.avatarUrl}
                alt={visitor.visitorId}
                className="w-full max-h-[75vh] object-contain rounded-2xl bg-black"
              />
            ) : (
              <div className="w-full h-80 flex flex-col items-center justify-center bg-slate-950 rounded-2xl text-slate-400">
                <User className="w-20 h-20 text-slate-600 mb-2" />
                <span className="text-xs">No body photo available</span>
              </div>
            )}
            <div className="mt-3 text-center text-white">
              <span className="font-mono font-bold text-base">{visitor.visitorId}</span>
              <p className="text-xs text-slate-400 mt-0.5">
                {visitor.cameraSource || 'Entrance Camera'} • {visitor.firstSeenTime}
              </p>
              {appearanceText && (
                <span className="mt-2 inline-block px-2.5 py-0.5 rounded-full text-xs font-bold bg-purple-900/80 text-purple-200 border border-purple-700">
                  👔 {appearanceText}
                </span>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="bg-white rounded-3xl max-w-2xl w-full max-h-[92vh] flex flex-col overflow-hidden shadow-2xl border border-slate-200/80">
        {/* Sticky Modal Header */}
        <div className="flex items-center justify-between gap-3 px-5 sm:px-6 py-3.5 border-b border-slate-100 bg-white shrink-0">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <h3 className="font-extrabold text-slate-900 text-base font-['Outfit']">Tag Showroom Visitor</h3>
            <span className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold bg-blue-100 text-blue-800">
              {visitor.visitorId}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="p-2 -mr-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-xl transition shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="overflow-y-auto flex-1 p-5 sm:p-6">
          {/* Visitor Card Header with Crisp Portrait */}
          <div className="flex items-start gap-4 mb-4 p-3.5 bg-slate-50/80 rounded-2xl border border-slate-200/80">
            <div
              onClick={() => visitor.avatarUrl && setIsZoomed(true)}
              title={visitor.avatarUrl ? "Click to zoom photo" : "No photo"}
              className={`relative group shrink-0 w-14 h-18 rounded-2xl overflow-hidden border border-slate-700/80 bg-slate-950 shadow-sm ${visitor.avatarUrl ? 'cursor-pointer' : 'cursor-default'
                }`}
            >
              {visitor.avatarUrl ? (
                <>
                  <img
                    src={visitor.avatarUrl}
                    alt={visitor.visitorId}
                    className="w-full h-full object-cover object-top contrast-[1.05] brightness-95 group-hover:scale-110 transition duration-300"
                  />
                  <div className="absolute inset-0 bg-black/25 opacity-0 group-hover:opacity-100 transition flex items-center justify-center">
                    <ZoomIn className="w-4 h-4 text-white drop-shadow" />
                  </div>
                </>
              ) : (
                <div className="w-full h-full flex items-center justify-center bg-slate-800 text-slate-400">
                  <User className="w-7 h-7 text-slate-400" />
                </div>
              )}
              <div className="absolute top-1 left-1 bg-black/80 px-1 py-0.2 rounded text-[7px] font-mono font-bold text-emerald-400 leading-tight">
                {visitor.cameraSource ? visitor.cameraSource.slice(0, 7) : 'CAM-01'}
              </div>
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="text-xs text-slate-500 flex items-center gap-1.5 flex-wrap">
                  <span>Date: <strong className="text-slate-800 font-semibold">{formatDate(visitor.date)}</strong></span>
                  <span>•</span>
                  <span>Arrived: <strong className="text-slate-800 font-semibold">{visitor.firstSeenTime}</strong></span>
                  <span>•</span>
                  <span>
                    Departed:{' '}
                    {departureTime ? (
                      <strong className="text-slate-800 font-semibold">{departureTime}</strong>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                        In Showroom
                      </span>
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => { setShowMarkStaff((v) => !v); setStaffError(null); }}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition shrink-0 ${showMarkStaff
                    ? 'border-blue-500 bg-blue-50 text-blue-700'
                    : 'border-slate-200 bg-white text-slate-600 hover:border-blue-400 hover:bg-blue-50 hover:text-blue-700'
                    }`}
                >
                  <BadgeCheck className="w-3.5 h-3.5" />
                  Mark as employee
                </button>
              </div>

              {/* Zone and Time Spent in Zone */}
              <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
                <span className="text-[11px] font-semibold text-slate-500">Zone Time:</span>
                {zoneEntries.map(([zName, zDuration]) => (
                  <span
                    key={zName}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-50 text-amber-900 border border-amber-200 shadow-2xs"
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-500"></span>
                    <span>{zName}:</span>
                    <span className="text-amber-700">{zDuration}</span>
                  </span>
                ))}
              </div>

              {appearanceText && (
                <div className="mt-1.5 inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-purple-50 text-purple-700 border border-purple-200">
                  <span>👔</span>
                  <span>{appearanceText}</span>
                </div>
              )}
            </div>
          </div>

          {showMarkStaff && !isSaved && (
            <div className="mb-4 p-3.5 rounded-2xl border border-blue-200 bg-blue-50/70 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-blue-950 flex items-center gap-1.5">
                  <BadgeCheck className="w-4 h-4 text-blue-600" />
                  Staff member counted as a visitor?
                </span>
                <button
                  type="button"
                  onClick={() => setShowMarkStaff(false)}
                  className="text-[11px] font-semibold text-slate-500 hover:text-slate-700"
                >
                  Close
                </button>
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <select
                  value={staffEmployeeId}
                  onChange={(e) => { setStaffEmployeeId(e.target.value); setStaffError(null); }}
                  disabled={isMarkingStaff}
                  className="flex-1 px-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-blue-600 outline-none font-semibold text-slate-800"
                >
                  <option value="">Select employee...</option>
                  {employees.map((emp) => (
                    <option key={emp.id} value={emp.id}>
                      {emp.name} — {emp.role}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={!staffEmployeeId || isMarkingStaff}
                  onClick={async () => {
                    if (!staffEmployeeId) return;
                    setIsMarkingStaff(true);
                    setStaffError(null);
                    const res = await markVisitorAsEmployee(visitor.id, staffEmployeeId);
                    setIsMarkingStaff(false);
                    if (!res.ok) {
                      setStaffError(res.error || 'Could not mark as employee.');
                      return;
                    }
                    onClose();
                  }}
                  className="px-3.5 py-2 rounded-xl bg-blue-600 enabled:hover:bg-blue-700 disabled:opacity-45 disabled:cursor-not-allowed text-white text-xs font-bold transition shrink-0"
                >
                  {isMarkingStaff ? 'Marking...' : 'Confirm Employee'}
                </button>
              </div>
              {staffError && <p className="text-[11px] font-semibold text-rose-600">{staffError}</p>}
            </div>
          )}

          {isSaved ? (
            <div className="py-8 text-center">
              <CheckCircle2 className="w-12 h-12 text-emerald-500 mx-auto animate-bounce mb-2" />
              <h4 className="font-bold text-slate-900 text-base">Visit Purpose Assigned!</h4>
              <p className="text-xs text-slate-500">Visitor record updated and synced with showroom CRM.</p>
            </div>
          ) : (
            <form id="tag-visitor-form" onSubmit={handleSubmit} className="space-y-4">
              {/* Quick Purpose Selection Chips */}
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-2">
                  Select Visit Purpose
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {displayPurposes.map((purposeOpt) => {
                    const isSelected = selectedPurpose === purposeOpt.label;
                    return (
                      <button
                        key={purposeOpt.id}
                        type="button"
                        onClick={() => choosePurpose(purposeOpt.label)}
                        className={`px-3 py-2.5 rounded-xl text-xs font-bold border text-left transition flex items-center gap-2 active:scale-95 ${isSelected
                          ? 'border-blue-600 bg-blue-50/90 text-blue-900 shadow-xs ring-2 ring-blue-500/30'
                          : 'border-slate-200/80 bg-slate-50/70 text-slate-700 hover:border-blue-300 hover:bg-blue-50/60'
                          }`}
                      >
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: purposeOpt.color }}
                        />
                        <span className="leading-snug break-words">{purposeOpt.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Visit Outcome (sales visits only) */}
              {showOutcome && (
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-2">
                    Did they book?
                  </label>
                  <div className="grid grid-cols-3 gap-2">
                    {VISIT_OUTCOMES.map((o) => {
                      const isSelected = selectedOutcome === o;
                      const tone =
                        o === 'Booked'
                          ? 'border-emerald-600 bg-emerald-50 text-emerald-900 ring-emerald-500/30'
                          : o === 'Follow-up'
                            ? 'border-amber-500 bg-amber-50 text-amber-900 ring-amber-500/30'
                            : 'border-slate-500 bg-slate-100 text-slate-900 ring-slate-500/30';
                      return (
                        <button
                          key={o}
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() => setSelectedOutcome(isSelected ? null : o)}
                          className={`p-2.5 rounded-xl text-xs font-bold border text-center transition active:scale-95 ${isSelected
                            ? `${tone} shadow-xs ring-2`
                            : 'border-slate-200/80 bg-slate-50/70 text-slate-700 hover:bg-slate-100'
                            }`}
                        >
                          {o}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] text-slate-500 mt-1.5">
                    Used for walk-in to booking conversion. Leave blank if not known yet.
                  </p>
                </div>
              )}

              {/* Customer contact, for lead follow-up */}
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1.5">
                  Customer Contact (Optional)
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
                      <User className="w-4 h-4" />
                    </div>
                    <input
                      type="text"
                      value={customerName}
                      onChange={(e) => setCustomerName(e.target.value)}
                      maxLength={50}
                      autoComplete="off"
                      aria-label="Customer name"
                      placeholder="Customer name"
                      className="w-full pl-10 pr-3.5 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition font-semibold text-slate-800"
                    />
                  </div>
                  <div className="flex items-stretch bg-slate-50 border border-slate-200 rounded-xl focus-within:bg-white focus-within:border-blue-600 focus-within:ring-2 focus-within:ring-blue-100 transition overflow-hidden">
                    <div className="pl-3 flex items-center pointer-events-none text-slate-400">
                      <Phone className="w-4 h-4" />
                    </div>
                    <select
                      value={countryCode}
                      onChange={(e) => {
                        const nextCode = e.target.value;
                        setCountryCode(nextCode);
                        if (nextCode === '+91' && customerPhone.length > 10) {
                          setCustomerPhone(customerPhone.slice(0, 10));
                        }
                        if (saveError) setSaveError(null);
                      }}
                      aria-label="Country code"
                      className="px-2 py-2.5 text-xs bg-transparent border-r border-slate-200 outline-none font-semibold text-slate-700 cursor-pointer shrink-0"
                    >
                      {!COUNTRY_CODES.some((c) => c.code === countryCode) && (
                        <option value={countryCode}>{countryCode}</option>
                      )}
                      {COUNTRY_CODES.map((c) => (
                        <option key={c.code} value={c.code}>
                          {c.code}
                        </option>
                      ))}
                    </select>
                    <input
                      type="tel"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      value={customerPhone}
                      onChange={(e) => {
                        const maxLen = countryCode === '+91' ? 10 : 12;
                        setCustomerPhone(e.target.value.replace(/\D/g, '').slice(0, maxLen));
                        if (saveError) setSaveError(null);
                      }}
                      maxLength={countryCode === '+91' ? 10 : 12}
                      autoComplete="off"
                      aria-label="Customer phone"
                      placeholder="Phone number (Optional)"
                      className="w-full min-w-0 px-3 py-2.5 text-xs bg-transparent outline-none font-semibold text-slate-800"
                    />
                  </div>
                </div>
              </div>

              {/* Assigned Salesperson */}
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1.5">
                  {taggingConfig.staffFieldLabel}
                </label>
                <div className="relative">
                  <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
                    <UserCheck className="w-4 h-4" />
                  </div>
                  <select
                    value={selectedSalesperson}
                    onChange={(e) => setSelectedSalesperson(e.target.value)}
                    className="w-full pl-10 pr-3.5 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition font-semibold text-slate-800"
                  >
                    <option value="">Unassigned</option>
                    {employees.map((emp) => (
                      <option key={emp.id} value={emp.name}>
                        {emp.name} — {emp.role} ({emp.department})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Visit Notes */}
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-600">
                    {taggingConfig.notesFieldLabel}
                  </label>
                  <span className="text-[11px] text-slate-400 tabular-nums">{notes.length}/500</span>
                </div>
                <div className="relative">
                  <textarea
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    rows={3}
                    maxLength={500}
                    placeholder={taggingConfig.notesPlaceholder}
                    className="w-full p-3 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition resize-none font-medium text-slate-800"
                  />
                </div>
              </div>

              {/* Metadata Badges */}
              <div className="p-3 bg-slate-50/80 rounded-2xl border border-slate-200/80 text-xs text-slate-600 space-y-2">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                  <div>
                    <span className="text-slate-400 block text-[10px] uppercase font-bold">Date</span>
                    <span className="font-bold text-slate-800">{formatDate(visitor.date)}</span>
                  </div>
                  <div>
                    <span className="text-slate-400 block text-[10px] uppercase font-bold">Departure</span>
                    <span className={`font-bold ${departureTime ? 'text-slate-800' : 'text-emerald-700'}`}>
                      {departureTime || 'In Showroom'}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-400 block text-[10px] uppercase font-bold">Total Duration</span>
                    <span className="font-bold text-slate-800">{visitor.durationMinutes || 1} mins</span>
                  </div>
                </div>
                <div className="pt-2 border-t border-slate-200/70 flex items-center gap-1.5 flex-wrap">
                  <span className="text-slate-400 text-[10px] uppercase font-bold">Zone Spent:</span>
                  {zoneEntries.map(([zName, zDuration]) => (
                    <span
                      key={zName}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-blue-50 text-blue-800 border border-blue-200"
                    >
                      <span>📍 {zName}:</span>
                      <span className="text-blue-600 font-semibold">{zDuration}</span>
                    </span>
                  ))}
                </div>
              </div>

              {saveError && (
                <p className="text-xs text-rose-600 font-semibold bg-rose-50 border border-rose-200 rounded-xl px-3 py-2">
                  {saveError}
                </p>
              )}
            </form>
          )}
        </div>

        {/* Sticky Footer Actions */}
        {!isSaved && (
          <div className="flex gap-2.5 px-5 sm:px-6 py-3.5 border-t border-slate-100 bg-white shrink-0">
            <button
              type="button"
              onClick={resetFormToActual}
              disabled={!hasChanges || isSaving}
              className="flex-1 py-2.5 bg-white enabled:hover:bg-blue-50 enabled:hover:border-blue-400 enabled:hover:text-blue-700 disabled:opacity-45 disabled:cursor-not-allowed text-slate-700 font-bold rounded-xl text-xs border border-slate-300 transition shadow-2xs enabled:active:scale-95"
            >
              Reset
            </button>
            <button
              type="submit"
              form="tag-visitor-form"
              disabled={!selectedPurpose || !hasChanges || isSaving}
              className="flex-1 py-2.5 bg-gradient-to-r from-blue-600 to-indigo-600 enabled:hover:from-blue-700 enabled:hover:to-indigo-700 enabled:active:scale-95 disabled:opacity-45 disabled:cursor-not-allowed text-white font-bold rounded-xl text-xs border border-blue-400/30 shadow-md shadow-blue-500/20 transition"
            >
              {isSaving ? 'Saving...' : 'Save & Assign Purpose'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
