import { Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import {
  extractSearchEntities,
  chatWithSarah as runSarahChat,
  SARAH_QUICK_PROMPTS,
  SarahChatMessage,
  SarahListingCard,
  ExtractedCelebrationEntities,
} from '../services/sarahAi.service';

const prisma = new PrismaClient();

export interface NLPSearchResultItem {
  id: string;
  type: 'VENUE' | 'PARTNER_SERVICE' | 'SECTION_ITEM' | 'SAFARI';
  title: string;
  subtitle?: string;
  category: string;
  subCategory?: string;
  city?: string;
  location?: string;
  price: number;
  priceUnit?: string;
  image: string;
  images: string[];
  rating: number;
  badge?: string;
  features: string[];
  pricePerPlateVeg?: number;
  pricePerPlateNonVeg?: number;
  matchScore: number;
  matchReasons: string[];
}

/**
 * Natural Language Celebration Search
 * POST /api/v1/ai/nlp-search or GET /api/v1/ai/nlp-search?q=...
 */
export const searchListingsNLP = async (req: Request, res: Response) => {
  try {
    const rawQuery = (req.body?.query || req.query?.q || '').toString().trim();

    if (!rawQuery) {
      return res.status(400).json({
        success: false,
        error: 'Please provide a search query',
      });
    }

    // 1. Extract entities using Gemini or Heuristic Engine
    const entities: ExtractedCelebrationEntities = await extractSearchEntities(rawQuery);
    const qLower = rawQuery.toLowerCase();
    const cityLower = (entities.city || '').toLowerCase();

    // 2. Fetch inventory candidates across collections
    const [venues, partnerServices, sectionItems, safaris] = await Promise.all([
      prisma.venue.findMany({
        where: {
          OR: [
            { status: 'Active' },
            { status: 'ACTIVE' },
            { status: 'APPROVED' },
          ],
        },
        take: 50,
      }),
      prisma.partnerService.findMany({
        where: {
          isActive: true,
          status: { in: ['APPROVED', 'Active', 'ACTIVE', 'PENDING_REVIEW'] },
        },
        take: 50,
      }),
      prisma.customSectionItem.findMany({
        where: { isActive: true },
        take: 50,
      }),
      prisma.lokSafariPackage.findMany({
        take: 20,
      }),
    ]);

    const results: NLPSearchResultItem[] = [];

    // Helper for matching score
    const scoreItem = (
      title: string,
      desc: string,
      cat: string,
      subCat: string | null | undefined,
      city: string | null | undefined,
      price: number,
      maxGuests: number,
      features: string[]
    ) => {
      let score = 0;
      const reasons: string[] = [];
      const itemText = `${title} ${desc} ${cat} ${subCat || ''} ${features.join(' ')}`.toLowerCase();

      // Occasion / Category match
      if (entities.category && cat.toUpperCase().includes(entities.category.toUpperCase())) {
        score += 35;
        reasons.push(`Matches ${entities.category} category`);
      } else if (entities.celebrationType && itemText.includes(entities.celebrationType.toLowerCase())) {
        score += 25;
        reasons.push(`Suitable for ${entities.celebrationType.replace(/_/g, ' ')}`);
      }

      // Subcategory match
      if (entities.subCategory && subCat && subCat.toLowerCase().includes(entities.subCategory.toLowerCase())) {
        score += 30;
        reasons.push(`Matches subcategory "${entities.subCategory}"`);
      }

      // City match
      if (city && cityLower && (city.toLowerCase().includes(cityLower) || cityLower.includes(city.toLowerCase()))) {
        score += 20;
        reasons.push(`Located in ${city}`);
      }

      // Budget match
      if (entities.maxBudget && entities.maxBudget > 0) {
        if (price <= entities.maxBudget) {
          score += 25;
          reasons.push(`Within budget (₹${price.toLocaleString('en-IN')} ≤ ₹${entities.maxBudget.toLocaleString('en-IN')})`);
        } else if (price <= entities.maxBudget * 1.2) {
          score += 10;
          reasons.push(`Close to budget (within +20%)`);
        }
      }

      // Guest count match
      if (entities.guestCount && maxGuests >= entities.guestCount) {
        score += 15;
        reasons.push(`Accommodates ${entities.guestCount}+ guests (cap: ${maxGuests})`);
      }

      // Query keyword hits
      const words = qLower.split(/\s+/).filter((w: string) => w.length > 2);
      for (const w of words) {
        if (itemText.includes(w)) {
          score += 5;
        }
      }

      return { score, reasons };
    };

    // 3. Process Venues
    for (const v of venues) {
      const { score, reasons } = scoreItem(
        v.name,
        v.description,
        'VENUE',
        v.subCategory,
        v.city,
        v.price,
        v.maxGuests || 1000,
        v.tags || []
      );

      if (score > 10 || !entities.category || entities.category === 'VENUE') {
        results.push({
          id: v.id,
          type: 'VENUE',
          title: v.name,
          subtitle: v.subCategory || 'AC Banquet & Lawn',
          category: 'VENUE',
          subCategory: v.subCategory || undefined,
          city: v.city,
          location: v.city,
          price: v.price,
          priceUnit: 'package',
          image: v.images[0] || 'https://images.unsplash.com/photo-1519167758481-83f550bb49b3?auto=format&fit=crop&w=800&q=80',
          images: v.images,
          rating: 4.9,
          badge: 'Verified Venue',
          features: v.tags || [],
          pricePerPlateVeg: v.pricePerPlateVeg || undefined,
          pricePerPlateNonVeg: v.pricePerPlateNonVeg || undefined,
          matchScore: score,
          matchReasons: reasons,
        });
      }
    }

    // 4. Process Partner Services
    for (const p of partnerServices) {
      const { score, reasons } = scoreItem(
        p.name,
        p.description,
        p.category,
        p.subCategory,
        p.city || p.location,
        p.pricing,
        p.maxGuests || 500,
        p.features || []
      );

      if (score > 10 || (entities.category && p.category.includes(entities.category))) {
        results.push({
          id: p.id,
          type: 'PARTNER_SERVICE',
          title: p.name,
          subtitle: p.subCategory || p.description?.slice(0, 60),
          category: p.category,
          subCategory: p.subCategory || undefined,
          city: p.city,
          location: p.location || p.city,
          price: p.pricing,
          priceUnit: p.pricingUnit?.replace('PER_', 'per ')?.toLowerCase() || 'service',
          image: p.images[0] || 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?auto=format&fit=crop&w=800&q=80',
          images: p.images,
          rating: p.rating || 4.8,
          badge: 'Trusted Partner',
          features: p.features || [],
          pricePerPlateVeg: p.pricePerPlateVeg || undefined,
          pricePerPlateNonVeg: p.pricePerPlateNonVeg || undefined,
          matchScore: score,
          matchReasons: reasons,
        });
      }
    }

    // 5. Process Custom Section Items
    for (const s of sectionItems) {
      const { score, reasons } = scoreItem(
        s.title,
        s.description || '',
        s.subtitle || 'Celebration Service',
        s.subtitle,
        s.location,
        s.price,
        s.maxGuests || 500,
        s.features || []
      );

      if (score > 10 || results.length < 5) {
        results.push({
          id: s.id,
          type: 'SECTION_ITEM',
          title: s.title,
          subtitle: s.subtitle || undefined,
          category: s.subtitle || 'Service',
          subCategory: s.subtitle || undefined,
          city: s.location || 'Patna',
          location: s.location || 'Patna',
          price: s.price,
          priceUnit: s.priceUnit || 'per booking',
          image: s.image,
          images: [s.image],
          rating: s.rating || 4.9,
          badge: s.badge || 'Curated',
          features: s.features || [],
          pricePerPlateVeg: s.pricePerPlateVeg || undefined,
          pricePerPlateNonVeg: s.pricePerPlateNonVeg || undefined,
          matchScore: score,
          matchReasons: reasons,
        });
      }
    }

    // 6. Process Safaris if relevant
    if (qLower.includes('safari') || qLower.includes('tour') || qLower.includes('trip') || qLower.includes('adventure')) {
      for (const sf of safaris) {
        results.push({
          id: sf.id,
          type: 'SAFARI',
          title: sf.title,
          subtitle: sf.duration,
          category: 'SAFARI',
          city: sf.location,
          location: sf.location,
          price: sf.price,
          priceUnit: 'package',
          image: sf.imageUrl,
          images: [sf.imageUrl],
          rating: 4.9,
          badge: 'LokSafari',
          features: [sf.duration, 'Guided Experience'],
          matchScore: 60,
          matchReasons: ['Adventure Safari Match'],
        });
      }
    }

    // Sort by match score descending
    results.sort((a, b) => b.matchScore - a.matchScore);

    return res.status(200).json({
      success: true,
      query: rawQuery,
      entities,
      results: results.slice(0, 30),
      total: results.length,
      aiSummary: entities.summary,
    });
  } catch (error: any) {
    console.error('NLP Search Error:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to process natural language search',
      details: error.message,
    });
  }
};

