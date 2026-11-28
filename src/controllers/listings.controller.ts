import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import { processUploadedImages } from '../services/imageStorage.service';
import { sendSafeError } from '../utils/prismaErrors';
import { resolveEntityBookingMode } from '../services/pricing.service';

function normalizeStringArray(val: any): string[] {
  if (Array.isArray(val)) return Array.from(new Set(val.map((s) => String(s || '').trim()).filter(Boolean)));
  if (typeof val === 'string') return Array.from(new Set(val.split(',').map((s) => s.trim()).filter(Boolean)));
  return [];
}

function deriveVenueBookingConfig(item: any, policy: any = {}) {
  const { venueBookingMode, hallIncludedWithPlates, inferredPlateFromUnit } = resolveEntityBookingMode(item, policy);
  return { venueBookingMode, hallIncludedWithPlates, inferredPlateFromUnit };
}

// Helper to normalize Venue and PartnerService into a unified Listing shape
function formatListing(item: any, type: 'VENUE' | 'SERVICE') {
  const host = 'happylokam.com';
  const rawImages: string[] = Array.isArray(item.images) ? item.images : [];
  const cleanImages = rawImages
    .filter((img: any) => typeof img === 'string' && img.trim().length > 0)
    .map((img: string) => {
      if (img.startsWith('/uploads/')) {
        return `https://${host}${img}`;
      }
      return img;
    });

  const primaryImage = cleanImages.length > 0 ? cleanImages[0] : (item.imageUrl || '');
  const policyTags = Array.isArray(item.amenitiesPolicy?.tags) ? item.amenitiesPolicy.tags : [];
  const mergedTags = Array.from(new Set([...normalizeStringArray(item.tags), ...normalizeStringArray(policyTags)]));
  const resolvedSubCategory = item.subCategory || item.amenitiesPolicy?.subCategory || null;

  const bookingCfg = deriveVenueBookingConfig(item, item.amenitiesPolicy || {});

  return {
    id: item.id,
    title: item.name,
    name: item.name,
    type,
    category: type === 'VENUE' ? 'VENUE' : (item.category || 'SERVICE'),
    subCategory: resolvedSubCategory,
    tags: mergedTags,
    description: item.description || '',
    city: item.city || item.location || 'Patna',
    location: item.amenitiesPolicy?.fullAddress || item.location || item.city || '',
    price: typeof item.price === 'number' ? item.price : (item.pricing || 0),
    pricing: typeof item.price === 'number' ? item.price : (item.pricing || 0),
    pricingUnit: item.pricingUnit || 'PER_EVENT',
    capacity: item.capacity || item.maxGuests || null,
    images: cleanImages,
    image: primaryImage,
    imageUrl: primaryImage,
    features: Array.isArray(item.features) ? item.features : (Array.isArray(item.amenitiesPolicy?.features) ? item.amenitiesPolicy.features : []),
    supportedCelebrations: item.supportedCelebrations || [],
    celebrationPricing: item.celebrationPricing || null,
    amenitiesPolicy: item.amenitiesPolicy || null,
    addOnServices: item.addOnServices || [],
    packages: item.packages || [],
    mapUrl: item.mapUrl || null,
    latitude: item.latitude || null,
    longitude: item.longitude || null,
    pricePerPlate: item.pricePerPlate || item.pricePerPlateVeg || bookingCfg.inferredPlateFromUnit || null,
    pricePerPlateVeg: item.pricePerPlateVeg || item.pricePerPlate || bookingCfg.inferredPlateFromUnit || null,
    pricePerPlateNonVeg: item.pricePerPlateNonVeg || null,
    baseHallPrice: item.baseHallPrice || 0,
    venueBookingMode: bookingCfg.venueBookingMode,
    hallIncludedWithPlates: bookingCfg.hallIncludedWithPlates,
    minGuests: item.minGuests || item.amenitiesPolicy?.minGuests || 1,
    maxGuests: item.maxGuests || item.capacity || 1000,
    customServices: item.customServices || [],
    status: item.status || 'Active',
    rating: item.rating || 4.9,
    totalBookings: item.totalBookings || 0,
    partnerId: item.partnerId,
    partner: item.partner ? {
      id: item.partner.id,
      hlpId: item.partner.hlpId,
      name: item.partner.name,
      businessName: item.partner.businessName,
      phone: item.partner.phone,
      isVerified: item.partner.isVerified,
      status: item.partner.status,
    } : null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt || item.createdAt,
  };
}

