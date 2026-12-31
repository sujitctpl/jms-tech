import React, { useState } from 'react';
import { useShowroom } from '../../context/ShowroomContext';
import { VisitPurpose } from '../../types';
import { COUNTRY_CODES, DEFAULT_COUNTRY_CODE, formatPhoneNumber, mobileNumberError } from '../../utils/formatters';
import { X, UserPlus, CheckCircle2 } from 'lucide-react';

interface QuickAddVisitorModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const QuickAddVisitorModal: React.FC<QuickAddVisitorModalProps> = ({ isOpen, onClose }) => {
  const { addNewVisitor, employees, activePurposes, taggingConfig } = useShowroom();

  const [purpose, setPurpose] = useState<VisitPurpose | ''>('');
  const [salesperson, setSalesperson] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [customerName, setCustomerName] = useState<string>('');
  const [countryCode, setCountryCode] = useState<string>(DEFAULT_COUNTRY_CODE);
  const [customerPhone, setCustomerPhone] = useState<string>('');
  const [phoneError, setPhoneError] = useState<string | null>(null);
  type ZoneOption = 'Main Showroom' | 'Display Area' | 'Test Track' | 'Customer Lounge' | 'Service Bay';
  const [zone, setZone] = useState<ZoneOption | ''>('');
  const [success, setSuccess] = useState(false);

  const resetForm = () => {
    setPurpose('');
    setSalesperson('');
    setNotes('');
    setCustomerName('');
    setCountryCode(DEFAULT_COUNTRY_CODE);
    setCustomerPhone('');
    setPhoneError(null);
    setZone('');
    setSuccess(false);
  };

  const handleClose = () => {
    resetForm();
    onClose();
  };