/**
 * Sarah AI Concierge Multi-turn Chat
 * POST /api/v1/ai/chat
 */
export const chatWithSarah = async (req: Request, res: Response) => {
  try {
    const { messages, prompt, location, occasion, budget } = req.body;

    // Normalise incoming messages
    let messageList: SarahChatMessage[] = [];
    if (Array.isArray(messages) && messages.length > 0) {
      messageList = messages;
    } else if (typeof prompt === 'string' && prompt.trim()) {
      messageList = [{ role: 'user', content: prompt.trim() }];
    } else {
      return res.status(400).json({
        success: false,
        error: 'Please provide either a message list or a prompt string',
      });
    }

    // Fetch up to 6 verified listings to ground Sarah's response in actual inventory
    const [sampleVenues, sampleServices, sampleItems] = await Promise.all([
      prisma.venue.findMany({ take: 3 }),
      prisma.partnerService.findMany({
        where: { isActive: true },
        take: 3,
      }),
      prisma.customSectionItem.findMany({
        where: { isActive: true },
        take: 3,
      }),
    ]);

    const inventory: SarahListingCard[] = [
      ...sampleVenues.map((v) => ({
        id: v.id,
        title: v.name,
        subtitle: v.subCategory || 'AC Banquet & Lawn',
        category: 'VENUE',
        subCategory: v.subCategory || undefined,
        price: v.price,
        priceUnit: 'package',
        image: v.images[0] || 'https://images.unsplash.com/photo-1519167758481-83f550bb49b3?auto=format&fit=crop&w=800&q=80',
        location: v.city,
        rating: 4.9,
        badge: 'Verified Venue',
      })),
      ...sampleServices.map((p) => ({
        id: p.id,
        title: p.name,
        subtitle: p.subCategory || p.category,
        category: p.category,
        subCategory: p.subCategory || undefined,
        price: p.pricing,
        priceUnit: p.pricingUnit?.replace('PER_', 'per ')?.toLowerCase() || 'event',
        image: p.images[0] || 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?auto=format&fit=crop&w=800&q=80',
        location: p.city || p.location,
        rating: p.rating || 4.8,
        badge: 'Top Rated Partner',
      })),
      ...sampleItems.map((s) => ({
        id: s.id,
        title: s.title,
        subtitle: s.subtitle || undefined,
        category: s.subtitle || 'Curated Item',
        subCategory: s.subtitle || undefined,
        price: s.price,
        priceUnit: s.priceUnit || 'per booking',
        image: s.image,
        location: s.location || 'Patna',
        rating: s.rating || 4.9,
        badge: s.badge || 'Curated',
      })),
    ];

    const result = await runSarahChat(messageList, {
      city: location || 'Patna',
      occasion: occasion || 'Celebration',
      availableInventory: inventory,
    });

    return res.status(200).json({
      success: true,
      reply: result.reply,
      suggestedCards: result.suggestedCards || [],
      suggestedQuestions: result.suggestedQuestions || [],
    });
  } catch (error: any) {
    console.error('Sarah AI Chat Error:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to communicate with Sarah AI',
      details: error.message,
    });
  }
};

/**
 * Sarah AI Quick Prompts
 * GET /api/v1/ai/quick-prompts
 */
export const getQuickPrompts = async (_req: Request, res: Response) => {
  return res.status(200).json({
    success: true,
    prompts: SARAH_QUICK_PROMPTS,
  });
};

// Backward-compatible alias
export const chatWithAi = chatWithSarah;