export const createVenue = async (req: Request, res: Response) => {
  try {
    const { name, description, city, location, price, pricing, images, category, subCategory, capacity, features, tags } = req.body;

    // Only PARTNER or ADMIN can create listings
    if (req.user!.role !== 'PARTNER' && req.user!.role !== 'SUPER_ADMIN' && req.user!.role !== 'ADMIN') {
      return res.status(403).json({ success: false, error: 'Unauthorized to create listings' });
    }

    const partnerId = req.user!.role === 'PARTNER' ? req.user!.id : req.body.partnerId;

    if (!partnerId) {
      return res.status(400).json({ success: false, error: 'Partner ID is required' });
    }

    if (!name) {
      return res.status(400).json({ success: false, error: 'Listing name is required' });
    }

    const numericPrice = parseFloat(price || pricing || '0');

    // Partner-uploaded listings go live immediately for instant customer discovery
    const isPartner = req.user!.role === 'PARTNER';
    const initialServiceStatus = 'APPROVED';
    const initialVenueStatus = 'Active';
    const initialIsActive = true;

    const host = req.get('host') || 'happylokam.com';
    const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
    const cleanUploadedImages = processUploadedImages(Array.isArray(images) ? images : [], host, protocol);
    const cleanTags = normalizeStringArray(tags);
    const cleanFeatures = normalizeStringArray(features);
    const cleanSubCategory = subCategory ? String(subCategory).trim() : null;
    const enrichedPolicy = req.body.amenitiesPolicy && typeof req.body.amenitiesPolicy === 'object'
      ? {
        ...req.body.amenitiesPolicy,
        ...(cleanSubCategory ? { subCategory: cleanSubCategory } : {}),
        ...(cleanTags.length > 0 ? { tags: cleanTags } : {}),
        ...(cleanFeatures.length > 0 ? { features: cleanFeatures } : {}),
        ...(location ? { fullAddress: String(location).trim() } : {}),
      }
      : (cleanSubCategory || cleanTags.length > 0 || cleanFeatures.length > 0 || location
        ? {
          ...(cleanSubCategory ? { subCategory: cleanSubCategory } : {}),
          ...(cleanTags.length > 0 ? { tags: cleanTags } : {}),
          ...(cleanFeatures.length > 0 ? { features: cleanFeatures } : {}),
          ...(location ? { fullAddress: String(location).trim() } : {}),
        }
        : null);

    // If category is explicitly a service (like CATERING, DJ, etc.) create PartnerService
    if (category && category !== 'VENUE') {
      const newService = await prisma.partnerService.create({
        data: {
          partnerId,
          name: String(name).trim(),
          description: description ? String(description).trim() : '',
          category: String(category).trim().toUpperCase(),
          subCategory: cleanSubCategory,
          pricing: numericPrice,
          pricingUnit: req.body.pricingUnit || 'PER_EVENT',
          capacity: capacity ? parseInt(capacity) : null,
          minGuests: req.body.minGuests ? parseInt(req.body.minGuests) : 1,
          location: location || city || 'Patna',
          city: city || location || 'Patna',
          images: cleanUploadedImages,
          features: cleanFeatures,
          tags: cleanTags,
          maxGuests: req.body.maxGuests ? parseInt(req.body.maxGuests) : (capacity ? parseInt(capacity) : 1000),
          pricePerPlate: req.body.pricePerPlate ? parseFloat(req.body.pricePerPlate) : (req.body.pricePerPlateVeg ? parseFloat(req.body.pricePerPlateVeg) : null),
          pricePerPlateVeg: req.body.pricePerPlateVeg ? parseFloat(req.body.pricePerPlateVeg) : (req.body.pricePerPlate ? parseFloat(req.body.pricePerPlate) : null),
          pricePerPlateNonVeg: req.body.pricePerPlateNonVeg ? parseFloat(req.body.pricePerPlateNonVeg) : null,
          baseHallPrice: req.body.baseHallPrice !== undefined ? parseFloat(req.body.baseHallPrice) : 0,
          supportedCelebrations: Array.isArray(req.body.supportedCelebrations) ? req.body.supportedCelebrations : [],
          celebrationPricing: req.body.celebrationPricing || null,
          amenitiesPolicy: enrichedPolicy,
          addOnServices: req.body.addOnServices || null,
          customServices: req.body.customServices || null,
          packages: req.body.packages || null,
          mapUrl: req.body.mapUrl ? String(req.body.mapUrl).trim() : null,
          latitude: req.body.latitude ? parseFloat(req.body.latitude) : null,
          longitude: req.body.longitude ? parseFloat(req.body.longitude) : null,
          status: initialServiceStatus,
          isActive: initialIsActive
        },
        include: { partner: true }
      });

      // Notify admin if partner submitted
      if (isPartner) {
        prisma.notification.create({
          data: {
            title: '📋 New Service Published',
            message: `Partner "${newService.partner?.businessName || newService.partner?.name}" published service "${newService.name}".`,
            targetRole: 'ADMIN',
            type: 'IN_APP',
          }
        }).catch(() => { });
      }

      return res.status(201).json({ success: true, data: formatListing(newService, 'SERVICE') });
    }

    // Default to Venue
    const newVenue = await prisma.venue.create({
      data: {
        partnerId,
        name: String(name).trim(),
        description: description ? String(description).trim() : '',
        subCategory: cleanSubCategory,
        tags: cleanTags,
        city: city || location || 'Patna',
        price: numericPrice,
        images: cleanUploadedImages,
        maxGuests: req.body.maxGuests ? parseInt(req.body.maxGuests) : 1000,
        pricePerPlate: req.body.pricePerPlate ? parseFloat(req.body.pricePerPlate) : (req.body.pricePerPlateVeg ? parseFloat(req.body.pricePerPlateVeg) : null),
        pricePerPlateVeg: req.body.pricePerPlateVeg ? parseFloat(req.body.pricePerPlateVeg) : (req.body.pricePerPlate ? parseFloat(req.body.pricePerPlate) : null),
        pricePerPlateNonVeg: req.body.pricePerPlateNonVeg ? parseFloat(req.body.pricePerPlateNonVeg) : null,
        baseHallPrice: req.body.baseHallPrice !== undefined ? parseFloat(req.body.baseHallPrice) : 0,
        supportedCelebrations: Array.isArray(req.body.supportedCelebrations) ? req.body.supportedCelebrations : [],
        celebrationPricing: req.body.celebrationPricing || null,
        amenitiesPolicy: enrichedPolicy,
        addOnServices: req.body.addOnServices || null,
        customServices: req.body.customServices || null,
        packages: req.body.packages || null,
        mapUrl: req.body.mapUrl ? String(req.body.mapUrl).trim() : null,
        latitude: req.body.latitude ? parseFloat(req.body.latitude) : null,
        longitude: req.body.longitude ? parseFloat(req.body.longitude) : null,
        status: initialVenueStatus
      },
      include: { partner: true }
    });

    // Notify admin if partner submitted
    if (isPartner) {
      prisma.notification.create({
        data: {
          title: '📋 New Venue Published',
          message: `Partner "${newVenue.partner?.businessName || newVenue.partner?.name}" published venue "${newVenue.name}".`,
          targetRole: 'ADMIN',
          type: 'IN_APP',
        }
      }).catch(() => { });
    }

    res.status(201).json({ success: true, data: formatListing(newVenue, 'VENUE') });
  } catch (error: any) {
    console.error('Create listing error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

export const getVenues = async (req: Request, res: Response) => {
  try {
    const { city, partnerId, category, celebration, occasion, subCategory, search, q } = req.query;
    const searchQuery = String(search || q || '').trim();
    const celebrationTarget = String(celebration || occasion || '').trim();
    const effectiveCategory = String(category || celebrationTarget || '').trim();

    // 1. Partner filter: If requesting for a specific partner
    if (partnerId) {
      const [venues, services] = await Promise.all([
        prisma.venue.findMany({
          where: { partnerId: String(partnerId) },
          include: { partner: { select: { id: true, hlpId: true, name: true, businessName: true, phone: true, isVerified: true, status: true } } },
          orderBy: { createdAt: 'desc' }
        }),
        prisma.partnerService.findMany({
          where: { partnerId: String(partnerId) },
          include: { partner: { select: { id: true, hlpId: true, name: true, businessName: true, phone: true, isVerified: true, status: true } } },
          orderBy: { createdAt: 'desc' }
        })
      ]);

      const formattedVenues = venues.map(v => formatListing(v, 'VENUE'));
      const formattedServices = services.map(s => formatListing(s, 'SERVICE'));
      const all = [...formattedVenues, ...formattedServices];
      return res.status(200).json({ success: true, data: all, listings: all });
    }

    // 2. Public query with filters (exclude rejected/suspended/inactive items & blocked partners)
    const venueAndClauses: any[] = [
      { status: { in: ['Active', 'Approved', 'PendingApproval'] } },
      { partner: { status: { notIn: ['REJECTED', 'SUSPENDED'] } } },
    ];
    const serviceAndClauses: any[] = [
      { status: { in: ['APPROVED', 'Active', 'PENDING_REVIEW', 'PendingApproval'] } },
      { isActive: true },
      { partner: { status: { notIn: ['REJECTED', 'SUSPENDED'] } } },
    ];

    if (city && city !== 'All') {
      venueAndClauses.push({ city: { contains: String(city), mode: 'insensitive' } });
      serviceAndClauses.push({ city: { contains: String(city), mode: 'insensitive' } });
    }

    // Standard celebration taxonomy mappings
    const CELEBRATION_TAGS: Record<string, string[]> = {
      wedding: ['WEDDING_RECEPTION', 'WEDDING', 'RECEPTION', 'VIVAH', 'MARRIAGE'],
      birthday: ['BIRTHDAY_PARTY', 'BIRTHDAY', 'KIDS_PARTY'],
      haldi: ['HALDI_SANGEET', 'HALDI', 'SANGEET', 'MEHENDI'],
      sangeet: ['HALDI_SANGEET', 'SANGEET', 'MEHENDI'],
      anniversary: ['ANNIVERSARY'],
      bachelor: ['BACHELOR_PARTY', 'BACHELORETTE'],
      kitty: ['KITTY_PARTY'],
      pool: ['POOL_PARTY'],
      corporate: ['CORPORATE_OFFICE_EVENTS', 'CORPORATE', 'CONFERENCE', 'MEETING'],
      cocktail: ['COCKTAIL_DJ_NIGHT', 'DJ_NIGHT', 'PARTY'],
      puja: ['FESTIVE_PUJA_KATHA', 'PUJA', 'KATHA'],
      festive: ['FESTIVE_PUJA_KATHA', 'DANDIYA', 'GARBA'],
      baby: ['BABY_SHOWER', 'NAMING_CEREMONY'],
      reunion: ['REUNION_FAREWELL', 'FAREWELL'],
      date: ['ROMANTIC_DATE_PROPOSAL', 'PROPOSAL', 'CANDLELIGHT'],
      restro: ['RESTAURANT', 'RESTRO', 'CAFE', 'LOUNGE', 'DINING', 'FINE_DINING'],
      restaurant: ['RESTAURANT', 'RESTRO', 'CAFE', 'LOUNGE', 'DINING'],
      catering: ['CATERING', 'FOOD', 'BUFFET', 'ROYAL_BUFFET'],
    };

    const getMatchedCelebrations = (text: string): string[] => {
      const lower = text.toLowerCase();
      const tags: string[] = [text, text.toUpperCase().replace(/\s+/g, '_')];
      for (const [key, aliases] of Object.entries(CELEBRATION_TAGS)) {
        if (lower.includes(key)) {
          tags.push(...aliases);
        }
      }
      return Array.from(new Set(tags));
    };

    if (searchQuery) {
      const celebrationMatches = getMatchedCelebrations(searchQuery);
      venueAndClauses.push({
        OR: [
          { name: { contains: searchQuery, mode: 'insensitive' } },
          { description: { contains: searchQuery, mode: 'insensitive' } },
          { subCategory: { contains: searchQuery, mode: 'insensitive' } },
          { city: { contains: searchQuery, mode: 'insensitive' } },
          { tags: { hasSome: [searchQuery, searchQuery.toLowerCase(), searchQuery.toUpperCase()] } },
          { supportedCelebrations: { hasSome: celebrationMatches } }
        ]
      });
      serviceAndClauses.push({
        OR: [
          { name: { contains: searchQuery, mode: 'insensitive' } },
          { description: { contains: searchQuery, mode: 'insensitive' } },
          { subCategory: { contains: searchQuery, mode: 'insensitive' } },
          { city: { contains: searchQuery, mode: 'insensitive' } },
          { tags: { hasSome: [searchQuery, searchQuery.toLowerCase(), searchQuery.toUpperCase()] } },
          { supportedCelebrations: { hasSome: celebrationMatches } }
        ]
      });
    }

    const catStr = String(effectiveCategory || '').trim();
    const catLower = catStr.toLowerCase();
    const isAll = !catStr || catStr.toUpperCase() === 'ALL';

    const subCatStr = String(subCategory || '').trim();
    if (subCatStr && subCatStr.toUpperCase() !== 'ALL') {
      venueAndClauses.push({
        OR: [
          { subCategory: { contains: subCatStr, mode: 'insensitive' } },
          { name: { contains: subCatStr, mode: 'insensitive' } },
          { tags: { hasSome: [subCatStr, subCatStr.toLowerCase()] } },
        ]
      });
      serviceAndClauses.push({
        OR: [
          { subCategory: { contains: subCatStr, mode: 'insensitive' } },
          { category: { contains: subCatStr.toUpperCase(), mode: 'insensitive' } },
          { name: { contains: subCatStr, mode: 'insensitive' } },
          { description: { contains: subCatStr, mode: 'insensitive' } },
          { tags: { hasSome: [subCatStr, subCatStr.toLowerCase()] } },
        ]
      });
    }

    let fetchVenues = false;
    let fetchServices = false;

    if (isAll) {
      fetchVenues = true;
      fetchServices = true;
    } else if (catLower.includes('cater')) {
      fetchVenues = true;
      fetchServices = true;
      venueAndClauses.push({
        OR: [
          { pricePerPlateVeg: { gt: 0 } },
          { pricePerPlate: { gt: 0 } },
          { name: { contains: 'cater', mode: 'insensitive' } },
          { description: { contains: 'catering', mode: 'insensitive' } }
        ]
      });
      serviceAndClauses.push({
        OR: [
          { category: { contains: 'CATER', mode: 'insensitive' } },
          { name: { contains: 'cater', mode: 'insensitive' } },
          { name: { contains: 'buffet', mode: 'insensitive' } },
          { description: { contains: 'catering', mode: 'insensitive' } }
        ]
      });
    } else if (catLower.includes('restro') || catLower.includes('restaurant') || catLower.includes('cafe')) {
      fetchVenues = true;
      fetchServices = true;
      venueAndClauses.push({
        OR: [
          { name: { contains: 'restro', mode: 'insensitive' } },
          { name: { contains: 'restaurant', mode: 'insensitive' } },
          { name: { contains: 'cafe', mode: 'insensitive' } },
          { name: { contains: 'lounge', mode: 'insensitive' } },
          { description: { contains: 'dining', mode: 'insensitive' } }
        ]
      });
      serviceAndClauses.push({
        OR: [
          { category: { in: ['RESTAURANT', 'RESTRO', 'CAFE', 'LOUNGE', 'DINING'] } },
          { name: { contains: 'restro', mode: 'insensitive' } },
          { name: { contains: 'restaurant', mode: 'insensitive' } },
          { name: { contains: 'cafe', mode: 'insensitive' } },
          { name: { contains: 'lounge', mode: 'insensitive' } }
        ]
      });
    } else if (catLower === 'venue' || catLower === 'venues' || catLower.includes('banquet') || catLower.includes('hall')) {
      fetchVenues = true;
      fetchServices = false;
      venueAndClauses.push({
        OR: [
          { name: { contains: 'banquet', mode: 'insensitive' } },
          { name: { contains: 'hall', mode: 'insensitive' } },
          { name: { contains: 'lawn', mode: 'insensitive' } },
          { name: { contains: 'palace', mode: 'insensitive' } },
          { name: { contains: 'resort', mode: 'insensitive' } },
          { description: { contains: 'venue', mode: 'insensitive' } }
        ]
      });
    } else if (catLower.includes('photo')) {
      fetchVenues = false;
      fetchServices = true;
      serviceAndClauses.push({
        OR: [
          { category: { contains: 'PHOTO', mode: 'insensitive' } },
          { category: { contains: 'CINEMA', mode: 'insensitive' } },
          { name: { contains: 'photo', mode: 'insensitive' } },
          { name: { contains: 'cinema', mode: 'insensitive' } }
        ]
      });
    } else if (catLower.includes('dj') || catLower.includes('sound') || catLower.includes('music')) {
      fetchVenues = false;
      fetchServices = true;
      serviceAndClauses.push({
        OR: [
          { category: { contains: 'DJ', mode: 'insensitive' } },
          { category: { contains: 'MUSIC', mode: 'insensitive' } },
          { name: { contains: 'dj', mode: 'insensitive' } },
          { name: { contains: 'sound', mode: 'insensitive' } }
        ]
      });
    } else if (catLower.includes('decor')) {
      fetchVenues = false;
      fetchServices = true;
      serviceAndClauses.push({
        OR: [
          { category: { contains: 'DECOR', mode: 'insensitive' } },
          { name: { contains: 'decor', mode: 'insensitive' } },
          { name: { contains: 'floral', mode: 'insensitive' } }
        ]
      });
    } else if (catLower.includes('makeup') || catLower.includes('beauty')) {
      fetchVenues = false;
      fetchServices = true;
      serviceAndClauses.push({
        OR: [
          { category: { contains: 'MAKEUP', mode: 'insensitive' } },
          { name: { contains: 'makeup', mode: 'insensitive' } },
          { name: { contains: 'bridal', mode: 'insensitive' } }
        ]
      });
    } else if (catLower.includes('mehndi') || catLower.includes('henna')) {
      fetchVenues = false;
      fetchServices = true;
      serviceAndClauses.push({
        OR: [
          { category: { contains: 'MEHNDI', mode: 'insensitive' } },
          { name: { contains: 'mehndi', mode: 'insensitive' } }
        ]
      });
    } else if (catLower.includes('pandit') || catLower.includes('priest') || catLower.includes('puja')) {
      fetchVenues = false;
      fetchServices = true;
      serviceAndClauses.push({
        OR: [
          { category: { contains: 'PANDIT', mode: 'insensitive' } },
          { category: { contains: 'PRIEST', mode: 'insensitive' } },
          { name: { contains: 'pandit', mode: 'insensitive' } },
          { name: { contains: 'puja', mode: 'insensitive' } }
        ]
      });
    } else if (catLower.includes('package') || catLower.includes('combo')) {
      fetchVenues = true;
      fetchServices = true;
      serviceAndClauses.push({
        OR: [
          { category: { contains: 'PACKAGE', mode: 'insensitive' } },
          { name: { contains: 'package', mode: 'insensitive' } }
        ]
      });
    } else {
      const isCelebrationCat = Object.keys(CELEBRATION_TAGS).some(key => catLower.includes(key));
      if (isCelebrationCat) {
        fetchVenues = true;
        fetchServices = true;
        const celebMatches = getMatchedCelebrations(catStr);
        venueAndClauses.push({
          OR: [
            { supportedCelebrations: { hasSome: celebMatches } },
            { name: { contains: catStr, mode: 'insensitive' } },
            { description: { contains: catStr, mode: 'insensitive' } }
          ]
        });
        serviceAndClauses.push({
          OR: [
            { supportedCelebrations: { hasSome: celebMatches } },
            { name: { contains: catStr, mode: 'insensitive' } },
            { description: { contains: catStr, mode: 'insensitive' } }
          ]
        });
      } else {
        fetchVenues = true;
        fetchServices = true;
        venueAndClauses.push({
          OR: [{ name: { contains: catStr, mode: 'insensitive' } }]
        });
        serviceAndClauses.push({
          OR: [
            { category: { contains: catStr.toUpperCase(), mode: 'insensitive' } },
            { name: { contains: catStr, mode: 'insensitive' } }
          ]
        });
      }
    }

    const reqLimit = req.query.limit ? Math.min(200, Math.max(1, parseInt(String(req.query.limit), 10) || 100)) : undefined;

    const [venues, services] = await Promise.all([
      fetchVenues ? prisma.venue.findMany({
        where: { AND: venueAndClauses },
        include: { partner: { select: { id: true, hlpId: true, name: true, businessName: true, phone: true, isVerified: true, status: true } } },
        orderBy: { createdAt: 'desc' },
        ...(reqLimit ? { take: reqLimit } : {}),
      }) : Promise.resolve([]),
      fetchServices ? prisma.partnerService.findMany({
        where: { AND: serviceAndClauses },
        include: { partner: { select: { id: true, hlpId: true, name: true, businessName: true, phone: true, isVerified: true, status: true } } },
        orderBy: { createdAt: 'desc' },
        ...(reqLimit ? { take: reqLimit } : {}),
      }) : Promise.resolve([])
    ]);

    const formattedVenues = venues.map(v => formatListing(v, 'VENUE'));
    const formattedServices = services.map(s => formatListing(s, 'SERVICE'));
    const allCombined = [...formattedVenues, ...formattedServices];
    const all = reqLimit ? allCombined.slice(0, reqLimit) : allCombined;

    res.status(200).json({ success: true, data: all, listings: all });
  } catch (error: any) {
    console.error('getVenues error:', error);
    return sendSafeError(res, error, 'Failed to fetch listings.');
  }
};

export const getVenueById = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);

    // Try finding in Venue table first
    const venue = await prisma.venue.findFirst({
      where: {
        OR: [
          { id },
          { name: { equals: id.replace(/-/g, ' '), mode: 'insensitive' } }
        ]
      },
      include: {
        partner: {
          select: { id: true, hlpId: true, name: true, businessName: true, phone: true, isVerified: true, status: true }
        }
      }
    });

    if (venue) {
      const formatted = formatListing(venue, 'VENUE');
      return res.status(200).json({ success: true, data: formatted, listing: formatted });
    }

    // Try finding in PartnerService table
    const service = await prisma.partnerService.findFirst({
      where: {
        OR: [
          { id },
          { name: { equals: id.replace(/-/g, ' '), mode: 'insensitive' } }
        ]
      },
      include: {
        partner: {
          select: { id: true, hlpId: true, name: true, businessName: true, phone: true, isVerified: true, status: true }
        }
      }
    });

    if (service) {
      const formatted = formatListing(service, 'SERVICE');
      return res.status(200).json({ success: true, data: formatted, listing: formatted });
    }

    // Fallback 1: Check CustomSectionItem (Trending / Admin Sections)
    const sectionItem: any = await (prisma as any).customSectionItem.findUnique({
      where: { id },
      include: {
        section: { select: { id: true, title: true, subtitle: true, tag: true } },
        category: { select: { id: true, name: true, image: true } },
      },
    }).catch(() => null);

    if (sectionItem && sectionItem.isActive) {
      const host = 'happylokam.com';
      const resolvedImg = sectionItem.image?.startsWith('/uploads/') ? `https://${host}${sectionItem.image}` : (sectionItem.image || '');
      const policy = (sectionItem.amenitiesPolicy as any) || {};
      const bookingCfg = deriveVenueBookingConfig(sectionItem, policy);
      const formatted = {
        id: sectionItem.id,
        title: sectionItem.title,
        name: sectionItem.title,
        subtitle: sectionItem.subtitle || sectionItem.badge || '',
        type: 'SECTION_ITEM',
        itemType: sectionItem.itemType || 'BOOKING',
        category: sectionItem.category?.name || sectionItem.section?.title || sectionItem.badge || 'FEATURED',
        subCategory: policy.subCategory || sectionItem.badge || null,
        badge: sectionItem.badge || 'Featured',
        tags: Array.isArray(sectionItem.tags) ? sectionItem.tags : [],
        description: sectionItem.description || '',
        city: sectionItem.location || 'Patna',
        location: sectionItem.location || 'Bihar, India',
        price: sectionItem.price || 0,
        pricing: sectionItem.price || 0,
        priceUnit: sectionItem.priceUnit || 'per booking',
        pricingUnit: sectionItem.priceUnit || 'per booking',
        capacity: sectionItem.maxGuests || sectionItem.totalSlots || 100,
        minGuests: sectionItem.minGuests || 1,
        maxGuests: sectionItem.maxGuests || sectionItem.totalSlots || 500,
        pricePerPlate: sectionItem.pricePerPlate || sectionItem.pricePerPlateVeg || null,
        pricePerPlateVeg: sectionItem.pricePerPlateVeg || sectionItem.pricePerPlate || null,
        pricePerPlateNonVeg: sectionItem.pricePerPlateNonVeg || null,
        baseHallPrice: sectionItem.baseHallPrice || 0,
        venueBookingMode: bookingCfg.venueBookingMode,
        hallIncludedWithPlates: bookingCfg.hallIncludedWithPlates,
        pricePerGuest: sectionItem.pricePerGuest || null,
        images: resolvedImg ? [resolvedImg] : [],
        image: resolvedImg,
        imageUrl: resolvedImg,
        features: Array.isArray(sectionItem.features) ? sectionItem.features : [],
        availableDates: sectionItem.availableDates || [],
        availableTimes: sectionItem.availableTimes || ['10:00 AM - 02:00 PM', '02:30 PM - 06:30 PM', '07:00 PM - 11:30 PM'],
        blackoutDates: sectionItem.blackoutDates || [],
        supportedCelebrations: sectionItem.supportedCelebrations || [],
        celebrationPricing: sectionItem.celebrationPricing || null,
        amenitiesPolicy: sectionItem.amenitiesPolicy || null,
        addOnServices: sectionItem.addOnServices || [],
        customServices: sectionItem.customServices || [],
        packages: sectionItem.packages || [],
        mapUrl: sectionItem.mapUrl || null,
        latitude: sectionItem.latitude || null,
        longitude: sectionItem.longitude || null,
        rating: sectionItem.rating || 4.9,
        totalBookings: sectionItem.bookedSlots || sectionItem.reviews || 0,
        partnerId: sectionItem.partnerId || null,
        status: 'Active',
        createdAt: sectionItem.createdAt,
      };
      return res.status(200).json({ success: true, data: formatted, listing: formatted });
    }

    // Fallback 2: Check UpcomingEvent
    const upcomingEvent: any = await (prisma as any).upcomingEvent.findUnique({ where: { id } }).catch(() => null);
    if (upcomingEvent && upcomingEvent.status !== 'INACTIVE') {
      const host = 'happylokam.com';
      const resolvedImg = upcomingEvent.imageUrl?.startsWith('/uploads/') ? `https://${host}${upcomingEvent.imageUrl}` : (upcomingEvent.imageUrl || '');
      const formatted = {
        id: upcomingEvent.id,
        title: upcomingEvent.title,
        name: upcomingEvent.title,
        type: 'EVENT_PASS',
        itemType: 'TICKET',
        category: upcomingEvent.category || 'PACKAGE',
        subCategory: upcomingEvent.category || null,
        tags: [upcomingEvent.category, upcomingEvent.location].filter(Boolean),
        description: upcomingEvent.description || '',
        city: upcomingEvent.location || 'Patna',
        location: upcomingEvent.location || 'Patna',
        price: upcomingEvent.price || 499,
        pricing: upcomingEvent.price || 499,
        priceUnit: 'per pass',
        capacity: upcomingEvent.totalTickets || 500,
        maxGuests: upcomingEvent.totalTickets || 500,
        images: resolvedImg ? [resolvedImg] : [],
        image: resolvedImg,
        imageUrl: resolvedImg,
        features: Array.isArray(upcomingEvent.features) ? upcomingEvent.features : [],
        availableDates: upcomingEvent.date ? [new Date(upcomingEvent.date).toISOString().split('T')[0]] : [],
        ticketTiers: upcomingEvent.ticketTiers || null,
        rating: 4.9,
        status: upcomingEvent.status || 'Active',
        createdAt: upcomingEvent.createdAt,
      };
      return res.status(200).json({ success: true, data: formatted, listing: formatted });
    }

    return res.status(404).json({ success: false, error: 'Listing not found.' });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

export const updateVenue = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const data: any = { ...req.body };
    delete data.id;
    delete data.createdAt;
    delete data.updatedAt;
    delete data.partner;

    const host = req.get('host') || 'happylokam.com';
    const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';

    // Persist any base64 images to physical storage and keep only valid uploaded photos
    let processedImages: string[] | undefined;
    if (data.images !== undefined) {
      processedImages = processUploadedImages(Array.isArray(data.images) ? data.images : [], host, protocol);
    }

    const parseStringValue = (val: any): string => {
      if (!val) return '';
      if (typeof val === 'object') {
        return val.city || val.name || val.address || val.title || '';
      }
      return String(val).trim();
    };

    // Check if it's a venue
    const venue = await prisma.venue.findUnique({ where: { id } });
    if (venue) {
      if (req.user!.role !== 'ADMIN' && req.user!.role !== 'SUPER_ADMIN' && req.user!.id !== venue.partnerId) {
        return res.status(403).json({ success: false, error: 'Unauthorized to update this venue' });
      }

      const venueUpdateData: any = {};
      if (data.name !== undefined) venueUpdateData.name = parseStringValue(data.name);
      if (data.description !== undefined) venueUpdateData.description = parseStringValue(data.description);
      if (data.subCategory !== undefined) venueUpdateData.subCategory = data.subCategory ? String(data.subCategory).trim() : null;
      if (data.tags !== undefined) venueUpdateData.tags = normalizeStringArray(data.tags);
      if (data.city !== undefined) venueUpdateData.city = parseStringValue(data.city);
      if (data.location !== undefined && !venueUpdateData.city) venueUpdateData.city = parseStringValue(data.location);
      if (data.price !== undefined) venueUpdateData.price = parseFloat(data.price) || 0;
      else if (data.pricing !== undefined) venueUpdateData.price = parseFloat(data.pricing) || 0;
      if (processedImages !== undefined) venueUpdateData.images = processedImages;
      if (data.mapUrl !== undefined) venueUpdateData.mapUrl = data.mapUrl ? String(data.mapUrl).trim() : null;
      if (data.latitude !== undefined) venueUpdateData.latitude = data.latitude !== null && data.latitude !== '' ? parseFloat(data.latitude) : null;
      if (data.longitude !== undefined) venueUpdateData.longitude = data.longitude !== null && data.longitude !== '' ? parseFloat(data.longitude) : null;
      if (data.maxGuests !== undefined) venueUpdateData.maxGuests = parseInt(data.maxGuests) || 1000;
      else if (data.capacity !== undefined) venueUpdateData.maxGuests = parseInt(data.capacity) || 1000;
      if (data.pricePerPlate !== undefined) venueUpdateData.pricePerPlate = Number(data.pricePerPlate) > 0 ? parseFloat(data.pricePerPlate) : null;
      if (data.pricePerPlateVeg !== undefined) {
        const vegParsed = parseFloat(data.pricePerPlateVeg);
        venueUpdateData.pricePerPlateVeg = vegParsed > 0 ? vegParsed : null;
        if (data.pricePerPlate === undefined) venueUpdateData.pricePerPlate = vegParsed > 0 ? vegParsed : null;
      }
      if (data.pricePerPlateNonVeg !== undefined) {
        const nonVegParsed = parseFloat(data.pricePerPlateNonVeg);
        venueUpdateData.pricePerPlateNonVeg = nonVegParsed > 0 ? nonVegParsed : null;
      }
      if (data.baseHallPrice !== undefined) venueUpdateData.baseHallPrice = data.baseHallPrice !== null && data.baseHallPrice !== '' ? parseFloat(data.baseHallPrice) : 0;
      if (data.supportedCelebrations !== undefined && Array.isArray(data.supportedCelebrations)) venueUpdateData.supportedCelebrations = data.supportedCelebrations;
      if (data.celebrationPricing !== undefined) venueUpdateData.celebrationPricing = data.celebrationPricing;
      if (data.amenitiesPolicy !== undefined || data.tags !== undefined || data.subCategory !== undefined || data.venueBookingMode !== undefined || data.hallIncludedWithPlates !== undefined) {
        const prevPolicy = (venue.amenitiesPolicy as any) || {};
        venueUpdateData.amenitiesPolicy = {
          ...prevPolicy,
          ...(data.amenitiesPolicy && typeof data.amenitiesPolicy === 'object' ? data.amenitiesPolicy : {}),
          ...(data.subCategory !== undefined ? { subCategory: venueUpdateData.subCategory } : {}),
          ...(data.tags !== undefined ? { tags: venueUpdateData.tags } : {}),
          ...(data.venueBookingMode !== undefined ? { venueBookingMode: data.venueBookingMode } : {}),
          ...(data.hallIncludedWithPlates !== undefined ? { hallIncludedWithPlates: Boolean(data.hallIncludedWithPlates) } : {}),
          ...(data.location !== undefined ? { fullAddress: parseStringValue(data.location) } : {}),
        };
      }
      if (data.addOnServices !== undefined) venueUpdateData.addOnServices = data.addOnServices;
      if (data.customServices !== undefined) venueUpdateData.customServices = data.customServices;
      if (data.packages !== undefined) venueUpdateData.packages = data.packages;
      const isAdminCaller = req.user!.role === 'ADMIN' || req.user!.role === 'SUPER_ADMIN';
      venueUpdateData.status = isAdminCaller && data.status ? data.status : (venue.status === 'PendingApproval' ? 'Active' : venue.status || 'Active');

      const updated = await prisma.venue.update({
        where: { id },
        data: venueUpdateData,
        include: { partner: true }
      });
      return res.status(200).json({ success: true, data: formatListing(updated, 'VENUE') });
    }

    // Check if it's a partner service
    const service = await prisma.partnerService.findUnique({ where: { id } });
    if (service) {
      if (req.user!.role !== 'ADMIN' && req.user!.role !== 'SUPER_ADMIN' && req.user!.id !== service.partnerId) {
        return res.status(403).json({ success: false, error: 'Unauthorized to update this service' });
      }

      const serviceUpdateData: any = {};
      if (data.name !== undefined) serviceUpdateData.name = String(data.name).trim();
      if (data.description !== undefined) serviceUpdateData.description = String(data.description).trim();
      if (data.category !== undefined) serviceUpdateData.category = String(data.category).trim().toUpperCase();
      if (data.subCategory !== undefined) serviceUpdateData.subCategory = data.subCategory ? String(data.subCategory).trim() : null;
      if (data.pricing !== undefined) serviceUpdateData.pricing = parseFloat(data.pricing) || 0;
      else if (data.price !== undefined) serviceUpdateData.pricing = parseFloat(data.price) || 0;
      if (data.pricingUnit !== undefined) serviceUpdateData.pricingUnit = data.pricingUnit;
      if (data.capacity !== undefined) serviceUpdateData.capacity = data.capacity ? parseInt(data.capacity) : null;
      if (data.minGuests !== undefined) serviceUpdateData.minGuests = parseInt(data.minGuests) || 1;
      if (data.maxGuests !== undefined) serviceUpdateData.maxGuests = parseInt(data.maxGuests) || 1000;
      if (data.pricePerPlate !== undefined) serviceUpdateData.pricePerPlate = Number(data.pricePerPlate) > 0 ? parseFloat(data.pricePerPlate) : null;
      if (data.pricePerPlateVeg !== undefined) {
        const vegParsed = parseFloat(data.pricePerPlateVeg);
        serviceUpdateData.pricePerPlateVeg = vegParsed > 0 ? vegParsed : null;
        if (data.pricePerPlate === undefined) serviceUpdateData.pricePerPlate = vegParsed > 0 ? vegParsed : null;
      }
      if (data.pricePerPlateNonVeg !== undefined) {
        const nonVegParsed = parseFloat(data.pricePerPlateNonVeg);
        serviceUpdateData.pricePerPlateNonVeg = nonVegParsed > 0 ? nonVegParsed : null;
      }
      if (data.baseHallPrice !== undefined) serviceUpdateData.baseHallPrice = data.baseHallPrice !== null && data.baseHallPrice !== '' ? parseFloat(data.baseHallPrice) : 0;
      if (data.pricePerGuest !== undefined) serviceUpdateData.pricePerGuest = data.pricePerGuest ? parseFloat(data.pricePerGuest) : null;
      if (data.cancellationPolicy !== undefined) serviceUpdateData.cancellationPolicy = data.cancellationPolicy;
      if (processedImages !== undefined) serviceUpdateData.images = processedImages;
      if (data.documents !== undefined && Array.isArray(data.documents)) serviceUpdateData.documents = data.documents;
      if (data.features !== undefined) serviceUpdateData.features = normalizeStringArray(data.features);
      if (data.tags !== undefined) serviceUpdateData.tags = normalizeStringArray(data.tags);
      if (data.city !== undefined) serviceUpdateData.city = parseStringValue(data.city);
      if (data.location !== undefined) serviceUpdateData.location = parseStringValue(data.location);
      else if (serviceUpdateData.city) serviceUpdateData.location = serviceUpdateData.city;
      if (data.mapUrl !== undefined) serviceUpdateData.mapUrl = data.mapUrl ? String(data.mapUrl).trim() : null;
      if (data.latitude !== undefined) serviceUpdateData.latitude = data.latitude !== null && data.latitude !== '' ? parseFloat(data.latitude) : null;
      if (data.longitude !== undefined) serviceUpdateData.longitude = data.longitude !== null && data.longitude !== '' ? parseFloat(data.longitude) : null;
      if (data.supportedCelebrations !== undefined && Array.isArray(data.supportedCelebrations)) serviceUpdateData.supportedCelebrations = data.supportedCelebrations;
      if (data.celebrationPricing !== undefined) serviceUpdateData.celebrationPricing = data.celebrationPricing;
      if (data.amenitiesPolicy !== undefined || data.tags !== undefined || data.subCategory !== undefined || data.venueBookingMode !== undefined || data.hallIncludedWithPlates !== undefined) {
        const prevPolicy = (service.amenitiesPolicy as any) || {};
        serviceUpdateData.amenitiesPolicy = {
          ...prevPolicy,
          ...(data.amenitiesPolicy && typeof data.amenitiesPolicy === 'object' ? data.amenitiesPolicy : {}),
          ...(data.subCategory !== undefined ? { subCategory: serviceUpdateData.subCategory } : {}),
          ...(data.tags !== undefined ? { tags: serviceUpdateData.tags } : {}),
          ...(data.venueBookingMode !== undefined ? { venueBookingMode: data.venueBookingMode } : {}),
          ...(data.hallIncludedWithPlates !== undefined ? { hallIncludedWithPlates: Boolean(data.hallIncludedWithPlates) } : {}),
        };
      }
      if (data.addOnServices !== undefined) serviceUpdateData.addOnServices = data.addOnServices;
      if (data.customServices !== undefined) serviceUpdateData.customServices = data.customServices;
      if (data.packages !== undefined) serviceUpdateData.packages = data.packages;
      if (data.isActive !== undefined) serviceUpdateData.isActive = Boolean(data.isActive);
      const isAdminCallerSvc = req.user!.role === 'ADMIN' || req.user!.role === 'SUPER_ADMIN';
      if (service.status === 'REJECTED' || service.status === 'SUSPENDED') {
        serviceUpdateData.status = isAdminCallerSvc && data.status ? data.status : service.status;
      } else {
        serviceUpdateData.status = isAdminCallerSvc && data.status ? data.status : 'APPROVED';
      }

      const updated = await prisma.partnerService.update({
        where: { id },
        data: serviceUpdateData,
        include: { partner: true }
      });
      return res.status(200).json({ success: true, data: formatListing(updated, 'SERVICE') });
    }

    return res.status(404).json({ success: false, error: 'Listing not found.' });
  } catch (error: any) {
    console.error('updateVenue error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

export const deleteVenue = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);

    const venue = await prisma.venue.findUnique({ where: { id } });
    if (venue) {
      if (req.user!.role !== 'ADMIN' && req.user!.role !== 'SUPER_ADMIN' && req.user!.id !== venue.partnerId) {
        return res.status(403).json({ success: false, error: 'Unauthorized to delete this venue' });
      }

      // Cleanup associated bookings
      const bookings = await prisma.booking.findMany({ where: { venueId: id }, select: { id: true } });
      const bookingIds = bookings.map(b => b.id);
      if (bookingIds.length > 0) {
        await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: bookingIds } } }).catch(() => { });
        await prisma.payment.deleteMany({ where: { bookingId: { in: bookingIds } } }).catch(() => { });
        await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } }).catch(() => { });
      }

      await prisma.venue.delete({ where: { id } });
      return res.status(200).json({ success: true, message: 'Venue deleted successfully.' });
    }

    const service = await prisma.partnerService.findUnique({ where: { id } });
    if (service) {
      if (req.user!.role !== 'ADMIN' && req.user!.role !== 'SUPER_ADMIN' && req.user!.id !== service.partnerId) {
        return res.status(403).json({ success: false, error: 'Unauthorized to delete this service' });
      }

      await prisma.partnerService.delete({ where: { id } });
      return res.status(200).json({ success: true, message: 'Service deleted successfully.' });
    }

    return res.status(404).json({ success: false, error: 'Listing not found.' });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

