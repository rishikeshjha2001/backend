import { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import prisma from '../lib/prisma';
import { sendSafeError } from '../utils/prismaErrors';
import {
  calculateEntityQuote,
  calculatePayableBreakdown,
  resolveEntityBookingMode,
} from '../services/pricing.service';

// ==========================================
// SECTIONS & CATEGORIES CONTROLLER
// ==========================================

const resolveMediaUrl = (raw?: string | null): string => {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/uploads/')) return `https://happylokam.com${trimmed}`;
  return trimmed;
};

function deriveVenueBookingConfig(item: any, policy: any = {}) {
  const { venueBookingMode, hallIncludedWithPlates, inferredPlateFromUnit } = resolveEntityBookingMode(item, policy);
  return { venueBookingMode, hallIncludedWithPlates, inferredPlateFromUnit };
}

export const formatSectionItem = (item: any) => {
  if (!item) return item;
  const rawTags: string[] = Array.isArray(item.tags) ? item.tags : [];
  const features: string[] = Array.isArray(item.features) && item.features.length > 0 ? [...item.features] : [];
  const availableTimes: string[] = Array.isArray(item.availableTimes) && item.availableTimes.length > 0 ? [...item.availableTimes] : [];
  const cleanTags: string[] = [];
  let badge = item.badge || item.subtitle || '';
  let subCategory: string | null = (item.amenitiesPolicy as any)?.subCategory || null;

  rawTags.forEach((t: string) => {
    if (typeof t === 'string') {
      if (t.startsWith('FEAT:')) {
        const feat = t.substring(5).trim();
        if (!features.includes(feat)) features.push(feat);
      } else if (t.startsWith('TIME:')) {
        const time = t.substring(5).trim();
        if (!availableTimes.includes(time)) availableTimes.push(time);
      } else if (t.startsWith('SUBCAT:')) {
        if (!subCategory) subCategory = t.substring(7).trim();
      } else if (t.startsWith('CORNER:') || t.startsWith('BADGE:')) {
        if (!badge) badge = t.split(':')[1].trim();
      } else if (t.trim()) {
        cleanTags.push(t.trim());
      }
    }
  });

  if (!badge && cleanTags.length > 0) {
    badge = cleanTags[0];
  }

  const resolvedImg = resolveMediaUrl(item.image);
  const policyImages = Array.isArray((item.amenitiesPolicy as any)?.images)
    ? (item.amenitiesPolicy as any).images.map(resolveMediaUrl).filter(Boolean)
    : [];
  const combinedImages = Array.from(new Set([resolvedImg, ...policyImages].filter(Boolean)));

  const bookingCfg = deriveVenueBookingConfig(item, (item.amenitiesPolicy as any) || {});

  return {
    ...item,
    image: combinedImages[0] || '',
    images: combinedImages,
    subCategory,
    badge: badge || '',
    cornerTag: badge || '',
    tag: badge || '',
    features,
    availableTimes: availableTimes.length > 0 ? availableTimes : ['10:00 AM - 02:00 PM', '02:30 PM - 06:30 PM', '07:00 PM - 11:30 PM'],
    availableDates: Array.isArray(item.availableDates) ? item.availableDates : [],
    capacity: item.maxGuests || item.totalSlots || null,
    tags: cleanTags,
    venueBookingMode: bookingCfg.venueBookingMode,
    hallIncludedWithPlates: bookingCfg.hallIncludedWithPlates,
  };
};

// ==========================================
// SECTION CONTROLLERS
// ==========================================

/**
 * GET /api/v1/sections
 * Fetch all active custom sections with their formatted items
 */
export const getAllSections = async (req: Request, res: Response) => {
  try {
    const sections = await (prisma as any).customSection.findMany({
      where: { isActive: true },
      orderBy: [{ order: 'asc' }, { createdAt: 'desc' }],
      include: {
        items: {
          where: { isActive: true },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    const formattedSections = sections.map((sec: any) => ({
      ...sec,
      name: sec.title,
      items: (sec.items || []).map(formatSectionItem),
    }));

    return res.status(200).json({
      success: true,
      data: formattedSections,
    });
  } catch (error: any) {
    console.error('getAllSections error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * GET /api/v1/sections/:id
 */
export const getSectionById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const section = await (prisma as any).customSection.findUnique({
      where: { id },
      include: {
        items: {
          where: { isActive: true },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!section) {
      return res.status(404).json({ success: false, error: 'Section not found' });
    }

    return res.status(200).json({
      success: true,
      data: {
        ...section,
        name: section.title,
        items: (section.items || []).map(formatSectionItem),
      },
    });
  } catch (error: any) {
    console.error('getSectionById error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * POST /api/v1/sections
 * Admin create new section (User prompt: in the section only name asked)
 */
export const createSection = async (req: Request, res: Response) => {
  try {
    const { name, title, subtitle, tag, order } = req.body;
    const finalTitle = (name || title || '').trim();

    if (!finalTitle) {
      return res.status(400).json({ success: false, error: 'Section name is required' });
    }

    const section = await (prisma as any).customSection.create({
      data: {
        title: finalTitle,
        subtitle: subtitle?.trim() || null,
        tag: tag?.trim() || null,
        order: typeof order === 'number' ? order : 0,
        isActive: true,
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Section created successfully',
      data: { ...section, name: section.title },
    });
  } catch (error: any) {
    console.error('createSection error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * PUT /api/v1/sections/:id
 * Admin update section
 */
export const updateSection = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, title, subtitle, tag, order, isActive } = req.body;
    const finalTitle = name !== undefined ? name.trim() : (title !== undefined ? title.trim() : undefined);

    const updated = await (prisma as any).customSection.update({
      where: { id },
      data: {
        ...(finalTitle !== undefined && { title: finalTitle }),
        ...(subtitle !== undefined && { subtitle: subtitle.trim() }),
        ...(tag !== undefined && { tag: tag.trim() }),
        ...(order !== undefined && { order: Number(order) }),
        ...(isActive !== undefined && { isActive: Boolean(isActive) }),
      },
    });

    return res.status(200).json({
      success: true,
      message: 'Section updated successfully',
      data: { ...updated, name: updated.title },
    });
  } catch (error: any) {
    console.error('updateSection error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * DELETE /api/v1/sections/:id
 * Admin delete section
 */
export const deleteSection = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await (prisma as any).customSection.delete({
      where: { id },
    });

    return res.status(200).json({
      success: true,
      message: 'Section and associated items deleted successfully',
    });
  } catch (error: any) {
    console.error('deleteSection error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// ==========================================
// ==========================================
// CATEGORY & SUBCATEGORY CONTROLLERS (3-Tier CRUD)
// ==========================================

const CATEGORIES_DATA_PATH = path.join(process.cwd(), 'data', 'categories_subcategories.json');

function loadLocalCategories(): any[] {
  try {
    if (fs.existsSync(CATEGORIES_DATA_PATH)) {
      const raw = fs.readFileSync(CATEGORIES_DATA_PATH, 'utf-8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {
    console.warn('[section.controller] loadLocalCategories error:', e);
  }
  return [];
}

function saveLocalCategories(cats: any[]) {
  try {
    const dir = path.dirname(CATEGORIES_DATA_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(CATEGORIES_DATA_PATH, JSON.stringify(cats, null, 2), 'utf-8');
  } catch (e) {
    console.warn('[section.controller] saveLocalCategories error:', e);
  }
}

/**
 * GET /api/v1/categories
 * Fetch all active categories with their subcategories and items
 */
export const getAllCategories = async (req: Request, res: Response) => {
  try {
    let categories: any[] = [];
    try {
      categories = await (prisma as any).customCategory.findMany({
        where: { isActive: true },
        orderBy: [{ order: 'asc' }, { createdAt: 'desc' }],
        include: {
          items: {
            where: { isActive: true },
            orderBy: { createdAt: 'desc' },
          },
        },
      });
    } catch (dbErr) {
      console.warn('[getAllCategories] Prisma unreachable, falling back to local file store');
    }

    const localCats = loadLocalCategories();

    if (categories.length > 0) {
      const formatted = categories.map((cat: any) => {
        const foundLocal = localCats.find(
          (l: any) => l.id === cat.id || (l.name && cat.name && l.name.toLowerCase() === cat.name.toLowerCase())
        );
        return {
          ...cat,
          subCategories: foundLocal?.subCategories || [],
          items: (cat.items || []).map(formatSectionItem),
        };
      });

      return res.status(200).json({
        success: true,
        data: formatted,
      });
    }

    // Fallback to localCats if database had no entries or was offline
    const formattedLocal = localCats.map((cat: any) => ({
      ...cat,
      items: (cat.items || []).map(formatSectionItem),
    }));

    return res.status(200).json({
      success: true,
      data: formattedLocal,
    });
  } catch (error: any) {
    console.error('getAllCategories error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * GET /api/v1/categories/:id
 */
export const getCategoryById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    let category: any = null;
    try {
      category = await (prisma as any).customCategory.findUnique({
        where: { id },
        include: {
          items: {
            where: { isActive: true },
            orderBy: { createdAt: 'desc' },
          },
        },
      });
    } catch (dbErr) {}

    const localCats = loadLocalCategories();
    const foundLocal = localCats.find((l: any) => l.id === id);

    if (category) {
      return res.status(200).json({
        success: true,
        data: {
          ...category,
          subCategories: foundLocal?.subCategories || [],
          items: (category.items || []).map(formatSectionItem),
        },
      });
    }

    if (foundLocal) {
      return res.status(200).json({
        success: true,
        data: {
          ...foundLocal,
          items: (foundLocal.items || []).map(formatSectionItem),
        },
      });
    }

    return res.status(404).json({ success: false, error: 'Category not found' });
  } catch (error: any) {
    console.error('getCategoryById error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * POST /api/v1/categories
 * Admin create new category
 */
export const createCategory = async (req: Request, res: Response) => {
  try {
    const { name, image, tag, order, subCategories } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Category name is required' });
    }

    if (!image || !image.trim()) {
      return res.status(400).json({ success: false, error: 'Category image is required' });
    }

    let category: any = null;
    try {
      category = await (prisma as any).customCategory.create({
        data: {
          name: name.trim(),
          image: image.trim(),
          tag: tag?.trim() || null,
          order: typeof order === 'number' ? order : 0,
          isActive: true,
        },
      });
    } catch (dbErr) {
      console.warn('[createCategory] Prisma create fallback:', (dbErr as any)?.message);
    }

    const newCatId = category?.id || `cat_${Date.now()}`;
    const newCategoryRecord = {
      id: newCatId,
      name: name.trim(),
      image: image.trim(),
      tag: tag?.trim() || null,
      order: typeof order === 'number' ? order : 0,
      isActive: true,
      createdAt: new Date().toISOString(),
      subCategories: Array.isArray(subCategories) ? subCategories : [],
      items: [],
    };

    const localCats = loadLocalCategories();
    localCats.push(newCategoryRecord);
    saveLocalCategories(localCats);

    return res.status(201).json({
      success: true,
      message: 'Category created successfully',
      data: newCategoryRecord,
    });
  } catch (error: any) {
    console.error('createCategory error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * PUT /api/v1/categories/:id
 */
export const updateCategory = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, image, tag, order, isActive, subCategories } = req.body;

    try {
      await (prisma as any).customCategory.update({
        where: { id },
        data: {
          ...(name !== undefined && { name: name.trim() }),
          ...(image !== undefined && { image: image.trim() }),
          ...(tag !== undefined && { tag: tag.trim() }),
          ...(order !== undefined && { order: Number(order) }),
          ...(isActive !== undefined && { isActive: Boolean(isActive) }),
        },
      });
    } catch (dbErr) {
      console.warn('[updateCategory] Prisma update fallback:', (dbErr as any)?.message);
    }

    const localCats = loadLocalCategories();
    const idx = localCats.findIndex((c: any) => c.id === id);
    if (idx >= 0) {
      localCats[idx] = {
        ...localCats[idx],
        ...(name !== undefined && { name: name.trim() }),
        ...(image !== undefined && { image: image.trim() }),
        ...(tag !== undefined && { tag: tag.trim() }),
        ...(order !== undefined && { order: Number(order) }),
        ...(isActive !== undefined && { isActive: Boolean(isActive) }),
        ...(subCategories !== undefined && { subCategories }),
      };
      saveLocalCategories(localCats);
    }

    return res.status(200).json({
      success: true,
      message: 'Category updated successfully',
      data: idx >= 0 ? localCats[idx] : { id, name, image, tag, order },
    });
  } catch (error: any) {
    console.error('updateCategory error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * DELETE /api/v1/categories/:id
 */
export const deleteCategory = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    try {
      await (prisma as any).customCategory.delete({
        where: { id },
      });
    } catch (dbErr) {
      console.warn('[deleteCategory] Prisma delete fallback:', (dbErr as any)?.message);
    }

    const localCats = loadLocalCategories().filter((c: any) => c.id !== id);
    saveLocalCategories(localCats);

    return res.status(200).json({
      success: true,
      message: 'Category deleted successfully',
    });
  } catch (error: any) {
    console.error('deleteCategory error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * DELETE /api/v1/categories/clear/all
 * Clear all categories and subcategories so admin can start fresh
 */
export const clearAllCategories = async (req: Request, res: Response) => {
  try {
    try {
      await (prisma as any).customSectionItem.deleteMany({
        where: { categoryId: { not: null } },
      });
      await (prisma as any).customCategory.deleteMany({});
    } catch (dbErr) {
      console.warn('[clearAllCategories] Prisma deleteMany fallback:', (dbErr as any)?.message);
    }

    saveLocalCategories([]);

    return res.status(200).json({
      success: true,
      message: 'All categories and subcategories have been cleared successfully. You can now add fresh ones!',
    });
  } catch (error: any) {
    console.error('clearAllCategories error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * POST /api/v1/categories/:categoryId/subcategories
 * Add SubCategory to a Category
 */
export const createSubCategory = async (req: Request, res: Response) => {
  try {
    const { categoryId } = req.params;
    const { name, icon, image, tagline, categoryKey, order } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Subcategory name is required' });
    }

    const newSub = {
      id: `sub_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      name: name.trim(),
      icon: icon?.trim() || '✨',
      image: image?.trim() || '',
      tagline: tagline?.trim() || '',
      categoryKey: categoryKey?.trim() || 'GENERAL',
      order: typeof order === 'number' ? order : 0,
      createdAt: new Date().toISOString(),
    };

    const localCats = loadLocalCategories();
    const catIdx = localCats.findIndex((c: any) => c.id === categoryId);
    if (catIdx >= 0) {
      if (!Array.isArray(localCats[catIdx].subCategories)) {
        localCats[catIdx].subCategories = [];
      }
      localCats[catIdx].subCategories.push(newSub);
      saveLocalCategories(localCats);
    } else {
      localCats.push({
        id: categoryId,
        name: 'Custom Category',
        image: '',
        subCategories: [newSub],
        items: [],
      });
      saveLocalCategories(localCats);
    }

    return res.status(201).json({
      success: true,
      message: 'Subcategory added successfully',
      data: newSub,
    });
  } catch (error: any) {
    console.error('createSubCategory error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * PUT /api/v1/categories/:categoryId/subcategories/:subId
 * Update SubCategory
 */
export const updateSubCategory = async (req: Request, res: Response) => {
  try {
    const { categoryId, subId } = req.params;
    const { name, icon, image, tagline, categoryKey, order } = req.body;

    const localCats = loadLocalCategories();
    const cat = localCats.find((c: any) => c.id === categoryId);
    if (!cat || !Array.isArray(cat.subCategories)) {
      return res.status(404).json({ success: false, error: 'Category or subcategories not found' });
    }

    const subIdx = cat.subCategories.findIndex((s: any) => s.id === subId);
    if (subIdx === -1) {
      return res.status(404).json({ success: false, error: 'Subcategory not found' });
    }

    cat.subCategories[subIdx] = {
      ...cat.subCategories[subIdx],
      ...(name !== undefined && { name: name.trim() }),
      ...(icon !== undefined && { icon: icon.trim() }),
      ...(image !== undefined && { image: image.trim() }),
      ...(tagline !== undefined && { tagline: tagline.trim() }),
      ...(categoryKey !== undefined && { categoryKey: categoryKey.trim() }),
      ...(order !== undefined && { order: Number(order) }),
    };

    saveLocalCategories(localCats);

    return res.status(200).json({
      success: true,
      message: 'Subcategory updated successfully',
      data: cat.subCategories[subIdx],
    });
  } catch (error: any) {
    console.error('updateSubCategory error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * DELETE /api/v1/categories/:categoryId/subcategories/:subId
 * Delete SubCategory
 */
export const deleteSubCategory = async (req: Request, res: Response) => {
  try {
    const { categoryId, subId } = req.params;
    const localCats = loadLocalCategories();
    const cat = localCats.find((c: any) => c.id === categoryId);
    if (cat && Array.isArray(cat.subCategories)) {
      cat.subCategories = cat.subCategories.filter((s: any) => s.id !== subId);
      saveLocalCategories(localCats);
    }

    return res.status(200).json({
      success: true,
      message: 'Subcategory deleted successfully',
    });
  } catch (error: any) {
    console.error('deleteSubCategory error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// ==========================================
// ITEM CONTROLLER (Title, Subtitle, Badge, Price, Description, Image, Features, Available Dates & Times)
// ==========================================

/**
 * GET /api/v1/sections/items/:itemId
 */
export const getSectionItemById = async (req: Request, res: Response) => {
  try {
    const { itemId } = req.params;
    const targetItemId = String(itemId);
    const item = await (prisma as any).customSectionItem.findUnique({
      where: { id: targetItemId },
      include: {
        section: { select: { id: true, title: true, subtitle: true, tag: true } },
        category: { select: { id: true, name: true, image: true } },
      },
    });

    if (item && item.isActive) {
      return res.status(200).json({
        success: true,
        data: formatSectionItem(item),
      });
    }

    // Fallback 1: Check PartnerService
    const partnerService: any = await (prisma as any).partnerService.findUnique({
      where: { id: targetItemId },
      include: { partner: true },
    });

    if (partnerService && partnerService.isActive) {
      const resolvedImgs = (Array.isArray(partnerService.images) ? partnerService.images : []).map(resolveMediaUrl).filter(Boolean);
      const explicitTags = Array.isArray(partnerService.tags) ? partnerService.tags : (Array.isArray(partnerService.amenitiesPolicy?.tags) ? partnerService.amenitiesPolicy.tags : []);
      const derivedTags = Array.from(new Set([
        ...explicitTags,
        partnerService.category,
        partnerService.category ? partnerService.category.replace(/_/g, ' ').toLowerCase() : '',
        partnerService.subCategory || '',
        partnerService.city || '',
      ].filter(Boolean)));

      const formatted = {
        id: partnerService.id,
        title: partnerService.name,
        name: partnerService.name,
        subtitle: partnerService.partner?.businessName || partnerService.subCategory || partnerService.category,
        badge: partnerService.category,
        cornerTag: partnerService.category,
        tag: partnerService.category,
        price: partnerService.pricing,
        pricing: partnerService.pricing,
        pricingUnit: partnerService.pricingUnit === 'PER_PLATE' ? 'per plate' : (partnerService.pricingUnit === 'PER_DAY' ? 'per day' : 'per booking'),
        itemType: 'BOOKING',
        location: partnerService.location || partnerService.city || 'Bihar, India',
        city: partnerService.city || partnerService.location || 'Patna',
        image: resolvedImgs[0] || '',
        images: resolvedImgs,
        features: partnerService.features && partnerService.features.length > 0 ? partnerService.features : ['100% Verified Quality', 'Instant Digital Pass', 'Dedicated Coordination'],
        availableTimes: ['10:00 AM - 02:00 PM', '02:30 PM - 06:30 PM', '07:00 PM - 11:30 PM'],
        availableDates: [],
        blackoutDates: partnerService.blackoutDates || [],
        capacity: partnerService.maxGuests || partnerService.capacity || 500,
        minGuests: partnerService.minGuests || 1,
        maxGuests: partnerService.maxGuests || partnerService.capacity || 500,
        tags: derivedTags,
        description: partnerService.description,
        rating: partnerService.rating || 4.9,
        reviews: partnerService.totalBookings || 0,
        partnerId: partnerService.partnerId,
        partner: partnerService.partner ? {
          id: partnerService.partner.id,
          name: partnerService.partner.name,
          businessName: partnerService.partner.businessName,
          phone: partnerService.partner.phone,
          isVerified: partnerService.partner.isVerified,
        } : null,
        supportedCelebrations: partnerService.supportedCelebrations || [],
        celebrationPricing: partnerService.celebrationPricing || null,
        amenitiesPolicy: partnerService.amenitiesPolicy || null,
        addOnServices: partnerService.addOnServices || [],
        packages: partnerService.packages || [],
        mapUrl: partnerService.mapUrl || null,
        latitude: partnerService.latitude || null,
        longitude: partnerService.longitude || null,
        baseHallPrice: partnerService.baseHallPrice || 0,
        pricePerPlate: partnerService.pricePerPlate || partnerService.pricePerPlateVeg || null,
        pricePerGuest: partnerService.pricePerGuest || null,
        pricePerPlateVeg: partnerService.pricePerPlateVeg || partnerService.pricePerPlate || null,
        pricePerPlateNonVeg: partnerService.pricePerPlateNonVeg || null,
        customServices: partnerService.customServices || [],
        category: partnerService.category,
        subCategory: partnerService.subCategory || (partnerService.amenitiesPolicy as any)?.subCategory || null,
        pricingModel: partnerService.pricingUnit || 'PER_EVENT',
        ...deriveVenueBookingConfig(partnerService, (partnerService.amenitiesPolicy as any) || {}),
        isActive: true,
      };
      return res.status(200).json({
        success: true,
        data: formatted,
      });
    }

    // Fallback 2: Check Venue
    const venue: any = await (prisma as any).venue.findUnique({
      where: { id: targetItemId },
      include: { partner: true },
    });

    if (venue && venue.status !== 'INACTIVE') {
      const resolvedImgs = (Array.isArray(venue.images) ? venue.images : []).map(resolveMediaUrl).filter(Boolean);
      const policy = (venue.amenitiesPolicy as any) || {};
      const explicitTags = Array.isArray(venue.tags) && venue.tags.length > 0
        ? venue.tags
        : (Array.isArray(policy.tags) ? policy.tags : []);
      const venueFeatures = Array.isArray(policy.features) && policy.features.length > 0
        ? policy.features
        : [
          policy.centralAc ? 'Centralized AC Hall' : null,
          policy.valetAvailable ? 'Valet Parking' : null,
          policy.cctvSecurity ? '24/7 CCTV Security' : null,
          policy.powerBackup && policy.powerBackup !== 'None' ? policy.powerBackup : 'Power Backup',
        ].filter(Boolean);

      const formatted = {
        id: venue.id,
        title: venue.name,
        name: venue.name,
        subtitle: venue.partner?.businessName || venue.city,
        badge: 'VENUE',
        cornerTag: venue.subCategory || policy.subCategory || 'Venue',
        tag: venue.subCategory || policy.subCategory || 'Venue',
        category: 'VENUE',
        subCategory: venue.subCategory || policy.subCategory || null,
        price: venue.price,
        pricing: venue.price,
        priceUnit: 'per day',
        itemType: 'BOOKING',
        location: policy.fullAddress || venue.city || 'Bihar, India',
        city: venue.city || 'Patna',
        image: resolvedImgs[0] || '',
        images: resolvedImgs,
        features: venueFeatures.length > 0 ? venueFeatures : ['Power Backup', 'Dedicated Venue Manager'],
        availableTimes: ['Full Day (09:00 AM - 11:00 PM)'],
        availableDates: [],
        capacity: venue.maxGuests || 1000,
        minGuests: policy.minGuests || 1,
        maxGuests: venue.maxGuests || 1000,
        pricePerPlate: venue.pricePerPlate || venue.pricePerPlateVeg || null,
        pricePerPlateVeg: venue.pricePerPlateVeg || venue.pricePerPlate || null,
        pricePerPlateNonVeg: venue.pricePerPlateNonVeg || null,
        baseHallPrice: venue.baseHallPrice || 0,
        tags: Array.from(new Set([...explicitTags, 'Venue', venue.subCategory || policy.subCategory || '', venue.city || ''].filter(Boolean))),
        description: venue.description,
        rating: 4.9,
        reviews: 0,
        partnerId: venue.partnerId,
        partner: venue.partner ? {
          id: venue.partner.id,
          name: venue.partner.name,
          businessName: venue.partner.businessName,
          phone: venue.partner.phone,
          isVerified: venue.partner.isVerified,
        } : null,
        supportedCelebrations: venue.supportedCelebrations || [],
        celebrationPricing: venue.celebrationPricing || null,
        amenitiesPolicy: venue.amenitiesPolicy || null,
        addOnServices: venue.addOnServices || [],
        customServices: venue.customServices || [],
        packages: venue.packages || [],
        mapUrl: venue.mapUrl || null,
        latitude: venue.latitude || null,
        longitude: venue.longitude || null,
        ...deriveVenueBookingConfig(venue, policy),
        isActive: true,
      };
      return res.status(200).json({
        success: true,
        data: formatted,
      });
    }

    // Fallback 3: Check UpcomingEvent (Live Festivals / Packages)
    const upcomingEvent: any = await (prisma as any).upcomingEvent.findUnique({
      where: { id: targetItemId },
    });

    if (upcomingEvent && upcomingEvent.status !== 'INACTIVE') {
      const resolvedImg = resolveMediaUrl(upcomingEvent.imageUrl);
      const formatted = {
        id: upcomingEvent.id,
        title: upcomingEvent.title,
        name: upcomingEvent.title,
        subtitle: upcomingEvent.category || 'Special Event Pass',
        badge: upcomingEvent.category || 'Event Pass',
        cornerTag: upcomingEvent.category || 'Event Pass',
        tag: upcomingEvent.category || 'Event Pass',
        category: upcomingEvent.category || 'PACKAGE',
        price: upcomingEvent.price || 499,
        pricing: upcomingEvent.price || 499,
        priceUnit: 'per pass',
        itemType: 'TICKET',
        location: upcomingEvent.location || 'Patna',
        city: upcomingEvent.location || 'Patna',
        image: resolvedImg,
        images: resolvedImg ? [resolvedImg] : [],
        features: Array.isArray(upcomingEvent.features) ? upcomingEvent.features : [],
        availableDates: upcomingEvent.date ? [new Date(upcomingEvent.date).toISOString().split('T')[0]] : [],
        availableTimes: ['06:00 PM - 11:00 PM'],
        capacity: upcomingEvent.totalTickets || 500,
        totalSlots: upcomingEvent.totalTickets || 500,
        bookedSlots: upcomingEvent.ticketsSold || 0,
        ticketTiers: upcomingEvent.ticketTiers || null,
        description: upcomingEvent.description,
        rating: 4.9,
        reviews: upcomingEvent.ticketsSold || 0,
        isActive: true,
      };
      return res.status(200).json({
        success: true,
        data: formatted,
      });
    }

    return res.status(404).json({ success: false, error: 'Item not found or unavailable' });
  } catch (error: any) {
    console.error('getSectionItemById error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * POST /api/v1/sections/:sectionId/items or /api/v1/sections/items
 * Admin add item to section or category
 */
export const createSectionItem = async (req: Request, res: Response) => {
  try {
    const sectionId = req.params.sectionId || req.body.sectionId || null;
    const categoryId = req.params.categoryId || req.body.categoryId || null;

    const {
      title,
      subtitle,
      badge,
      tag,
      cornerTag,
      location,
      itemType = 'BOOKING',
      price,
      priceUnit = 'per booking',
      availableDates = [],
      availableTimes = [],
      features = [],
      totalSlots,
      capacity,
      image,
      tags = [],
      description,
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, error: 'Item title is required' });
    }

    const numPrice = parseFloat(price);
    if (isNaN(numPrice) || numPrice < 0) {
      return res.status(400).json({ success: false, error: 'A valid price is required' });
    }

    const finalBadge = String(badge || cornerTag || tag || subtitle || 'Featured').trim();

    // Parse features into an array of strings
    let featArr: string[] = [];
    if (Array.isArray(features)) {
      featArr = features.map(f => String(f).trim()).filter(Boolean);
    } else if (typeof features === 'string') {
      featArr = features.split(',').map(f => f.trim()).filter(Boolean);
    }

    // Parse times into array of strings
    let timeArr: string[] = [];
    if (Array.isArray(availableTimes)) {
      timeArr = availableTimes.map(t => String(t).trim()).filter(Boolean);
    } else if (typeof availableTimes === 'string') {
      timeArr = availableTimes.split(',').map(t => t.trim()).filter(Boolean);
    }

    // Parse dates into array of strings
    let dateArr: string[] = [];
    if (Array.isArray(availableDates)) {
      dateArr = availableDates.map(d => String(d).trim()).filter(Boolean);
    } else if (typeof availableDates === 'string') {
      dateArr = availableDates.split(',').map(d => d.trim()).filter(Boolean);
    }

    const calculatedSlots = Number(capacity) || Number(totalSlots) || 100;

    const isTicketItem = String(itemType).toUpperCase() === 'TICKET';

    // Parse tags into clean array
    let tagArr: string[] = [];
    if (Array.isArray(tags)) {
      tagArr = tags.map(t => String(t).trim()).filter(Boolean);
    } else if (typeof tags === 'string') {
      tagArr = tags.split(',').map(t => t.trim()).filter(Boolean);
    }
    if (tagArr.length === 0 && finalBadge) {
      tagArr = [finalBadge];
    }

    const item = await (prisma as any).customSectionItem.create({
      data: {
        sectionId: sectionId || undefined,
        categoryId: categoryId || undefined,
        title: title.trim(),
        subtitle: subtitle?.trim() || finalBadge || null,
        badge: finalBadge,
        location: location?.trim() || 'Pan-India',
        itemType: isTicketItem ? 'TICKET' : 'BOOKING',
        price: numPrice,
        priceUnit: priceUnit?.trim() || 'per booking',
        availableDates: isTicketItem ? dateArr : [],
        availableTimes: timeArr,
        features: featArr,
        totalSlots: calculatedSlots,
        bookedSlots: 0,
        minGuests: 1,
        maxGuests: Number(req.body.maxGuests) || calculatedSlots || 1000,
        pricePerPlate: req.body.pricePerPlate ? parseFloat(req.body.pricePerPlate) : (req.body.pricePerPlateVeg ? parseFloat(req.body.pricePerPlateVeg) : null),
        pricePerPlateVeg: req.body.pricePerPlateVeg ? parseFloat(req.body.pricePerPlateVeg) : (req.body.pricePerPlate ? parseFloat(req.body.pricePerPlate) : null),
        pricePerPlateNonVeg: req.body.pricePerPlateNonVeg ? parseFloat(req.body.pricePerPlateNonVeg) : null,
        baseHallPrice: req.body.baseHallPrice !== undefined ? parseFloat(req.body.baseHallPrice) : 0,
        supportedCelebrations: Array.isArray(req.body.supportedCelebrations) ? req.body.supportedCelebrations : [],
        celebrationPricing: req.body.celebrationPricing || null,
        amenitiesPolicy: req.body.amenitiesPolicy || null,
        addOnServices: req.body.addOnServices || null,
        customServices: req.body.customServices || null,
        packages: req.body.packages || null,
        partnerId: req.body.partnerId || (req.user?.role === 'PARTNER' ? req.user.id : null),
        rating: 4.9,
        reviews: 0,
        image: image?.trim() || '',
        tags: tagArr,
        description: description?.trim() || null,
        isActive: true,
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Item added successfully',
      data: formatSectionItem(item),
    });
  } catch (error: any) {
    console.error('createSectionItem error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * PUT /api/v1/sections/items/:itemId
 */
export const updateSectionItem = async (req: Request, res: Response) => {
  try {
    const { itemId } = req.params;
    const {
      title,
      subtitle,
      badge,
      location,
      itemType,
      price,
      priceUnit,
      availableDates,
      availableTimes,
      features,
      totalSlots,
      image,
      tags,
      description,
      isActive,
      sectionId,
      categoryId,
    } = req.body;

    const updateData: any = {};
    if (title !== undefined) updateData.title = title.trim();
    if (subtitle !== undefined) updateData.subtitle = subtitle.trim();
    if (badge !== undefined) updateData.badge = badge.trim();
    if (location !== undefined) updateData.location = location.trim();
    if (itemType !== undefined) updateData.itemType = String(itemType).toUpperCase() === 'TICKET' ? 'TICKET' : 'BOOKING';
    if (price !== undefined) updateData.price = parseFloat(price);
    if (priceUnit !== undefined) updateData.priceUnit = priceUnit.trim();
    if (image !== undefined) updateData.image = image.trim();
    if (description !== undefined) updateData.description = description.trim();
    if (totalSlots !== undefined) updateData.totalSlots = Number(totalSlots);
    if (isActive !== undefined) updateData.isActive = Boolean(isActive);
    if (sectionId !== undefined) updateData.sectionId = sectionId || null;
    if (categoryId !== undefined) updateData.categoryId = categoryId || null;
    if (req.body.maxGuests !== undefined) updateData.maxGuests = Number(req.body.maxGuests);
    if (req.body.pricePerPlateVeg !== undefined) updateData.pricePerPlateVeg = req.body.pricePerPlateVeg ? parseFloat(req.body.pricePerPlateVeg) : null;
    if (req.body.pricePerPlateNonVeg !== undefined) updateData.pricePerPlateNonVeg = req.body.pricePerPlateNonVeg ? parseFloat(req.body.pricePerPlateNonVeg) : null;
    if (req.body.pricePerPlate !== undefined) updateData.pricePerPlate = req.body.pricePerPlate ? parseFloat(req.body.pricePerPlate) : null;
    if (req.body.baseHallPrice !== undefined) updateData.baseHallPrice = parseFloat(req.body.baseHallPrice) || 0;
    if (req.body.supportedCelebrations !== undefined) updateData.supportedCelebrations = Array.isArray(req.body.supportedCelebrations) ? req.body.supportedCelebrations : [];
    if (req.body.celebrationPricing !== undefined) updateData.celebrationPricing = req.body.celebrationPricing;
    if (req.body.amenitiesPolicy !== undefined) updateData.amenitiesPolicy = req.body.amenitiesPolicy;
    if (req.body.addOnServices !== undefined) updateData.addOnServices = req.body.addOnServices;
    if (req.body.customServices !== undefined) updateData.customServices = req.body.customServices;
    if (req.body.packages !== undefined) updateData.packages = req.body.packages;

    if (features !== undefined) {
      updateData.features = Array.isArray(features) ? features : String(features).split(',').map(s => s.trim()).filter(Boolean);
    }
    let isTicketType = updateData.itemType === 'TICKET';
    if (updateData.itemType === undefined && availableDates !== undefined) {
      const existing = await (prisma as any).customSectionItem.findUnique({
        where: { id: itemId },
        select: { itemType: true },
      });
      isTicketType = existing?.itemType === 'TICKET';
    }

    if (availableTimes !== undefined) {
      updateData.availableTimes = Array.isArray(availableTimes) ? availableTimes : String(availableTimes).split(',').map(s => s.trim()).filter(Boolean);
    }
    if (availableDates !== undefined) {
      updateData.availableDates = isTicketType
        ? (Array.isArray(availableDates) ? availableDates : String(availableDates).split(',').map(s => s.trim()).filter(Boolean))
        : [];
    } else if (updateData.itemType && !isTicketType) {
      updateData.availableDates = [];
    }
    if (tags !== undefined) {
      let tagArr: string[] = [];
      if (Array.isArray(tags)) {
        tagArr = tags.map(t => String(t).trim()).filter(Boolean);
      } else if (typeof tags === 'string') {
        tagArr = tags.split(',').map(t => t.trim()).filter(Boolean);
      }
      updateData.tags = tagArr.length > 0 ? tagArr : (badge ? [badge] : ['Featured']);
    }

    const updated = await (prisma as any).customSectionItem.update({
      where: { id: itemId },
      data: updateData,
    });

    return res.status(200).json({
      success: true,
      message: 'Item updated successfully',
      data: formatSectionItem(updated),
    });
  } catch (error: any) {
    console.error('updateSectionItem error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * DELETE /api/v1/sections/items/:itemId
 */
export const deleteSectionItem = async (req: Request, res: Response) => {
  try {
    const itemId = String(req.params.itemId);
    await prisma.customSectionItem.delete({
      where: { id: itemId },
    });

    return res.status(200).json({
      success: true,
      message: 'Item removed successfully',
    });
  } catch (error: any) {
    console.error('deleteSectionItem error:', error);
    return sendSafeError(res, error, 'Failed to remove item.');
  }
};

// ==========================================
// ITEM BOOKING CONTROLLER (USERS)
// ==========================================

/**
 * POST /api/v1/sections/items/:itemId/book
 * Server-authoritative reservation handler for CustomSectionItem, PartnerService, Venue, LokSafariPackage, or UpcomingEvent.
 */
export const bookSectionItem = async (req: Request, res: Response) => {
  try {
    const { itemId } = req.params;
    const {
      bookingDate,
      bookingTime,
      quantity = 1,
      guestCount,
      guestsCount,
      platesCount,
      bookingDays,
      userName,
      userPhone,
      userEmail,
      notes,
    } = req.body;

    if (!userName || !String(userName).trim()) {
      return res.status(400).json({ success: false, error: 'Name is required' });
    }
    if (!userPhone || !String(userPhone).trim()) {
      return res.status(400).json({ success: false, error: 'Contact phone number is required' });
    }
    if (!bookingDate) {
      return res.status(400).json({ success: false, error: 'Please select a booking date' });
    }

    const cleanDate = String(bookingDate).trim();
    const numQty = Math.max(1, parseInt(String(quantity), 10) || 1);
    const numDays = Math.max(1, parseInt(String(bookingDays || 1), 10) || 1);
    const targetItemId = String(itemId);

    const resolveGuestUserId = async (): Promise<string | null> => {
      const callerId = (req as any).user?.id || null;
      if (callerId) return callerId;
      const cleanPhone = String(userPhone).trim().replace(/\D/g, '');
      const cleanEmail = userEmail ? String(userEmail).trim() : '';
      let existingUser = await prisma.user.findFirst({
        where: {
          OR: [
            { phone: String(userPhone).trim() },
            ...(cleanEmail ? [{ email: cleanEmail }] : []),
          ],
        },
      });
      if (!existingUser) {
        existingUser = await prisma.user.create({
          data: {
            name: String(userName).trim(),
            email: cleanEmail || `customer_${cleanPhone || Date.now()}@happylokam.com`,
            phone: String(userPhone).trim(),
            passwordHash: 'GUEST_USER_SECURE',
            role: 'USER',
          },
        });
      }
      return existingUser.id;
    };

    const requestedWalletAmount =
      req.body.walletDiscount !== undefined || req.body.walletDeducted !== undefined || req.body.walletAmount !== undefined
        ? Math.max(0, Number(req.body.walletDiscount || req.body.walletDeducted || req.body.walletAmount || 0))
        : req.body.useWallet
          ? Number.MAX_SAFE_INTEGER
          : 0;

    // 1. Try CustomSectionItem (Admin configured section item)
    const item = await prisma.customSectionItem.findUnique({
      where: { id: targetItemId },
      include: { section: true, category: true },
    });

    if (item && item.isActive) {
      if (Array.isArray(item.blackoutDates) && item.blackoutDates.includes(cleanDate)) {
        return res.status(400).json({
          success: false,
          error: `The celebration date ${cleanDate} is blocked or fully booked. Please select another date.`,
        });
      }

      if (item.itemType === 'TICKET' && Array.isArray(item.availableDates) && item.availableDates.length > 0) {
        const isDateAvailable = item.availableDates.some((d: string) => String(d).trim() === cleanDate);
        if (!isDateAvailable) {
          return res.status(400).json({
            success: false,
            error: `The date ${cleanDate} is not available for this ticket pass. Available dates: ${item.availableDates.join(', ')}`,
          });
        }
      }

      const quoteRes = calculateEntityQuote(item, 'CUSTOM_SECTION_ITEM', {
        bookingOption: req.body.bookingOption,
        bookingDays: numDays,
        guestCount,
        guestsCount,
        quantity: numQty,
        platesCount,
        vegPlatesCount: req.body.vegPlatesCount,
        nonVegPlatesCount: req.body.nonVegPlatesCount,
        menuType: req.body.menuType,
        celebrationType: req.body.celebrationType,
        selectedPackageId: req.body.selectedPackageId,
        selectedPackageName: req.body.selectedPackageName,
        selectedAddOns: req.body.selectedAddOns,
        paymentMode: req.body.paymentMode,
      });

      if (quoteRes.error || !quoteRes.quote) {
        return res.status(400).json({ success: false, error: quoteRes.error || 'Invalid booking parameters.' });
      }
      const quote = quoteRes.quote;
      const userId = (req as any).user?.id || null;

      const txOut = await prisma.$transaction(async (tx) => {
        const freshItem = await tx.customSectionItem.findUnique({ where: { id: targetItemId } });
        if (!freshItem || !freshItem.isActive) {
          return { notFound: true as const };
        }
        if (freshItem.totalSlots && freshItem.bookedSlots + numQty > freshItem.totalSlots) {
          return {
            capacityError: `Only ${Math.max(0, freshItem.totalSlots - freshItem.bookedSlots)} spots/tickets remaining for this item`,
          };
        }

        let eligibleWallet = 0;
        if (requestedWalletAmount > 0 && userId) {
          const userRec = await tx.user.findUnique({ where: { id: userId }, select: { walletBalance: true } });
          eligibleWallet = Math.min(requestedWalletAmount, Math.max(0, userRec?.walletBalance || 0));
        }

        const breakdown = calculatePayableBreakdown({
          serviceBaseAmount: quote.serviceBaseAmount,
          walletDeducted: eligibleWallet,
          paymentMode: req.body.paymentMode,
        });

        const paymentConfirmed = breakdown.payableNow === 0;
        if (paymentConfirmed && breakdown.walletDeducted > 0 && userId) {
          const debited = await tx.user.updateMany({
            where: { id: userId, walletBalance: { gte: breakdown.walletDeducted } },
            data: { walletBalance: { decrement: breakdown.walletDeducted } },
          });
          if (debited.count === 0) {
            return { walletRace: true as const };
          }
          const userAfter = await tx.user.findUnique({ where: { id: userId }, select: { walletBalance: true } });
          await tx.walletTransaction.create({
            data: {
              userId,
              type: 'DEBIT',
              amount: breakdown.walletDeducted,
              balanceAfter: userAfter?.walletBalance ?? null,
              reason: `100% Wallet payment for "${freshItem.title}"`,
            },
          }).catch(() => { });
        }

        const prefix = freshItem.itemType === 'TICKET' ? 'HL-TCK' : 'HL-BKG';
        const ticketCode = `${prefix}-${Date.now().toString(36).toUpperCase()}-${Math.floor(100000 + Math.random() * 900000)}`;
        const checkInOtp = Math.floor(1000 + Math.random() * 9000).toString();
        const completionOtp = Math.floor(1000 + Math.random() * 9000).toString();

        const created = await tx.customSectionBooking.create({
          data: {
            itemId: targetItemId,
            userId,
            partnerId: freshItem.partnerId || null,
            userName: String(userName).trim(),
            userPhone: String(userPhone).trim(),
            userEmail: userEmail?.trim() || null,
            bookingDate: cleanDate,
            bookingTime: bookingTime ? String(bookingTime).trim() : null,
            quantity: numQty,
            bookingDays: quote.resolvedDays,
            guestCount: quote.resolvedGuests,
            platesCount: quote.resolvedTotalPlates,
            vegPlatesCount: quote.resolvedVegPlates,
            nonVegPlatesCount: quote.resolvedNonVegPlates,
            menuType: quote.resolvedMenuType,
            selectedAddOns: quote.verifiedAddOns.length > 0 ? quote.verifiedAddOns : undefined,
            celebrationType: req.body.celebrationType ? String(req.body.celebrationType).trim() : null,
            checkInOtp,
            completionOtp,
            checkInStatus: paymentConfirmed ? 'CONFIRMED' : 'PENDING',
            lockedUntil: paymentConfirmed ? null : new Date(Date.now() + 10 * 60 * 1000),
            itemType: freshItem.itemType,
            baseAmount: breakdown.serviceBaseAmount,
            platformFee: breakdown.platformFee,
            taxAmount: breakdown.gatewayFeeWithGst,
            discountAmount: breakdown.discountAmount,
            walletDeducted: breakdown.walletDeducted,
            fullAmount: breakdown.fullEventPayable,
            totalAmount: breakdown.payableNow,
            paymentMode: breakdown.paymentMode,
            bookingOption: quote.bookingOption,
            hallIncluded: quote.hallIncluded,
            balanceDue: breakdown.balanceDue,
            status: paymentConfirmed ? 'CONFIRMED' : 'PENDING',
            ticketCode,
            paymentStatus: paymentConfirmed ? 'PAID' : 'PENDING',
            notes: [
              breakdown.walletDeducted > 0 ? `Wallet discount: ₹${breakdown.walletDeducted}` : null,
              breakdown.paymentMode === 'TOKEN'
                ? `20% Token Booking (Full Value: ₹${breakdown.fullEventPayable}, Balance Due: ₹${breakdown.balanceDue})`
                : null,
              notes?.trim() || null,
            ]
              .filter(Boolean)
              .join(' • ') || null,
          },
          include: {
            item: {
              select: {
                title: true,
                location: true,
                image: true,
                price: true,
                itemType: true,
                badge: true,
              },
            },
          },
        });

        if (paymentConfirmed) {
          await tx.customSectionItem.update({
            where: { id: targetItemId },
            data: { bookedSlots: { increment: numQty } },
          });
        }

        return { booking: created, breakdown, paymentConfirmed, ticketCode };
      });

      if ('notFound' in txOut) {
        return res.status(404).json({ success: false, error: 'Item is no longer available.' });
      }
      if ('capacityError' in txOut) {
        return res.status(400).json({ success: false, error: txOut.capacityError });
      }
      if ('walletRace' in txOut) {
        return res.status(409).json({ success: false, error: 'Wallet balance changed during checkout. Please try again.' });
      }

      const { booking, paymentConfirmed, ticketCode } = txOut;
      if (userId && paymentConfirmed) {
        prisma.notification.create({
          data: {
            title: `🎟️ ${item.itemType === 'TICKET' ? 'Ticket Pass' : 'Celebration Booking'} Confirmed!`,
            message: `Your booking for "${item.title}" on ${cleanDate} is confirmed. Pass Code: ${ticketCode}`,
            targetRole: 'USER',
            type: 'BOOKING',
          },
        }).then(async (notif) => {
          await prisma.userNotification.create({
            data: { userId, notificationId: notif.id, isRead: false },
          }).catch(() => { });
        }).catch(() => { });
      }

      if (item.partnerId) {
        prisma.notification.create({
          data: {
            title: `🎉 New Celebration Booking: ${item.title}`,
            message: `Booking received from ${String(userName).trim()} for ${cleanDate}. Paid Online: ₹${booking.totalAmount}`,
            targetRole: 'PARTNER',
            type: 'IN_APP',
          },
        }).then(async (notif) => {
          await prisma.partnerNotification.create({
            data: { partnerId: item.partnerId!, notificationId: notif.id },
          }).catch(() => { });
        }).catch(() => { });
      }

      const responseData: any = { ...booking };
      if (!paymentConfirmed) {
        delete responseData.checkInOtp;
        delete responseData.completionOtp;
      }

      return res.status(201).json({
        success: true,
        message: paymentConfirmed
          ? `${item.itemType === 'TICKET' ? 'Ticket pass' : 'Booking'} confirmed successfully!`
          : 'Reservation created. Proceeding to secure payment.',
        data: responseData,
      });
    }

    // 2. Try PartnerService, Venue, UpcomingEvent, or LokSafariPackage
    const [partnerService, venue, upcomingEvent, lokSafari] = await Promise.all([
      prisma.partnerService.findUnique({ where: { id: targetItemId }, include: { partner: true } }),
      prisma.venue.findUnique({ where: { id: targetItemId }, include: { partner: true } }),
      prisma.upcomingEvent.findUnique({ where: { id: targetItemId } }).catch(() => null),
      prisma.lokSafariPackage.findUnique({ where: { id: targetItemId } }).catch(() => null),
    ]);

    if (!partnerService && !venue && upcomingEvent) {
      const evUserId = (await resolveGuestUserId())!;
      const qtyCount = numQty;
      const ticketsLeft = upcomingEvent.totalTickets - upcomingEvent.ticketsSold;
      if (ticketsLeft < qtyCount) {
        return res.status(400).json({ success: false, error: `Only ${Math.max(0, ticketsLeft)} tickets remaining.` });
      }
      const evQuote = calculateEntityQuote(upcomingEvent, 'UPCOMING_EVENT', { quantity: qtyCount });
      const baseEvPrice = evQuote.quote?.serviceBaseAmount || 0;
      const eventGst = baseEvPrice > 500 ? Math.round(baseEvPrice * 0.18 * 100) / 100 : 0;

      const userRec = requestedWalletAmount > 0
        ? await prisma.user.findUnique({ where: { id: evUserId }, select: { walletBalance: true } })
        : null;
      const eligibleWallet = Math.min(requestedWalletAmount, Math.max(0, userRec?.walletBalance || 0));
      const breakdown = calculatePayableBreakdown({
        serviceBaseAmount: baseEvPrice,
        eventGst,
        walletDeducted: eligibleWallet,
        paymentMode: 'FULL',
      });
      const paymentConfirmed = breakdown.payableNow === 0;

      const evBooking = await prisma.$transaction(async (tx) => {
        if (paymentConfirmed && breakdown.walletDeducted > 0) {
          const wUp = await tx.user.updateMany({
            where: { id: evUserId, walletBalance: { gte: breakdown.walletDeducted } },
            data: { walletBalance: { decrement: breakdown.walletDeducted } },
          });
          if (wUp.count === 0) throw new Error('WALLET_RACE');
        }
        const createdEv = await tx.eventBooking.create({
          data: {
            userId: evUserId,
            eventId: upcomingEvent.id,
            ticketsCount: qtyCount,
            tierType: 'SINGLE',
            tierName: `${upcomingEvent.title} Pass`,
            totalAmount: breakdown.payableNow,
            status: paymentConfirmed ? 'CONFIRMED' : 'PENDING',
          },
        });
        if (paymentConfirmed) {
          await tx.upcomingEvent.update({
            where: { id: upcomingEvent.id },
            data: { ticketsSold: { increment: qtyCount } },
          });
        }
        return createdEv;
      });

      return res.status(201).json({
        success: true,
        message: paymentConfirmed ? 'Event pass confirmed!' : 'Event pass created. Proceeding to payment.',
        data: {
          id: evBooking.id,
          ticketCode: evBooking.id,
          status: evBooking.status,
          paymentStatus: paymentConfirmed ? 'PAID' : 'PENDING',
          totalAmount: evBooking.totalAmount,
          fullTotal: breakdown.fullEventPayable,
          balanceDue: 0,
          paymentMode: 'FULL',
          bookingDate: cleanDate,
          bookingTime: bookingTime || null,
          item: {
            title: upcomingEvent.title,
            location: upcomingEvent.location,
            image: resolveMediaUrl(upcomingEvent.imageUrl),
            price: upcomingEvent.price || 0,
            itemType: 'TICKET',
            badge: upcomingEvent.category,
          },
        },
      });
    }

    if (!partnerService && !venue && lokSafari) {
      const safUserId = await resolveGuestUserId();
      const safQuote = calculateEntityQuote(lokSafari, 'LOKSAFARI', {
        quantity: numQty,
        guestCount,
        guestsCount,
        bookingDays: numDays,
      });
      const baseSaf = safQuote.quote?.serviceBaseAmount || Math.max(0, Number(lokSafari.price || 0) * numQty);
      const userRec = requestedWalletAmount > 0 && safUserId
        ? await prisma.user.findUnique({ where: { id: safUserId }, select: { walletBalance: true } })
        : null;
      const eligibleWallet = Math.min(requestedWalletAmount, Math.max(0, userRec?.walletBalance || 0));
      const breakdown = calculatePayableBreakdown({
        serviceBaseAmount: baseSaf,
        walletDeducted: eligibleWallet,
        paymentMode: 'FULL',
      });
      const paymentConfirmed = breakdown.payableNow === 0;
      const safTicketCode = `HL-SAF-${Date.now().toString(36).toUpperCase()}-${Math.floor(100000 + Math.random() * 900000)}`;

      const safBooking = await prisma.$transaction(async (tx) => {
        if (paymentConfirmed && breakdown.walletDeducted > 0 && safUserId) {
          const wUp = await tx.user.updateMany({
            where: { id: safUserId, walletBalance: { gte: breakdown.walletDeducted } },
            data: { walletBalance: { decrement: breakdown.walletDeducted } },
          });
          if (wUp.count === 0) throw new Error('WALLET_RACE');
        }
        return await tx.lokSafariBooking.create({
          data: {
            packageId: lokSafari.id,
            userId: safUserId,
            userName: String(userName).trim(),
            userPhone: String(userPhone).trim(),
            userEmail: userEmail?.trim() || null,
            bookingDate: cleanDate,
            quantity: safQuote.quote?.resolvedGuests || numQty,
            baseAmount: breakdown.serviceBaseAmount,
            taxAmount: breakdown.gatewayFeeWithGst,
            walletDeducted: breakdown.walletDeducted,
            totalAmount: breakdown.payableNow,
            status: paymentConfirmed ? 'CONFIRMED' : 'PENDING',
            paymentStatus: paymentConfirmed ? 'PAID' : 'PENDING',
            ticketCode: safTicketCode,
            notes: notes?.trim() || null,
          },
        });
      });

      return res.status(201).json({
        success: true,
        message: paymentConfirmed ? 'LokSafari expedition confirmed!' : 'LokSafari expedition reserved. Complete payment to confirm.',
        data: {
          id: safBooking.id,
          ticketCode: safTicketCode,
          status: safBooking.status,
          paymentStatus: safBooking.paymentStatus,
          totalAmount: safBooking.totalAmount,
          fullTotal: breakdown.fullEventPayable,
          balanceDue: 0,
          paymentMode: 'FULL',
          bookingDate: cleanDate,
          bookingTime: bookingTime || null,
          item: {
            title: lokSafari.title,
            location: lokSafari.location,
            image: resolveMediaUrl(lokSafari.imageUrl),
            price: lokSafari.price,
            itemType: 'BOOKING',
            badge: 'LokSafari Expedition',
          },
        },
      });
    }

    if (!partnerService && !venue) {
      return res.status(404).json({ success: false, error: 'Item not found or currently unavailable' });
    }
    if (partnerService && (!partnerService.isActive || partnerService.availability === 'UNAVAILABLE')) {
      return res.status(404).json({ success: false, error: 'Partner service is currently unavailable' });
    }
    if (venue && (venue.status === 'INACTIVE' || venue.status === 'REJECTED' || venue.status === 'SUSPENDED')) {
      return res.status(404).json({ success: false, error: 'Venue is currently unavailable' });
    }

    const partnerEntity = (partnerService || venue)!;
    const isPartnerService = Boolean(partnerService);
    const partnerId = partnerEntity.partnerId;

    if (partnerService && Array.isArray(partnerService.blackoutDates) && partnerService.blackoutDates.includes(cleanDate)) {
      return res.status(400).json({
        success: false,
        error: `The service date ${cleanDate} is marked as unavailable by the partner. Please choose another date.`,
      });
    }

    const quoteRes = calculateEntityQuote(partnerEntity, isPartnerService ? 'PARTNER_SERVICE' : 'VENUE', {
      bookingOption: req.body.bookingOption,
      bookingDays: numDays,
      guestCount,
      guestsCount,
      quantity: numQty,
      platesCount,
      vegPlatesCount: req.body.vegPlatesCount,
      nonVegPlatesCount: req.body.nonVegPlatesCount,
      menuType: req.body.menuType,
      celebrationType: req.body.celebrationType,
      selectedPackageId: req.body.selectedPackageId,
      selectedPackageName: req.body.selectedPackageName,
      selectedAddOns: req.body.selectedAddOns,
      paymentMode: req.body.paymentMode,
    });

    if (quoteRes.error || !quoteRes.quote) {
      return res.status(400).json({ success: false, error: quoteRes.error || 'Invalid booking parameters.' });
    }
    const quote = quoteRes.quote;

    const targetUserId = (await resolveGuestUserId())!;
    let bookingDateObj = new Date(cleanDate);
    if (isNaN(bookingDateObj.getTime())) bookingDateObj = new Date();

    const startOfSpan = new Date(bookingDateObj);
    startOfSpan.setHours(0, 0, 0, 0);
    const endOfSpan = new Date(bookingDateObj);
    endOfSpan.setDate(endOfSpan.getDate() + Math.max(0, quote.resolvedDays - 1));
    endOfSpan.setHours(23, 59, 59, 999);

    const txRes = await prisma.$transaction(async (tx) => {
      const now = new Date();
      const conflictScope = isPartnerService ? [{ serviceId: partnerService!.id }] : [{ venueId: venue!.id }];
      const existingConflict = await tx.booking.findFirst({
        where: {
          OR: conflictScope,
          date: { gte: startOfSpan, lte: endOfSpan },
          ...(bookingTime ? { bookingTime: String(bookingTime).trim() } : {}),
          AND: [
            {
              OR: [
                { status: { in: ['CONFIRMED', 'CHECKED_IN'] } },
                { status: 'PENDING', lockedUntil: { gt: now } },
              ],
            },
          ],
        },
      });
      if (existingConflict) {
        return { conflict: true as const };
      }

      let eligibleWallet = 0;
      if (requestedWalletAmount > 0 && targetUserId) {
        const userRec = await tx.user.findUnique({ where: { id: targetUserId }, select: { walletBalance: true } });
        eligibleWallet = Math.min(requestedWalletAmount, Math.max(0, userRec?.walletBalance || 0));
      }

      const breakdown = calculatePayableBreakdown({
        serviceBaseAmount: quote.serviceBaseAmount,
        walletDeducted: eligibleWallet,
        paymentMode: req.body.paymentMode,
      });

      const paymentConfirmed = breakdown.payableNow === 0;
      if (paymentConfirmed && breakdown.walletDeducted > 0) {
        const debited = await tx.user.updateMany({
          where: { id: targetUserId, walletBalance: { gte: breakdown.walletDeducted } },
          data: { walletBalance: { decrement: breakdown.walletDeducted } },
        });
        if (debited.count === 0) {
          return { walletRace: true as const };
        }
        const userAfter = await tx.user.findUnique({ where: { id: targetUserId }, select: { walletBalance: true } });
        await tx.walletTransaction.create({
          data: {
            userId: targetUserId,
            type: 'DEBIT',
            amount: breakdown.walletDeducted,
            balanceAfter: userAfter?.walletBalance ?? null,
            reason: `100% Wallet payment for ${partnerEntity.name}`,
          },
        }).catch(() => { });
      }

      const ticketCode = `HL-BKG-${Date.now().toString(36).toUpperCase()}-${Math.floor(100000 + Math.random() * 900000)}`;
      const checkInOtp = Math.floor(1000 + Math.random() * 9000).toString();
      const completionOtp = Math.floor(1000 + Math.random() * 9000).toString();

      const detailNotes = [
        quote.bookingOption === 'FULL_VENUE' ? 'Full Venue Exclusive' : quote.resolvedTotalPlates > 0 ? `${quote.resolvedTotalPlates} Plates` : null,
        quote.resolvedGuests > 0 ? `${quote.resolvedGuests} Guests` : null,
        quote.resolvedDays > 1 ? `${quote.resolvedDays} Days` : null,
        notes?.trim() || null,
      ]
        .filter(Boolean)
        .join(' • ');

      const created = await tx.booking.create({
        data: {
          userId: targetUserId,
          partnerId,
          venueId: isPartnerService ? null : venue!.id,
          serviceId: isPartnerService ? partnerService!.id : null,
          date: bookingDateObj,
          baseAmount: breakdown.serviceBaseAmount,
          platformFee: breakdown.platformFee,
          taxAmount: breakdown.gatewayFeeWithGst,
          discountAmount: breakdown.discountAmount,
          walletDeducted: breakdown.walletDeducted,
          fullAmount: breakdown.fullEventPayable,
          totalAmount: breakdown.payableNow,
          paymentMode: breakdown.paymentMode,
          bookingOption: quote.bookingOption,
          hallIncluded: quote.hallIncluded,
          balanceDue: breakdown.balanceDue,
          notes: [
            breakdown.paymentMode === 'TOKEN'
              ? `20% Token Booking (Full Value: ₹${breakdown.fullEventPayable}, Balance Due: ₹${breakdown.balanceDue})`
              : null,
            detailNotes || null,
          ]
            .filter(Boolean)
            .join(' • ') || null,
          ticketId: ticketCode,
          referralCodeUsed: req.body.referralCode ? String(req.body.referralCode).trim().toUpperCase() : null,
          bookingTime: bookingTime ? String(bookingTime).trim() : null,
          bookingDays: quote.resolvedDays,
          guestCount: quote.resolvedGuests,
          platesCount: quote.resolvedTotalPlates,
          vegPlatesCount: quote.resolvedVegPlates,
          nonVegPlatesCount: quote.resolvedNonVegPlates,
          menuType: quote.resolvedMenuType,
          selectedAddOns: quote.verifiedAddOns.length > 0 ? quote.verifiedAddOns : undefined,
          celebrationType: req.body.celebrationType ? String(req.body.celebrationType).trim() : null,
          checkInOtp,
          completionOtp,
          checkInStatus: paymentConfirmed ? 'CONFIRMED' : 'PENDING',
          lockedUntil: paymentConfirmed ? null : new Date(Date.now() + 10 * 60 * 1000),
          status: paymentConfirmed ? 'CONFIRMED' : 'PENDING',
          paymentStatus: paymentConfirmed ? 'PAID' : 'PENDING',
        },
        include: {
          venue: { select: { name: true, city: true, price: true } },
          user: { select: { name: true, email: true, phone: true } },
        },
      });

      return { booking: created, breakdown, paymentConfirmed, ticketCode, checkInOtp, completionOtp };
    });

    if ('conflict' in txRes) {
      return res.status(409).json({
        success: false,
        error: `This date (${cleanDate}) is already booked or locked in checkout. Please choose another available date.`,
      });
    }
    if ('walletRace' in txRes) {
      return res.status(409).json({
        success: false,
        error: 'Wallet balance changed during checkout. Please try again.',
      });
    }

    const { booking, breakdown, paymentConfirmed, ticketCode, checkInOtp, completionOtp } = txRes;
    const entityName = partnerEntity.name;
    const unitPrice = isPartnerService ? partnerService!.pricing : venue!.price;

    try {
      const notif = await prisma.notification.create({
        data: {
          title: paymentConfirmed ? `💰 Confirmed Booking: ${entityName}` : `🎉 New Booking: ${entityName}`,
          message: `Booking from ${String(userName).trim()} for ${cleanDate}. Mode: ${quote.bookingOption}. Online: ₹${booking.totalAmount}`,
          targetRole: 'PARTNER',
          type: 'IN_APP',
        },
      });
      await prisma.partnerNotification.create({ data: { partnerId, notificationId: notif.id } });
    } catch { }

    return res.status(201).json({
      success: true,
      message: paymentConfirmed ? 'Booking confirmed successfully!' : 'Booking created. Proceeding to payment.',
      data: {
        id: booking.id,
        ticketCode,
        status: booking.status,
        paymentStatus: booking.paymentStatus,
        baseAmount: booking.baseAmount,
        taxAmount: booking.taxAmount,
        walletDeducted: booking.walletDeducted,
        totalAmount: booking.totalAmount,
        fullTotal: breakdown.fullEventPayable,
        balanceDue: booking.balanceDue,
        paymentMode: breakdown.paymentMode,
        bookingOption: quote.bookingOption,
        hallIncluded: quote.hallIncluded,
        bookingDate: cleanDate,
        bookingTime: bookingTime || null,
        ...(paymentConfirmed ? { checkInOtp, completionOtp } : {}),
        item: {
          title: entityName,
          location: isPartnerService ? partnerService!.city : venue!.city,
          image: resolveMediaUrl((partnerEntity.images && partnerEntity.images[0]) || ''),
          price: unitPrice,
          itemType: 'BOOKING',
          badge: isPartnerService ? partnerService!.category : 'Venue',
        },
      },
    });
  } catch (error: any) {
    console.error('bookSectionItem error:', error);
    if (error?.message === 'WALLET_RACE') {
      return res.status(409).json({ success: false, error: 'Wallet balance changed during checkout. Please retry.' });
    }
    return sendSafeError(res, error, 'Failed to process reservation.');
  }
};

/**
 * GET /api/v1/sections/bookings/my
 * User view their own bookings across CustomSectionBooking & LokSafariBooking
 */
export const getMySectionBookings = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const userPhone = (req as any).user?.phone;

    if (!userId && !userPhone) {
      return res.status(200).json({ success: true, data: [] });
    }

    const orClauses: any[] = [];
    if (userId) orClauses.push({ userId });
    if (userPhone) orClauses.push({ userPhone });

    const [sectionBookings, safariBookings] = await Promise.all([
      prisma.customSectionBooking.findMany({
        where: { OR: orClauses },
        orderBy: { createdAt: 'desc' },
        include: {
          item: {
            select: {
              id: true,
              title: true,
              location: true,
              image: true,
              itemType: true,
              price: true,
              priceUnit: true,
              badge: true,
              section: { select: { title: true } },
              category: { select: { name: true } },
            },
          },
        },
      }),
      prisma.lokSafariBooking.findMany({
        where: { OR: orClauses },
        orderBy: { createdAt: 'desc' },
        include: { safariPackage: true },
      }).catch(() => []),
    ]);

    const mappedSafari = (safariBookings || []).map((sb: any) => ({
      id: sb.id,
      itemId: sb.packageId,
      userId: sb.userId,
      userName: sb.userName,
      userPhone: sb.userPhone,
      userEmail: sb.userEmail,
      bookingDate: sb.bookingDate,
      quantity: sb.quantity,
      bookingDays: 1,
      guestCount: sb.quantity,
      totalAmount: sb.totalAmount,
      baseAmount: sb.baseAmount,
      taxAmount: sb.taxAmount,
      walletDeducted: sb.walletDeducted,
      paymentMode: 'FULL',
      balanceDue: 0,
      status: sb.status,
      paymentStatus: sb.paymentStatus,
      ticketCode: sb.ticketCode,
      createdAt: sb.createdAt,
      item: sb.safariPackage
        ? {
          id: sb.safariPackage.id,
          title: sb.safariPackage.title,
          location: sb.safariPackage.location,
          image: resolveMediaUrl(sb.safariPackage.imageUrl),
          itemType: 'LOKSAFARI',
          price: sb.safariPackage.price,
          badge: 'LokSafari',
        }
        : null,
    }));

    const combined = [...sectionBookings, ...mappedSafari].sort(
      (a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    return res.status(200).json({ success: true, data: combined });
  } catch (error: any) {
    console.error('getMySectionBookings error:', error);
    return sendSafeError(res, error, 'Failed to fetch section bookings.');
  }
};

/**
 * GET /api/v1/sections/bookings/all
 * Admin view all section bookings
 */
export const getAllSectionBookings = async (req: Request, res: Response) => {
  try {
    const bookings = await (prisma as any).customSectionBooking.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        item: {
          select: {
            id: true,
            title: true,
            location: true,
            image: true,
            itemType: true,
            price: true,
            priceUnit: true,
            badge: true,
            section: { select: { title: true } },
            category: { select: { name: true } },
          },
        },
      },
    });

    return res.status(200).json({ success: true, data: bookings });
  } catch (error: any) {
    console.error('getAllSectionBookings error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * PUT /api/v1/sections/bookings/:id/status
 * Admin update booking status
 */
export const updateSectionBookingStatus = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const updated = await (prisma as any).customSectionBooking.update({
      where: { id },
      data: { status },
    });

    return res.status(200).json({ success: true, data: updated });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// ==========================================
// ADVANCE FILTERS & THEMES CMS (ADMIN & USER)
// ==========================================

export const DEFAULT_ADVANCE_FILTERS = [
  {
    id: 'filter_wed_themes',
    title: 'Wedding Themes & Mandaps',
    subtitle: 'Royal palaces, varmala stages & destination packages',
    tag: 'WEDDING',
    route: '/(tabs)/explore?category=Wedding Themes',
    category: 'Wedding Themes',
    keywords: ['wedding', 'mandap', 'varmala', 'palace', 'royal', 'stage', 'vivah'],
    icon: 'Crown',
    filterType: 'THEME',
    order: 1,
    isActive: true,
  },
  {
    id: 'filter_bday_themes',
    title: 'Birthday Themes & Fiesta',
    subtitle: 'Neon backdrops, DJ parties, magicians & cake setups',
    tag: 'BIRTHDAY',
    route: '/(tabs)/explore?category=Birthday Themes',
    category: 'Birthday Themes',
    keywords: ['birthday', 'party', 'neon', 'dj', 'balloon', 'kids'],
    icon: 'Cake',
    filterType: 'THEME',
    order: 2,
    isActive: true,
  },
  {
    id: 'filter_catering_56',
    title: 'Catering & 56-Bhog Feasts',
    subtitle: 'Pure Desi Ghee banquets, live chaat & mocktails',
    tag: 'CATERING',
    route: '/(tabs)/explore?category=Catering',
    category: 'Catering',
    keywords: ['catering', 'food', 'plate', 'buffet', 'ghee', 'veg', 'feast'],
    icon: 'Utensils',
    filterType: 'OCCASION',
    order: 3,
    isActive: true,
  },
  {
    id: 'filter_baby_shower',
    title: 'Baby Shower & Mom-to-Be',
    subtitle: 'Pastel balloon arches, high tea & cradle setups',
    tag: 'BABY',
    route: '/(tabs)/explore?category=Baby Shower',
    category: 'Baby Shower',
    keywords: ['baby', 'cradle', 'shower', 'balloon', 'pastel'],
    icon: 'Gift',
    filterType: 'OCCASION',
    order: 4,
    isActive: true,
  },
  {
    id: 'filter_roka_engage',
    title: 'Engagements & Roka Setups',
    subtitle: 'Ring ceremony stages, acoustic music & fairy lights',
    tag: 'ROKA',
    route: '/(tabs)/explore?category=Engagements',
    category: 'Engagements',
    keywords: ['engagement', 'roka', 'ring', 'sangeet', 'ceremony'],
    icon: 'Sparkles',
    filterType: 'OCCASION',
    order: 5,
    isActive: true,
  },
  {
    id: 'filter_mandap_decor',
    title: 'Mandap & Haldi Decor',
    subtitle: 'Haldi bohemian, fairy forest lights & fresh florals',
    tag: 'DECOR',
    route: '/(tabs)/explore?category=Decor',
    category: 'Decor',
    keywords: ['decor', 'haldi', 'mandap', 'floral', 'flower', 'lights'],
    icon: 'Palette',
    filterType: 'THEME',
    order: 6,
    isActive: true,
  },
  {
    id: 'filter_budget_friendly',
    title: 'Budget Under ₹30,000',
    subtitle: 'Affordable verified packages with 100% quality assurance',
    tag: 'BUDGET',
    route: '/(tabs)/explore?priceRange=under_30k',
    category: 'All',
    keywords: ['budget', 'affordable', 'value', 'pocket'],
    icon: 'Tag',
    filterType: 'BUDGET',
    order: 7,
    isActive: true,
  },
  {
    id: 'filter_large_capacity',
    title: 'Grand Capacity (500+ Guests)',
    subtitle: 'Spacious AC halls, sprawling lawns & massive valet parking',
    tag: 'GRAND',
    route: '/(tabs)/explore?capacity=500_plus',
    category: 'Venues',
    keywords: ['capacity', 'grand', '500', 'spacious', 'lawn'],
    icon: 'Layers',
    filterType: 'CAPACITY',
    order: 8,
    isActive: true,
  },
];

/**
 * GET /api/v1/sections/filters
 * Fetch all advance celebration filters & themes
 */
export const getAllAdvanceFilters = async (req: Request, res: Response) => {
  try {
    const raw = await prisma.announcement.findMany({
      where: { targetAudience: 'ADV_FILTER' },
      orderBy: { createdAt: 'desc' },
    });

    if (!raw || raw.length === 0) {
      return res.status(200).json({ success: true, data: DEFAULT_ADVANCE_FILTERS });
    }

    const customFilters = raw.map((item) => {
      let meta: any = {};
      try {
        meta = JSON.parse(item.message);
      } catch {
        meta = {};
      }
      return {
        id: item.id,
        title: item.title,
        subtitle: meta.subtitle || '',
        tag: meta.tag || item.priority || 'FEATURED',
        route: meta.route || `/(tabs)/explore?category=${encodeURIComponent(item.title)}`,
        category: meta.category || item.title,
        keywords: Array.isArray(meta.keywords) ? meta.keywords : (meta.keywords ? String(meta.keywords).split(',').map((s: string) => s.trim()) : [item.title.toLowerCase()]),
        icon: meta.icon || 'Sparkles',
        filterType: item.priority || meta.filterType || 'THEME',
        order: meta.order || 0,
        isActive: item.isActive,
        createdAt: item.createdAt,
      };
    });

    return res.status(200).json({ success: true, data: customFilters });
  } catch (error: any) {
    console.error('getAllAdvanceFilters error:', error);
    return res.status(200).json({ success: true, data: DEFAULT_ADVANCE_FILTERS });
  }
};

/**
 * POST /api/v1/sections/filters
 * Admin create new advance filter / theme
 */
export const createAdvanceFilter = async (req: Request, res: Response) => {
  try {
    const { title, subtitle, tag, route, category, keywords, icon, filterType = 'THEME', order = 0 } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, error: 'Filter title is required' });
    }

    const payload = {
      subtitle: subtitle?.trim() || '',
      tag: (tag || 'FEATURED').trim().toUpperCase(),
      route: route?.trim() || `/(tabs)/explore?category=${encodeURIComponent(title.trim())}`,
      category: category?.trim() || title.trim(),
      keywords: Array.isArray(keywords) ? keywords : String(keywords || '').split(',').map((k: string) => k.trim()).filter(Boolean),
      icon: icon?.trim() || 'Sparkles',
      filterType: filterType?.trim() || 'THEME',
      order: typeof order === 'number' ? order : 0,
    };

    const created = await prisma.announcement.create({
      data: {
        title: title.trim(),
        message: JSON.stringify(payload),
        targetAudience: 'ADV_FILTER',
        priority: payload.filterType,
        isActive: true,
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Advance filter created successfully',
      data: {
        id: created.id,
        title: created.title,
        ...payload,
        isActive: created.isActive,
      },
    });
  } catch (error: any) {
    console.error('createAdvanceFilter error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * PUT /api/v1/sections/filters/:id
 * Admin update advance filter
 */
export const updateAdvanceFilter = async (req: Request, res: Response) => {
  try {
    const filterId = String(req.params.id);
    const { title, subtitle, tag, route, category, keywords, icon, filterType, isActive, order } = req.body;

    const existing = await prisma.announcement.findUnique({ where: { id: filterId } });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Filter not found' });
    }

    let currentMeta: any = {};
    try {
      currentMeta = JSON.parse(existing.message);
    } catch { }

    const payload = {
      subtitle: subtitle !== undefined ? subtitle.trim() : currentMeta.subtitle,
      tag: tag !== undefined ? tag.trim().toUpperCase() : currentMeta.tag,
      route: route !== undefined ? route.trim() : currentMeta.route,
      category: category !== undefined ? category.trim() : currentMeta.category,
      keywords: keywords !== undefined ? (Array.isArray(keywords) ? keywords : String(keywords).split(',').map((k: string) => k.trim())) : currentMeta.keywords,
      icon: icon !== undefined ? icon.trim() : currentMeta.icon,
      filterType: filterType !== undefined ? filterType.trim() : (existing.priority || 'THEME'),
      order: order !== undefined ? Number(order) : (currentMeta.order || 0),
    };

    const updated = await prisma.announcement.update({
      where: { id: filterId },
      data: {
        ...(title !== undefined && { title: title.trim() }),
        message: JSON.stringify(payload),
        ...(filterType !== undefined && { priority: payload.filterType }),
        ...(isActive !== undefined && { isActive: Boolean(isActive) }),
      },
    });

    return res.status(200).json({
      success: true,
      message: 'Advance filter updated successfully',
      data: {
        id: updated.id,
        title: updated.title,
        ...payload,
        isActive: updated.isActive,
      },
    });
  } catch (error: any) {
    console.error('updateAdvanceFilter error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * DELETE /api/v1/sections/filters/:id
 * Admin delete advance filter
 */
export const deleteAdvanceFilter = async (req: Request, res: Response) => {
  try {
    const filterId = String(req.params.id);
    await prisma.announcement.delete({ where: { id: filterId } });
    return res.status(200).json({ success: true, message: 'Filter deleted successfully' });
  } catch (error: any) {
    console.error('deleteAdvanceFilter error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};
