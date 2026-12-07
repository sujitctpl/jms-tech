import { StoreProfile, VisitPurposeOption, VisitorTaggingConfig } from '../types';

export const TAGGING_COLOR_PALETTE = [
  '#ef4444', // Red
  '#2563eb', // Blue
  '#10b981', // Emerald
  '#8b5cf6', // Violet
  '#f59e0b', // Amber
  '#06b6d4', // Cyan
  '#ec4899', // Pink
  '#64748b', // Slate
  '#14b8a6', // Teal
  '#f97316', // Orange
];

/** Next palette colour not already used, so new categories are easy to tell apart. */
export const nextTaggingColor = (used: string[]): string => {
  const lower = new Set(used.map((c) => c.toLowerCase()));
  return TAGGING_COLOR_PALETTE.find((c) => !lower.has(c)) ?? TAGGING_COLOR_PALETTE[used.length % TAGGING_COLOR_PALETTE.length];
};

// Labels that read as after-sales or non-buying visits; used only when a purpose has no explicit isSales flag.
const AFTER_SALES_LABEL = /service|spare|deliver|repair|warranty|pick ?up|return|alteration|tailor|polish|^other$/i;

/** Whether a purpose is a sales prospect, counted in walk-in to booking conversion. */
export const isSalesPurpose = (p: Pick<VisitPurposeOption, 'label' | 'isSales'>): boolean =>
  typeof p.isSales === 'boolean' ? p.isSales : !AFTER_SALES_LABEL.test(p.label.trim());

/** Purposes whose selection means the visitor booked (pre-selects the Booked outcome). */
export const isBookingPurpose = (label: string | null | undefined): boolean =>
  !!label && /book|purchase|checkout|custom order/i.test(label);

export const makeTaggingId = (label: string): string =>
  `${label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'item'}_${Date.now().toString(36)}`;

const p = (id: string, label: string, color: string): VisitPurposeOption => ({ id, label, color, isActive: true });

// Starting store types (the original built-in set). They are ordinary profiles: users can edit,
// delete, or add their own in Settings > Visitor Tagging.
const INITIAL_STORE_PROFILES: StoreProfile[] = [
  {
    id: 'automobile',
    name: 'Automobile / EV Showroom',
    purposes: [
      p('test_ride', 'Test Ride', '#ef4444'),
      p('vehicle_enquiry', 'Vehicle Enquiry', '#2563eb'),
      p('booking', 'Booking', '#10b981'),
      p('service', 'Service', '#8b5cf6'),
      p('vehicle_delivery', 'Vehicle Delivery', '#f59e0b'),
      p('spare_parts', 'Spare Parts', '#06b6d4'),
      p('general_enquiry', 'General Enquiry', '#64748b'),
      p('other', 'Other', '#94a3b8'),
    ],
  },
  {
    id: 'jewellery',
    name: 'Jewellery Showroom',
    purposes: [
      p('bridal_enquiry', 'Bridal Enquiry', '#ec4899'),
      p('gold_enquiry', 'Gold Enquiry', '#f59e0b'),
      p('diamond_enquiry', 'Diamond & Solitaire', '#06b6d4'),
      p('gold_exchange', 'Old Gold Exchange', '#10b981'),
      p('custom_order', 'Custom Order', '#8b5cf6'),
      p('repair_polish', 'Repair & Polish', '#64748b'),
      p('pickup_delivery', 'Order Pickup', '#2563eb'),
      p('other', 'Other', '#94a3b8'),
    ],
  },
  {
    id: 'retail',
    name: 'Retail & Apparel Store',
    purposes: [
      p('new_arrivals', 'New Arrivals', '#2563eb'),
      p('personal_styling', 'Personal Styling', '#ec4899'),
      p('purchase', 'Purchase / Checkout', '#10b981'),
      p('alteration', 'Alteration / Tailoring', '#8b5cf6'),
      p('return_exchange', 'Return / Exchange', '#f59e0b'),
      p('order_pickup', 'Online Order Pickup', '#06b6d4'),
      p('general_browsing', 'General Browsing', '#64748b'),
      p('other', 'Other', '#94a3b8'),
    ],
  },
  {
    id: 'electronics',
    name: 'Electronics & Appliances',
    purposes: [
      p('product_demo', 'Product Demo', '#2563eb'),
      p('new_purchase', 'New Purchase', '#10b981'),
      p('trade_in', 'Trade-in / Upgrade', '#f59e0b'),
      p('tech_support', 'Repair & Warranty', '#8b5cf6'),
      p('accessories', 'Accessories', '#06b6d4'),
      p('order_pickup', 'Store Pickup', '#ec4899'),
      p('general_enquiry', 'General Enquiry', '#64748b'),
      p('other', 'Other', '#94a3b8'),
    ],
  },
];

export const DEFAULT_TAGGING_CONFIG: VisitorTaggingConfig = {
  presetId: INITIAL_STORE_PROFILES[0].id,
  storeProfiles: INITIAL_STORE_PROFILES,
  purposes: INITIAL_STORE_PROFILES[0].purposes,
  staffFieldLabel: 'Assign Sales / Floor Consultant',
  notesFieldLabel: 'Customer Notes / Model Inquired',
  notesPlaceholder: 'Enter vehicle model inquired, color preference, finance details, or follow-up notes...',
  requireManualPurpose: true,
};

// Names for configs saved before store types became user-defined.
const LEGACY_STORE_NAMES: Record<string, string> = {
  automobile: 'Automobile / EV Showroom',
  jewellery: 'Jewellery Showroom',
  retail: 'Retail & Apparel Store',
  electronics: 'Electronics & Appliances',
  custom: 'My Store',
};

/**
 * Ensures there is always at least one store profile and that the active one exists.
 * Older configs had no profiles, so their current categories become the first profile.
 */
export const normalizeStoreProfiles = (
  profiles: StoreProfile[] | undefined,
  presetId: string,
  purposes: VisitPurposeOption[],
): StoreProfile[] => {
  const list = Array.isArray(profiles) ? profiles.filter((p) => p && p.id && p.name) : [];
  if (list.some((p) => p.id === presetId)) return list;
  return [{ id: presetId, name: LEGACY_STORE_NAMES[presetId] || 'My Store', purposes }, ...list];
};
