import { roundCurrency, toPaise, toRupees } from '../utils/money';

/**
 * Canonical pricing, fee, token, partner commission, and cancellation refund rules.
 * Single source of truth shared across bookings, sections, events, and payments controllers.
 */

export const CUSTOMER_PLATFORM_FEE_RATE = 0; // Customers pay ₹0 HappyLokam convenience fee
export const GATEWAY_COMMISSION_RATE = 0.02; // 2% Razorpay online gateway charge
export const GATEWAY_GST_RATE = 0.18; // 18% GST applied ONLY on the 2% gateway charge (2.36% effective on online payment)
export const PARTNER_COMMISSION_PERCENT = 5; // 5% partner commission deducted upon completion payout

export const TOKEN_ELIGIBLE_MIN_TOTAL = 1500;
export const TOKEN_PERCENT = 0.2;
export const TOKEN_MIN_AMOUNT = 500;

export type EntityKind = 'VENUE' | 'PARTNER_SERVICE' | 'CUSTOM_SECTION_ITEM' | 'LOKSAFARI' | 'UPCOMING_EVENT';

export interface QuoteInput {
  bookingOption?: string;
  bookingDays?: number;
  guestsCount?: number;
  guestCount?: number;
  quantity?: number;
  platesCount?: number;
  vegPlatesCount?: number;
  nonVegPlatesCount?: number;
  menuType?: string;
  celebrationType?: string;
  selectedPackageId?: string;
  selectedPackageName?: string;
  selectedAddOns?: Array<{ id?: string; name?: string; price?: number }>;
  paymentMode?: string;
}

export interface ComputedQuote {
  serviceBaseAmount: number;
  hallSubtotal: number;
  platesSubtotal: number;
  addOnsSubtotal: number;
  bookingOption: 'FULL_VENUE' | 'PER_PLATE' | 'PACKAGE' | 'DEFAULT';
  hallIncluded: boolean;
  resolvedDays: number;
  resolvedGuests: number;
  resolvedVegPlates: number;
  resolvedNonVegPlates: number;
  resolvedTotalPlates: number;
  resolvedMenuType: string;
  verifiedAddOns: Array<{ id?: string; name: string; price: number }>;
  verifiedPackage: { id?: string; name: string; price: number } | null;
}

export interface FinalPayableBreakdown {
  serviceBaseAmount: number;
  discountAmount: number;
  walletDeducted: number;
  netServiceValue: number;
  platformFee: number;
  gatewayFeeWithGst: number;
  eventGst: number;
  paymentMode: 'FULL' | 'TOKEN';
  fullEventPayable: number;
  payableOnlineBeforeGateway: number;
  payableNow: number;
  balanceDue: number;
}