  if (!isOpen) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!purpose || !customerName.trim() || !zone) return;
    const err = mobileNumberError(countryCode, customerPhone);
    if (err) {
      setPhoneError(err);
      return;
    }
    const formattedPhone = formatPhoneNumber(countryCode, customerPhone);
    addNewVisitor({
      visitPurpose: purpose as VisitPurpose,
      assignedSalesperson: purpose ? salesperson : null,
      staffNotes: notes.trim() || null,
      customerName: customerName.trim(),
      customerPhone: formattedPhone || null,
      zoneEntered: zone as ZoneOption,
    });

    setSuccess(true);
    setTimeout(() => {
      resetForm();
      onClose();
    }, 600);
  };

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-fadeIn">
      <div className="bg-white rounded-3xl max-w-md w-full p-6 sm:p-7 shadow-2xl border border-slate-200/80 relative">
        <button
          type="button"
          onClick={handleClose}
          aria-label="Close"
          className="absolute top-5 right-5 p-2 text-slate-400 hover:text-blue-700 rounded-xl hover:bg-blue-50 transition"
        >
          <X className="w-5 h-5" />
        </button>

        <div className="flex items-center gap-3 mb-5">
          <div className="p-2.5 rounded-2xl bg-blue-50 text-blue-600 border border-blue-100 shadow-2xs">
            <UserPlus className="w-5 h-5" />
          </div>
          <div>
            <h3 className="font-extrabold text-slate-900 text-lg font-['Outfit']">Log Showroom Walk-in</h3>
            <p className="text-xs text-slate-500 mt-0.5">Record a new visitor entry or trigger AI camera simulation</p>
          </div>
        </div>

        {success ? (
          <div className="py-8 text-center">
            <CheckCircle2 className="w-12 h-12 text-emerald-500 mx-auto animate-bounce mb-2" />
            <h4 className="font-bold text-slate-900 text-base">Visitor Recorded!</h4>
            <p className="text-xs text-slate-500">Dashboard counters and analytics updated in real time.</p>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            {/* Purpose */}
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1.5">
                Visit Purpose <span className="text-rose-600">*</span>
              </label>
              <select
                value={purpose}
                onChange={(e) => setPurpose(e.target.value as VisitPurpose)}
                required
                className="w-full px-3.5 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition font-semibold text-slate-800"
              >
                <option value="">Select visit purpose</option>
                {activePurposes.map((p) => (
                  <option key={p.id} value={p.label}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>

            {/* Salesperson */}
            {purpose && (
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1.5">
                  {taggingConfig.staffFieldLabel}
                </label>
                <select
                  value={salesperson}
                  onChange={(e) => setSalesperson(e.target.value)}
                  className="w-full px-3.5 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition font-semibold text-slate-800"
                >
                  <option value="">Unassigned</option>
                  {employees.map((e) => (
                    <option key={e.id} value={e.name}>
                      {e.name} ({e.role})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Customer contact, for lead follow-up */}
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1.5">
                Customer Contact <span className="text-rose-600">*</span>
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-[1fr_1.35fr] gap-2">
                <input
                  type="text"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  maxLength={50}
                  required
                  autoComplete="off"
                  aria-label="Customer name"
                  placeholder="Customer name *"
                  className="w-full px-3.5 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition font-medium text-slate-800"
                />
                <div
                  className={`flex items-stretch bg-slate-50 border rounded-xl focus-within:bg-white focus-within:ring-2 transition overflow-hidden ${phoneError ? 'border-rose-400 focus-within:border-rose-500 focus-within:ring-rose-100' : 'border-slate-200 focus-within:border-blue-600 focus-within:ring-blue-100'
                    }`}
                >
                  <select
                    value={countryCode}
                    onChange={(e) => {
                      const nextCode = e.target.value;
                      setCountryCode(nextCode);
                      if (nextCode === '+91' && customerPhone.length > 10) {
                        setCustomerPhone(customerPhone.slice(0, 10));
                      }
                      setPhoneError(null);
                    }}
                    aria-label="Country code"
                    className="px-2 py-2.5 text-xs bg-transparent border-r border-slate-200 outline-none font-semibold text-slate-700 cursor-pointer shrink-0"
                  >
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
                      const digitsOnly = e.target.value.replace(/\D/g, '').slice(0, maxLen);
                      setCustomerPhone(digitsOnly);
                      setPhoneError(null);
                    }}
                    maxLength={countryCode === '+91' ? 10 : 12}
                    autoComplete="off"
                    aria-label="Customer phone (optional)"
                    aria-invalid={!!phoneError}
                    placeholder="Phone number (Optional)"
                    className="w-full min-w-0 px-2.5 py-2.5 text-xs bg-transparent outline-none font-medium text-slate-800"
                  />
                </div>
              </div>
              {phoneError && <p className="text-[11px] text-rose-600 font-semibold mt-1.5">{phoneError}</p>}
            </div>

            {/* Zone */}
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1.5">
                Initial Zone Entered <span className="text-rose-600">*</span>
              </label>
              <select
                value={zone}
                onChange={(e) => setZone(e.target.value as ZoneOption | '')}
                required
                className="w-full px-3.5 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition font-semibold text-slate-800"
              >
                <option value="">Select initial zone</option>
                <option value="Main Showroom">Main Showroom</option>
                <option value="Display Area">Scooter & Bike Display Floor</option>
                <option value="Test Track">Test Ride Track / Staging Area</option>
                <option value="Customer Lounge">Customer Finance & Delivery Lounge</option>
                <option value="Service Bay">Service Reception & Workshop</option>
              </select>
            </div>

            {/* Notes */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-600">
                  Visitor Notes
                </label>
                <span className="text-[11px] text-slate-400 tabular-nums">{notes.length}/500</span>
              </div>
              <textarea
                rows={3}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                maxLength={500}
                placeholder="e.g. Inquired about Activa 6G anniversary edition"
                className="w-full px-3.5 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition resize-none font-medium text-slate-800"
              />
            </div>

            {/* Buttons */}
            <div className="flex gap-2.5 pt-2">
              <button
                type="button"
                onClick={resetForm}
                disabled={!purpose && !salesperson && !customerName && !customerPhone && countryCode === DEFAULT_COUNTRY_CODE && !notes && !zone}
                className="flex-1 py-2.5 bg-white enabled:hover:bg-blue-50 enabled:hover:border-blue-400 enabled:hover:text-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-slate-700 font-bold rounded-xl text-xs border border-slate-300 transition shadow-2xs enabled:active:scale-95"
              >
                Reset
              </button>
              <button
                type="submit"
                disabled={!purpose || !customerName.trim() || !zone}
                className="flex-1 py-2.5 bg-gradient-to-r from-blue-600 to-indigo-600 enabled:hover:from-blue-700 enabled:hover:to-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold rounded-xl text-xs border border-blue-400/30 shadow-md shadow-blue-500/20 enabled:active:scale-95 transition"
              >
                Confirm Entry
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