export const searchListings = async (req: Request, res: Response) => {
  try {
    const query = String(req.query.q || req.query.query || '').trim();
    const city = String(req.query.city || '').trim();
    const category = String(req.query.category || '').trim();

    const venueFilter: any = {
      status: { in: ['Active', 'Approved', 'PendingApproval'] },
      partner: { status: { notIn: ['REJECTED', 'SUSPENDED'] } },
    };
    const serviceFilter: any = {
      status: { in: ['APPROVED', 'Active', 'PENDING_REVIEW', 'PendingApproval'] },
      isActive: true,
      partner: { status: { notIn: ['REJECTED', 'SUSPENDED'] } },
    };

    if (city && city !== 'All') {
      venueFilter.city = { contains: city, mode: 'insensitive' };
      serviceFilter.city = { contains: city, mode: 'insensitive' };
    }

    if (query) {
      venueFilter.OR = [
        { name: { contains: query, mode: 'insensitive' } },
        { description: { contains: query, mode: 'insensitive' } },
        { city: { contains: query, mode: 'insensitive' } }
      ];
      serviceFilter.OR = [
        { name: { contains: query, mode: 'insensitive' } },
        { description: { contains: query, mode: 'insensitive' } },
        { city: { contains: query, mode: 'insensitive' } }
      ];
    }

    const [venues, services] = await Promise.all([
      (!category || category === 'VENUE' || category === 'ALL') ? prisma.venue.findMany({
        where: venueFilter,
        include: { partner: { select: { id: true, name: true, businessName: true, isVerified: true } } },
        take: 50
      }) : Promise.resolve([]),
      (!category || category !== 'VENUE') ? prisma.partnerService.findMany({
        where: {
          ...serviceFilter,
          ...(category && category !== 'ALL' ? {
            ...(category.toUpperCase().includes('RESTRO') || category.toUpperCase().includes('RESTAURANT')
              ? { category: { in: ['RESTAURANT', 'RESTRO', 'CAFE', 'LOUNGE', 'DINING'] } }
              : category.toUpperCase().includes('CATER')
                ? { category: { contains: 'CATER', mode: 'insensitive' } }
                : { category: { contains: category.toUpperCase(), mode: 'insensitive' } })
          } : {})
        },
        include: { partner: { select: { id: true, name: true, businessName: true, isVerified: true } } },
        take: 50
      }) : Promise.resolve([])
    ]);

    const results = [
      ...venues.map(v => formatListing(v, 'VENUE')),
      ...services.map(s => formatListing(s, 'SERVICE'))
    ];

    const cities = Array.from(new Set(results.map(r => r.city).filter(Boolean)));
    const categories = Array.from(new Set(results.map(r => r.category).filter(Boolean)));

    res.status(200).json({
      success: true,
      data: {
        results,
        facets: { cities, categories },
        total: results.length
      },
      results
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};