function parsePolicy(rawPolicy: unknown): Record<string, any> {
  if (!rawPolicy) return {};
  if (typeof rawPolicy === 'string') {
    try {
      const parsed = JSON.parse(rawPolicy);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof rawPolicy === 'object' ? (rawPolicy as Record<string, any>) : {};
}

function parseJsonArray<T = any>(raw: unknown): T[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Resolves authoritative venue/service mode flags consistently with listings formatting.
 */
export function resolveEntityBookingMode(entity: any, policyInput?: unknown) {
  const policy = parsePolicy(policyInput ?? entity?.amenitiesPolicy);
  const hall = Number(entity?.baseHallPrice || 0);
  const pricingUnit = String(entity?.pricingUnit || '').toUpperCase();
  const baseUnitPrice = Number(entity?.price ?? entity?.pricing ?? 0);
  const inferredPlateFromUnit = pricingUnit === 'PER_PLATE' && baseUnitPrice > 0 ? baseUnitPrice : 0;
  const veg = Number(entity?.pricePerPlateVeg || entity?.pricePerPlate || inferredPlateFromUnit || 0);
  const nonVeg = Number(entity?.pricePerPlateNonVeg || 0);
  const rawMode = String(policy?.venueBookingMode || entity?.venueBookingMode || '').toUpperCase();

  const venueBookingMode: 'PER_PLATE' | 'FULL_VENUE' | 'BOTH' =
    rawMode === 'PER_PLATE' || rawMode === 'FULL_VENUE' || rawMode === 'BOTH'
      ? (rawMode as 'PER_PLATE' | 'FULL_VENUE' | 'BOTH')
      : hall > 0 && (veg > 0 || nonVeg > 0)
        ? 'BOTH'
        : veg > 0 || nonVeg > 0
          ? 'PER_PLATE'
          : 'FULL_VENUE';

  const hallIncludedWithPlates =
    typeof policy?.hallIncludedWithPlates === 'boolean'
      ? policy.hallIncludedWithPlates
      : venueBookingMode === 'PER_PLATE' && hall === 0;

  return { venueBookingMode, hallIncludedWithPlates, policy, inferredPlateFromUnit };
}

/**
 * Matches requested add-on IDs/names against authoritative catalog add-ons/customServices.
 */
function matchVerifiedAddOns(
  entity: any,
  requestedAddOns: QuoteInput['selectedAddOns']
): Array<{ id?: string; name: string; price: number }> {
  if (!Array.isArray(requestedAddOns) || requestedAddOns.length === 0) return [];

  const catalogAddOns = [
    ...parseJsonArray<any>(entity?.addOnServices),
    ...parseJsonArray<any>(entity?.customServices),
  ];

  // Also include explicitly priced amenity add-ons ONLY if partner configured a positive rate
  const policy = parsePolicy(entity?.amenitiesPolicy);
  const optionalPolicyAddOns: Array<{ id: string; name: string; price: number }> = [
    ...(Number(policy.coldPyroPrice) > 0 ? [{ id: 'addon_cold_pyro', name: 'Cold Pyro Effects', price: Number(policy.coldPyroPrice) }] : []),
    ...(Number(policy.ledWallPrice) > 0 ? [{ id: 'addon_led_wall', name: 'LED Wall Display', price: Number(policy.ledWallPrice) }] : []),
    ...(Number(policy.generatorBackupPrice) > 0 ? [{ id: 'addon_generator', name: 'Generator Backup', price: Number(policy.generatorBackupPrice) }] : []),
    ...(Number(policy.floralArchPrice) > 0 ? [{ id: 'addon_floral_arch', name: 'Floral Arch Upgrade', price: Number(policy.floralArchPrice) }] : []),
    ...(Number(policy.stageUpgradePrice) > 0 ? [{ id: 'addon_stage_upgrade', name: 'Grand Stage Upgrade', price: Number(policy.stageUpgradePrice) }] : []),
    ...(Number(policy.airbrushExtraCost) > 0 ? [{ id: 'addon_airbrush', name: 'HD Airbrush Finish', price: Number(policy.airbrushExtraCost) }] : []),
    ...(Number(policy.hawanSamagriPrice) > 0 ? [{ id: 'addon_hawan_samagri', name: 'Hawan Samagri Kit', price: Number(policy.hawanSamagriPrice) }] : []),
  ];

  const allCatalog = [...catalogAddOns, ...optionalPolicyAddOns];
  const verified: Array<{ id?: string; name: string; price: number }> = [];
  const seen = new Set<string>();

  for (const reqItem of requestedAddOns) {
    if (!reqItem) continue;
    const reqId = reqItem.id ? String(reqItem.id).trim() : '';
    const reqName = reqItem.name ? String(reqItem.name).trim().toLowerCase() : '';
    const match = allCatalog.find((cat: any) => {
      if (!cat) return false;
      const catId = cat.id ? String(cat.id).trim() : '';
      const catName = String(cat.name || cat.title || '').trim().toLowerCase();
      return (reqId && catId && reqId === catId) || (reqName && catName && reqName === catName);
    });
    if (match) {
      const price = Math.max(0, Number(match.price || 0));
      const key = `${String(match.id || '')}:${String(match.name || match.title || '').toLowerCase()}`;
      if (!seen.has(key) && price >= 0) {
        seen.add(key);
        verified.push({
          ...(match.id ? { id: String(match.id) } : {}),
          name: String(match.name || match.title || 'Add-On'),
          price,
        });
      }
    }
  }

  return verified;
}

/**
 * Matches requested package against authoritative catalog `packages`.
 */
function matchVerifiedPackage(
  entity: any,
  packageId?: string,
  packageName?: string
): { id?: string; name: string; price: number } | null {
  const pkgList = parseJsonArray<any>(entity?.packages);
  if (pkgList.length === 0 || (!packageId && !packageName)) return null;

  const cleanId = packageId ? String(packageId).trim() : '';
  const cleanName = packageName ? String(packageName).trim().toLowerCase() : '';
  const found = pkgList.find((p: any) => {
    const pid = p?.id ? String(p.id).trim() : '';
    const pname = String(p?.name || p?.title || '').trim().toLowerCase();
    return (cleanId && pid === cleanId) || (cleanName && pname === cleanName);
  });

  if (!found || Number(found.price || 0) <= 0) return null;
  return {
    ...(found.id ? { id: String(found.id) } : {}),
    name: String(found.name || found.title || 'Package'),
    price: Number(found.price),
  };
}

/**
 * Calculates authoritative service/event gross quote from catalog data ONLY (zero trust in client totals).
 */
export function calculateEntityQuote(
  entity: any,
  entityKind: EntityKind,
  input: QuoteInput
): { error?: string; quote?: ComputedQuote } {
  const days = Math.max(1, parseInt(String(input.bookingDays || 1), 10) || 1);
  const qty = Math.max(1, parseInt(String(input.quantity || 1), 10) || 1);
  const requestedGuests = Math.max(0, parseInt(String(input.guestsCount ?? input.guestCount ?? 0), 10) || 0);
  const requestedVeg = Math.max(0, parseInt(String(input.vegPlatesCount || 0), 10) || 0);
  const requestedNonVeg = Math.max(0, parseInt(String(input.nonVegPlatesCount || 0), 10) || 0);
  const requestedPlatesRaw = Math.max(0, parseInt(String(input.platesCount || 0), 10) || 0);
  const combinedVegNonVeg = requestedVeg + requestedNonVeg;
  const menuUpper = String(input.menuType || 'VEG').toUpperCase();

  const resolvedVegPlates =
    combinedVegNonVeg > 0
      ? requestedVeg
      : requestedPlatesRaw > 0 && menuUpper !== 'NON_VEG'
        ? requestedPlatesRaw
        : 0;
  const resolvedNonVegPlates =
    combinedVegNonVeg > 0
      ? requestedNonVeg
      : requestedPlatesRaw > 0 && menuUpper === 'NON_VEG'
        ? requestedPlatesRaw
        : 0;
  const totalPlates = Math.max(requestedPlatesRaw, resolvedVegPlates + resolvedNonVegPlates);

  const verifiedAddOns = matchVerifiedAddOns(entity, input.selectedAddOns);
  const addOnsSubtotal = roundCurrency(verifiedAddOns.reduce((sum, a) => sum + Number(a.price || 0), 0));
  const verifiedPackage = matchVerifiedPackage(entity, input.selectedPackageId, input.selectedPackageName);

  if (entityKind === 'UPCOMING_EVENT' || entityKind === 'LOKSAFARI') {
    const unitPrice = Math.max(0, Number(entity?.price || 0));
    const count = entityKind === 'LOKSAFARI' ? Math.max(qty, requestedGuests || 1) : qty;
    const base = roundCurrency(unitPrice * count + addOnsSubtotal);
    return {
      quote: {
        serviceBaseAmount: base,
        hallSubtotal: 0,
        platesSubtotal: 0,
        addOnsSubtotal,
        bookingOption: 'DEFAULT',
        hallIncluded: false,
        resolvedDays: days,
        resolvedGuests: count,
        resolvedVegPlates: 0,
        resolvedNonVegPlates: 0,
        resolvedTotalPlates: 0,
        resolvedMenuType: menuUpper,
        verifiedAddOns,
        verifiedPackage: null,
      },
    };
  }

  if (entityKind === 'CUSTOM_SECTION_ITEM') {
    const pricingUnit = String(entity?.priceUnit || entity?.pricingUnit || '').toUpperCase();
    const plateRate = Number(entity?.pricePerPlate || (pricingUnit.includes('PLATE') ? entity?.price : 0) || 0);
    const hallRate = Number(entity?.baseHallPrice || 0);
    const guestRate = Number(entity?.pricePerGuest || 0);
    const itemPrice = Number(entity?.price || 0);

    let coreSubtotal = 0;
    let hallSubtotal = 0;
    let platesSubtotal = 0;
    let bookingOption: ComputedQuote['bookingOption'] = 'DEFAULT';

    if (totalPlates > 0 && plateRate > 0) {
      bookingOption = 'PER_PLATE';
      hallSubtotal = roundCurrency(hallRate * days);
      platesSubtotal = roundCurrency(plateRate * totalPlates * days);
      coreSubtotal = roundCurrency(hallSubtotal + platesSubtotal);
    } else if (requestedGuests > 0 && guestRate > 0) {
      hallSubtotal = roundCurrency(hallRate * days);
      coreSubtotal = roundCurrency(hallSubtotal + guestRate * requestedGuests * days);
    } else if (requestedGuests > 1 && pricingUnit.includes('PERSON')) {
      coreSubtotal = roundCurrency(itemPrice * requestedGuests * days);
    } else if (days > 1 && (pricingUnit.includes('DAY') || entity?.itemType !== 'TICKET')) {
      coreSubtotal = roundCurrency(itemPrice * days * qty);
    } else {
      coreSubtotal = roundCurrency(itemPrice * qty);
    }

    return {
      quote: {
        serviceBaseAmount: roundCurrency(coreSubtotal + addOnsSubtotal),
        hallSubtotal,
        platesSubtotal,
        addOnsSubtotal,
        bookingOption,
        hallIncluded: hallSubtotal === 0 && platesSubtotal > 0,
        resolvedDays: days,
        resolvedGuests: Math.max(1, requestedGuests || qty),
        resolvedVegPlates,
        resolvedNonVegPlates,
        resolvedTotalPlates: totalPlates,
        resolvedMenuType: menuUpper,
        verifiedAddOns,
        verifiedPackage: null,
      },
    };
  }

  // Venue or PartnerService
  const categoryUpper = entityKind === 'VENUE' ? 'VENUE' : String(entity?.category || 'SERVICE').toUpperCase();
  const isVenueEntity = categoryUpper === 'VENUE' || entityKind === 'VENUE';
  const isCateringOrRestaurant =
    categoryUpper.includes('CATER') || categoryUpper === 'RESTAURANT' || categoryUpper === 'RESTRO' || String(entity?.pricingUnit || '').toUpperCase() === 'PER_PLATE';

  const { venueBookingMode, hallIncludedWithPlates, policy, inferredPlateFromUnit } = resolveEntityBookingMode(entity);

  // Per-celebration pricing overrides ONLY apply baseHallPrice for VENUE entities
  const celebPricingMap = parsePolicy(entity?.celebrationPricing);
  const celebKey = input.celebrationType ? String(input.celebrationType).trim().toUpperCase() : '';
  const celebOverride = celebKey && celebPricingMap[celebKey] ? celebPricingMap[celebKey] : null;

  const baseEntityPrice = Number(entity?.price ?? entity?.pricing ?? 0);
  const rawHallRate = isVenueEntity
    ? Number(celebOverride?.baseHallPrice ?? entity?.baseHallPrice ?? (venueBookingMode === 'FULL_VENUE' ? baseEntityPrice : 0))
    : 0;
  const vegRate = Number(celebOverride?.pricePerPlateVeg ?? entity?.pricePerPlateVeg ?? entity?.pricePerPlate ?? inferredPlateFromUnit ?? (isCateringOrRestaurant ? baseEntityPrice : 0));
  const nonVegRate = Number(celebOverride?.pricePerPlateNonVeg ?? entity?.pricePerPlateNonVeg ?? 0) || vegRate;

  const minGuests = Math.max(1, Number(entity?.minGuests || policy?.minGuests || 1));
  const maxGuests = Math.max(minGuests, Number(entity?.maxGuests || entity?.capacity || 5000));

  if (requestedGuests > maxGuests) {
    return { error: `Maximum guest capacity for this listing is ${maxGuests}.` };
  }

  const requestedOption = String(input.bookingOption || '').toUpperCase();
  let effectiveOption: ComputedQuote['bookingOption'] = 'DEFAULT';

  if (isVenueEntity) {
    if (venueBookingMode === 'FULL_VENUE') {
      effectiveOption = 'FULL_VENUE';
    } else if (venueBookingMode === 'PER_PLATE') {
      effectiveOption = 'PER_PLATE';
    } else if (requestedOption === 'FULL_VENUE') {
      effectiveOption = 'FULL_VENUE';
    } else if (requestedOption === 'PER_PLATE' || totalPlates > 0) {
      effectiveOption = 'PER_PLATE';
    } else {
      effectiveOption = rawHallRate > 0 ? 'FULL_VENUE' : 'PER_PLATE';
    }
  } else if (verifiedPackage) {
    effectiveOption = 'PACKAGE';
  } else if (isCateringOrRestaurant && (vegRate > 0 || nonVegRate > 0)) {
    effectiveOption = 'PER_PLATE';
  }

  let hallSubtotal = 0;
  let platesSubtotal = 0;
  let finalVegPlates = resolvedVegPlates;
  let finalNonVegPlates = resolvedNonVegPlates;
  let finalTotalPlates = totalPlates;

  if (effectiveOption === 'FULL_VENUE') {
    const unitHall = rawHallRate > 0 ? rawHallRate : baseEntityPrice;
    if (unitHall <= 0) {
      return { error: 'Full venue rate is not configured for this listing.' };
    }
    hallSubtotal = roundCurrency(unitHall * days);
    finalVegPlates = 0;
    finalNonVegPlates = 0;
    finalTotalPlates = 0;
  } else if (effectiveOption === 'PER_PLATE') {
    if (vegRate <= 0 && nonVegRate <= 0) {
      return { error: 'Per-plate rate is not configured for this listing.' };
    }
    if (finalTotalPlates <= 0) {
      return { error: `Please select at least ${minGuests} catering plate(s) for per-plate booking.` };
    }
    if (finalTotalPlates < minGuests) {
      return { error: `Minimum ${minGuests} plates/guests are required for per-plate booking.` };
    }
    if (finalTotalPlates > maxGuests) {
      return { error: `Maximum capacity is ${maxGuests} plates/guests.` };
    }
    // Re-sync veg/non-veg breakdown if caller omitted counts
    if (finalVegPlates === 0 && finalNonVegPlates === 0) {
      if (menuUpper === 'NON_VEG') finalNonVegPlates = finalTotalPlates;
      else finalVegPlates = finalTotalPlates;
    }
    const vegCost = toPaise(vegRate) * finalVegPlates;
    const nonVegCost = toPaise(nonVegRate) * finalNonVegPlates;
    platesSubtotal = toRupees((vegCost + nonVegCost) * days);
    hallSubtotal = isVenueEntity && !hallIncludedWithPlates ? roundCurrency(rawHallRate * days) : 0;
  } else if (verifiedPackage) {
    hallSubtotal = roundCurrency(verifiedPackage.price * days);
  } else {
    if (requestedGuests > 0 && requestedGuests < minGuests) {
      return { error: `Minimum ${minGuests} guests are required for this reservation.` };
    }
    const pricingUnit = String(entity?.pricingUnit || 'PER_EVENT').toUpperCase();
    if (pricingUnit === 'PER_PERSON') {
      const pax = Math.max(1, requestedGuests || qty);
      hallSubtotal = roundCurrency(baseEntityPrice * pax * days);
    } else if (pricingUnit === 'PER_DAY' || pricingUnit === 'PER_EVENT') {
      hallSubtotal = roundCurrency(baseEntityPrice * days * qty);
    } else {
      hallSubtotal = roundCurrency(baseEntityPrice * Math.max(1, qty));
    }
  }

  const serviceBaseAmount = roundCurrency(hallSubtotal + platesSubtotal + addOnsSubtotal);
  if (serviceBaseAmount <= 0) {
    return { error: 'Calculated booking amount must be greater than ₹0.' };
  }

  return {
    quote: {
      serviceBaseAmount,
      hallSubtotal,
      platesSubtotal,
      addOnsSubtotal,
      bookingOption: effectiveOption,
      hallIncluded: effectiveOption === 'PER_PLATE' && hallSubtotal === 0 && isVenueEntity,
      resolvedDays: days,
      resolvedGuests: Math.max(1, requestedGuests || finalTotalPlates || qty),
      resolvedVegPlates: finalVegPlates,
      resolvedNonVegPlates: finalNonVegPlates,
      resolvedTotalPlates: finalTotalPlates,
      resolvedMenuType: menuUpper,
      verifiedAddOns,
      verifiedPackage,
    },
  };
}

/**
 * Computes transparent customer payable breakdown (0% platform fee; 2.36% gateway fee applied ONLY on online payment portion).
 */
export function calculatePayableBreakdown(params: {
  serviceBaseAmount: number;
  discountAmount?: number;
  walletDeducted?: number;
  paymentMode?: string;
  eventGst?: number;
}): FinalPayableBreakdown {
  const serviceBaseAmount = roundCurrency(params.serviceBaseAmount);
  const discountAmount = Math.min(serviceBaseAmount, Math.max(0, roundCurrency(params.discountAmount || 0)));
  const afterPromo = Math.max(0, roundCurrency(serviceBaseAmount - discountAmount));
  const eventGst = Math.max(0, roundCurrency(params.eventGst || 0));
  const grossWithEventGst = roundCurrency(afterPromo + eventGst);

  const requestedToken = String(params.paymentMode || '').toUpperCase() === 'TOKEN';
  const tokenAllowed = grossWithEventGst > TOKEN_ELIGIBLE_MIN_TOTAL;
  const effectiveMode: 'FULL' | 'TOKEN' = requestedToken && tokenAllowed ? 'TOKEN' : 'FULL';

  const walletDeducted = Math.min(grossWithEventGst, Math.max(0, roundCurrency(params.walletDeducted || 0)));
  const netServiceValue = Math.max(0, roundCurrency(grossWithEventGst - walletDeducted));

  // For TOKEN bookings, split token BEFORE gateway charge, and apply 2.36% gateway fee strictly on the online payment
  let payableOnlineBeforeGateway = netServiceValue;
  let balanceDue = 0;

  if (effectiveMode === 'TOKEN' && netServiceValue > 0) {
    const rawToken = Math.max(TOKEN_MIN_AMOUNT, Math.round(netServiceValue * TOKEN_PERCENT));
    payableOnlineBeforeGateway = Math.min(netServiceValue, rawToken);
    balanceDue = Math.max(0, roundCurrency(netServiceValue - payableOnlineBeforeGateway));
  }

  const gatewayFee = payableOnlineBeforeGateway > 0 ? roundCurrency(payableOnlineBeforeGateway * GATEWAY_COMMISSION_RATE) : 0;
  const gatewayGst = gatewayFee > 0 ? roundCurrency(gatewayFee * GATEWAY_GST_RATE) : 0;
  const gatewayFeeWithGst = roundCurrency(gatewayFee + gatewayGst);
  const payableNow = roundCurrency(payableOnlineBeforeGateway + gatewayFeeWithGst);

  return {
    serviceBaseAmount,
    discountAmount,
    walletDeducted,
    netServiceValue,
    platformFee: 0,
    gatewayFeeWithGst,
    eventGst,
    paymentMode: effectiveMode,
    fullEventPayable: netServiceValue,
    payableOnlineBeforeGateway,
    payableNow,
    balanceDue,
  };
}

/**
 * Policy-compliant cancellation refund percentage based on hours remaining to event and cancellationPolicy.
 */
export function calculateCancellationRefund(params: {
  paidAmount: number;
  walletUsed: number;
  eventDate: Date | string;
  cancellationPolicy?: string;
  cancelledBy: 'USER' | 'PARTNER' | 'ADMIN';
}) {
  const paidTotal = Math.max(0, roundCurrency(params.paidAmount + params.walletUsed));
  if (paidTotal <= 0) {
    return { refundPercent: 0, refundAmount: 0, policyApplied: params.cancellationPolicy || 'FLEXIBLE' };
  }

  // Partner or Admin cancellations always trigger 100% refund
  if (params.cancelledBy === 'PARTNER' || params.cancelledBy === 'ADMIN') {
    return {
      refundPercent: 100,
      refundAmount: paidTotal,
      policyApplied: 'FULL_PARTNER_OR_ADMIN_CANCEL',
    };
  }

  const policy = String(params.cancellationPolicy || 'FLEXIBLE').toUpperCase();
  const eventMs = new Date(params.eventDate).getTime();
  const hoursRemaining = isNaN(eventMs) ? 72 : (eventMs - Date.now()) / (1000 * 60 * 60);

  let refundPercent = 100;
  if (policy === 'STRICT') {
    if (hoursRemaining >= 14 * 24) refundPercent = 75;
    else if (hoursRemaining >= 7 * 24) refundPercent = 50;
    else refundPercent = 0;
  } else if (policy === 'MODERATE') {
    if (hoursRemaining >= 7 * 24) refundPercent = 100;
    else if (hoursRemaining >= 48) refundPercent = 50;
    else refundPercent = 25;
  } else {
    // FLEXIBLE
    if (hoursRemaining >= 48) refundPercent = 100;
    else if (hoursRemaining >= 24) refundPercent = 75;
    else refundPercent = 50;
  }

  const refundAmount = roundCurrency((paidTotal * refundPercent) / 100);
  return { refundPercent, refundAmount, policyApplied: policy };
}
