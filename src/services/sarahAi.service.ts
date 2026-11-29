import { GoogleGenerativeAI } from '@google/generative-ai';

// Initialize Gemini Client
const apiKey = process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'put_your_google_gemini_api_key_here'
  ? process.env.GEMINI_API_KEY
  : '';

const genAI = apiKey ? new GoogleGenerativeAI(apiKey) : null;

export interface ExtractedCelebrationEntities {
  celebrationType?: string;
  category?: string;
  subCategory?: string;
  city?: string;
  maxBudget?: number;
  guestCount?: number;
  foodPreference?: 'VEG' | 'NON_VEG' | 'BOTH';
  features?: string[];
  date?: string;
  summary: string;
}

export interface SarahChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface SarahListingCard {
  id: string;
  title: string;
  subtitle?: string;
  category: string;
  subCategory?: string;
  price: number;
  priceUnit?: string;
  image: string;
  location?: string;
  rating?: number;
  badge?: string;
}

// Celebration keywords dictionary for heuristic matching
const OCCASION_DICT: Record<string, string> = {
  wedding: 'WEDDING',
  shaadi: 'WEDDING',
  vivah: 'WEDDING',
  reception: 'WEDDING',
  mandap: 'WEDDING',
  sangeet: 'HALDI_SANGEET',
  haldi: 'HALDI_SANGEET',
  mehendi: 'MEHNDI',
  mehndi: 'MEHNDI',
  birthday: 'BIRTHDAY',
  bday: 'BIRTHDAY',
  anniversary: 'ANNIVERSARY',
  bachelor: 'BACHELOR_PARTY',
  bachelorette: 'BACHELOR_PARTY',
  cocktail: 'COCKTAIL_PARTY',
  pool: 'POOL_PARTY',
  kitty: 'KITTY_PARTY',
  puja: 'FESTIVE',
  katha: 'FESTIVE',
  corporate: 'OFFICE_EVENTS',
  office: 'OFFICE_EVENTS',
  reunion: 'REUNION',
  farewell: 'REUNION',
  baby: 'BABY_SHOWER',
  naming: 'NAMING_CEREMONY',
};

const CATEGORY_DICT: Record<string, string> = {
  banquet: 'VENUE',
  hall: 'VENUE',
  resort: 'VENUE',
  lawn: 'VENUE',
  palace: 'VENUE',
  villa: 'VENUE',
  catering: 'CATERING',
  buffet: 'CATERING',
  food: 'CATERING',
  dining: 'RESTAURANT',
  restaurant: 'RESTAURANT',
  restro: 'RESTAURANT',
  cafe: 'RESTAURANT',
  lounge: 'RESTAURANT',
  dj: 'DJ_MUSIC',
  sound: 'DJ_MUSIC',
  music: 'DJ_MUSIC',
  dhol: 'DJ_MUSIC',
  pyro: 'DJ_MUSIC',
  photo: 'PHOTOGRAPHY',
  photographer: 'PHOTOGRAPHY',
  drone: 'PHOTOGRAPHY',
  cinema: 'PHOTOGRAPHY',
  makeup: 'MAKEUP',
  makeover: 'MAKEUP',
  decor: 'DECORATION',
  decoration: 'DECORATION',
  floral: 'DECORATION',
  flowers: 'DECORATION',
  pandit: 'PRIEST_PANDIT',
  priest: 'PRIEST_PANDIT',
};

const SUBCAT_DICT: Record<string, string> = {
  'ac banquet': 'Grand AC Banquet Halls',
  'open lawn': 'Spacious Open Lawns & Farmhouses',
  'heritage': 'Heritage Resorts & Palaces',
  'pool villa': 'Private Pool Villas & Lawns',
  'cocktail lounge': 'Cocktail Lounges & VIP Tables',
  'pure veg': '100% Pure Veg & Satvik',
  'veg buffet': 'Royal Wedding Buffets',
  '4k drone': 'Pre-Wedding & 4K Cinema',
  'candid': 'Candid Wedding Photography',
  'punjabi dhol': 'Baraat DJ & Punjabi Dhol',
  'party dj': 'Private Party DJ & Sound',
  'cold pyro': 'Private Party DJ & Sound',
  'dry ice': 'Private Party DJ & Sound',
  'floral mandap': 'Mandap & Stage Decor',
  'bridal makeup': 'Bridal Makeup & Styling',
  'airbrush': 'HD & Airbrush Bridal Makeover',
};

const CITIES = ['patna', 'hyderabad', 'mumbai', 'delhi', 'bangalore', 'bengaluru', 'pune', 'jaipur', 'kolkata', 'chennai', 'ahmedabad', 'lucknow', 'chandigarh', 'varanasi'];

/**
 * Heuristic fallback parser when Gemini API key is missing or offline
 */
export function heuristicExtractEntities(query: string): ExtractedCelebrationEntities {
  const q = query.toLowerCase();
  let celebrationType: string | undefined;
  let category: string | undefined;
  let subCategory: string | undefined;
  let city: string | undefined;
  let maxBudget: number | undefined;
  let guestCount: number | undefined;
  let foodPreference: 'VEG' | 'NON_VEG' | 'BOTH' | undefined;
  const features: string[] = [];

  // 1. Detect Occasion
  for (const [key, val] of Object.entries(OCCASION_DICT)) {
    if (q.includes(key)) {
      celebrationType = val;
      break;
    }
  }

  // 2. Detect Category
  for (const [key, val] of Object.entries(CATEGORY_DICT)) {
    if (q.includes(key)) {
      category = val;
      break;
    }
  }

  // 3. Detect SubCategory
  for (const [key, val] of Object.entries(SUBCAT_DICT)) {
    if (q.includes(key)) {
      subCategory = val;
      break;
    }
  }

  // 4. Detect City
  for (const c of CITIES) {
    if (q.includes(c)) {
      city = c.charAt(0).toUpperCase() + c.slice(1);
      break;
    }
  }

  // 5. Detect Budget (e.g., "under 80000", "80k", "under 1 lakh", "budget 50000")
  const lakhMatch = q.match(/(\d+(?:\.\d+)?)\s*(?:lakh|lakhs|lac|lacs)/i);
  if (lakhMatch) {
    maxBudget = Math.round(parseFloat(lakhMatch[1]) * 100000);
  } else {
    const kMatch = q.match(/(\d+)\s*k\b/i);
    if (kMatch) {
      maxBudget = parseInt(kMatch[1]) * 1000;
    } else {
      const numBudgetMatch = q.match(/(?:under|below|budget|within|upto|max)\s*(?:rs\.?|inr|₹)?\s*(\d{4,8})/i);
      if (numBudgetMatch) {
        maxBudget = parseInt(numBudgetMatch[1]);
      }
    }
  }

  // 6. Detect Guest Count (e.g., "for 300 guests", "200 pax", "150 people")
  const guestMatch = q.match(/(\d+)\s*(?:guests?|people|pax|persons?|members?)/i);
  if (guestMatch) {
    guestCount = parseInt(guestMatch[1]);
  }

  // 7. Detect Food Preference
  if (q.includes('pure veg') || q.includes('pure-veg') || q.includes('only veg') || q.includes('satvik')) {
    foodPreference = 'VEG';
    features.push('Pure Veg');
  } else if (q.includes('non veg') || q.includes('non-veg') || q.includes('chicken') || q.includes('mutton')) {
    foodPreference = 'NON_VEG';
    features.push('Non-Veg');
  }

  // 8. Specific Features
  if (q.includes('ac ') || q.includes('central ac') || q.includes('air condition')) features.push('AC');
  if (q.includes('drone')) features.push('Drone Photography');
  if (q.includes('pyro') || q.includes('sparkler')) features.push('Cold Pyro FX');
  if (q.includes('dry ice') || q.includes('low fog')) features.push('Low-Fog Dry Ice');
  if (q.includes('parking') || q.includes('valet')) features.push('Valet Parking');
  if (q.includes('lawn') || q.includes('open lawn')) features.push('Open Lawn');
  if (q.includes('pool') || q.includes('swimming')) features.push('Swimming Pool');

  let summaryParts: string[] = [];
  if (celebrationType) summaryParts.push(celebrationType.replace(/_/g, ' '));
  if (category) summaryParts.push(category);
  if (subCategory) summaryParts.push(`(${subCategory})`);
  if (city) summaryParts.push(`in ${city}`);
  if (guestCount) summaryParts.push(`for ${guestCount} guests`);
  if (maxBudget) summaryParts.push(`within ₹${maxBudget.toLocaleString('en-IN')}`);
  if (foodPreference) summaryParts.push(`[${foodPreference}]`);

  const summary = summaryParts.length > 0
    ? `Looking for ${summaryParts.join(' ')}`
    : `Searching for: "${query}"`;

  return {
    celebrationType,
    category,
    subCategory,
    city: city || 'Patna',
    maxBudget,
    guestCount,
    foodPreference,
    features,
    summary,
  };
}

/**
 * AI-powered Entity Extractor using Google Gemini API with fallback
 */
export async function extractSearchEntities(prompt: string): Promise<ExtractedCelebrationEntities> {
  if (!genAI) {
    return heuristicExtractEntities(prompt);
  }

  try {
    const model = genAI.getGenerativeModel({
      model: 'gemini-1.5-flash',
      generationConfig: { responseMimeType: 'application/json' },
    });

    const instruction = `
You are a Natural Language Entity Extractor for HappyLokam (happylokam.com), India's premier celebration and event booking platform.
Extract celebratory booking parameters from the user query into this strict JSON format:
{
  "celebrationType": "WEDDING" | "BIRTHDAY" | "HALDI_SANGEET" | "ANNIVERSARY" | "BACHELOR_PARTY" | "POOL_PARTY" | "KITTY_PARTY" | "OFFICE_EVENTS" | "FESTIVE" | "REUNION" | "BABY_SHOWER" | null,
  "category": "VENUE" | "CATERING" | "RESTAURANT" | "DJ_MUSIC" | "DECORATION" | "PHOTOGRAPHY" | "MAKEUP" | "MEHNDI" | "PRIEST_PANDIT" | null,
  "subCategory": string or null (e.g. "Grand AC Banquet Halls", "Spacious Open Lawns & Farmhouses", "Royal Wedding Buffets", "Private Party DJ & Sound", "Baraat DJ & Punjabi Dhol", "Pre-Wedding & 4K Cinema"),
  "city": string (e.g. "Patna", "Hyderabad", "Delhi NCR", "Mumbai" or "Patna" as default),
  "maxBudget": number or null (budget in INR rupees),
  "guestCount": number or null (number of people / guests),
  "foodPreference": "VEG" | "NON_VEG" | "BOTH" | null,
  "features": string[] (e.g. ["AC", "Valet Parking", "Cold Pyro", "4K Drone"]),
  "date": string or null,
  "summary": string (concise natural language 1-line interpretation)
}

Query: "${prompt}"
JSON Output:`;

    const result = await model.generateContent(instruction);
    const text = result.response.text();
    const parsed = JSON.parse(text);

    return {
      celebrationType: parsed.celebrationType || undefined,
      category: parsed.category || undefined,
      subCategory: parsed.subCategory || undefined,
      city: parsed.city || 'Patna',
      maxBudget: typeof parsed.maxBudget === 'number' ? parsed.maxBudget : undefined,
      guestCount: typeof parsed.guestCount === 'number' ? parsed.guestCount : undefined,
      foodPreference: parsed.foodPreference || undefined,
      features: Array.isArray(parsed.features) ? parsed.features : [],
      date: parsed.date || undefined,
      summary: parsed.summary || `Searching for: "${prompt}"`,
    };
  } catch (err) {
    console.warn('[sarahAi.service] Gemini extraction error, using heuristic fallback:', err);
    return heuristicExtractEntities(prompt);
  }
}

/**
 * Sarah AI - Luxury Celebration Concierge Conversational Agent
 */
export async function chatWithSarah(
  messages: SarahChatMessage[],
  context: {
    availableInventory?: SarahListingCard[];
    city?: string;
    occasion?: string;
  }
): Promise<{
  reply: string;
  suggestedCards?: SarahListingCard[];
  suggestedQuestions?: string[];
}> {
  const userLastMsg = messages[messages.length - 1]?.content || 'Hello';
  const city = context.city || 'Patna';

  // If Gemini is not configured, use Sarah AI knowledge-base heuristic answers
  if (!genAI) {
    return generateSarahHeuristicReply(userLastMsg, context);
  }

  try {
    const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });

    const inventoryList = (context.availableInventory || [])
      .slice(0, 5)
      .map(
        (i) =>
          `• ${i.title} (${i.category}): ₹${i.price} / ${i.priceUnit || 'booking'}, Location: ${i.location || city}, Rating: ${i.rating || 4.9}⭐`
      )
      .join('\n');

    const systemPrompt = `
You are Sarah AI, the luxury celebration concierge and expert event planner at HappyLokam (happylokam.com).
Your mission is to help clients effortlessly plan weddings, birthdays, bachelor parties, Haldi/Sangeet, anniversaries, corporate galas, and religious ceremonies.

YOUR PERSONALITY & TONE:
- Warm, polite, celebratory, articulate, and highly organized.
- Knowledgeable about Indian cultural events (Haldi, Mehendi, Baraat with Dhol & Low-Fog, Pheras, Cocktail nights).
- Transparent on pricing: all prices in INR (₹). HappyLokam offers 20% token deposit to lock dates.
- Clear, formatted responses with concise bullet points and direct answers.

AVAILABLE VERIFIED INVENTORY RIGHT NOW IN ${city.toUpperCase()}:
${inventoryList || 'Luxury AC Banquets, Royal Feasts Buffets, SoundX High-Bass DJ & Cold Pyro, 4K Drone Cinema.'}

GUIDELINES:
1. Greet the customer warmly and address their specific request.
2. Recommend sensible budget splits (e.g., 40% venue, 35% catering, 10% decor, 10% music/photo, 5% contingency).
3. If user mentions guest count, calculate total estimated catering cost (Plate rate × Guests).
4. Always suggest 2-3 specific options and next steps. Keep your reply concise (under 200 words).
`;

    const conversationHistory = messages.map((m) => `${m.role === 'user' ? 'User' : 'Sarah AI'}: ${m.content}`).join('\n');
    const fullPrompt = `${systemPrompt}\n\nConversation:\n${conversationHistory}\nSarah AI:`;

    const result = await model.generateContent(fullPrompt);
    const replyText = result.response.text();

    return {
      reply: replyText.trim(),
      suggestedCards: context.availableInventory?.slice(0, 3),
      suggestedQuestions: generateSuggestedQuestions(userLastMsg),
    };
  } catch (err: any) {
    console.warn('[sarahAi.service] Gemini chat error, fallback to heuristic response:', err);
    return generateSarahHeuristicReply(userLastMsg, context);
  }
}

/**
 * Heuristic Knowledge Base for Sarah AI when offline
 */
function generateSarahHeuristicReply(
  userQuery: string,
  context: { availableInventory?: SarahListingCard[]; city?: string }
): {
  reply: string;
  suggestedCards?: SarahListingCard[];
  suggestedQuestions?: string[];
} {
  const q = userQuery.toLowerCase();
  const city = context.city || 'Patna';

  let reply = '';
  if (q.includes('wedding') || q.includes('shaadi') || q.includes('mandap')) {
    reply = `Namaste! I would love to help you plan your royal wedding in ${city}! 💍✨

For a memorable wedding celebration, here is our recommended planning blueprint:
1. **Venue**: Grand AC banquet hall with open lawn capacity (e.g. Maharani Hall or Royal Jubilee Palace).
2. **Catering**: Multi-cuisine feast buffet with live chaat & tandoor counters starting at ₹750/veg plate.
3. **Sound & Baraat**: High-bass DJ sound rig with authentic Punjabi Dhol players and low-fog dry ice blast.
4. **Cinematography**: Sony 4K candid photography with licensed aerial drone coverage.

You can lock your desired date with just a **20% token deposit** on HappyLokam. Would you like me to tailor this for your specific guest count and budget?`;
  } else if (q.includes('birthday') || q.includes('bday')) {
    reply = `Happy early celebrations! 🎂 Let's make this birthday bash incredible!

Here is our curated birthday party checklist in ${city}:
• **Venue / Rooftop Lounge**: Private party cabins, poolside lawns, or family restros with balloon canopy.
• **Music & Entertainment**: Energetic party DJ with moving LED beams, games host, and customized playlist.
• **Catering**: Delicious snack counters, finger foods, mocktails, and designer celebration cake setup.

Packages start from just ₹18,000. How many guests are you expecting?`;
  } else if (q.includes('bachelor') || q.includes('cocktail') || q.includes('party')) {
    reply = `Time to celebrate! 🎉 For the ultimate bachelor or cocktail evening in ${city}:

• **Private Pool Farmhouse / Villa**: Exclusive access with private pool, barbecue grill deck, and lawn.
• **High-Bass Sound**: 10,000W JBL line-array DJ rig with cold spark pyro guns and dry-ice blast.
• **VIP Bar & Tapas**: Signature mocktail bar, tandoor starters, and party lighting.

You can reserve verified setups instantly. Let me know your preferred dates!`;
  } else if (q.includes('dj') || q.includes('music') || q.includes('sound')) {
    reply = `Looking for rocking music? 🎵 Sound & beats are the heart of every HappyLokam celebration!

We offer:
1. **SoundX Club DJ Setup**: High-voltage bass, intelligent moving beams, and wireless mics (₹18,000+).
2. **Punjabi Dhol Beats Rig**: Authentic live dhol squad + electronic beats for energetic baraats (₹24,000+).
3. **Cold Spark Pyro & Low-Fog FX**: Safe indoor/outdoor cold fireworks and romantic cloud fog (₹4,000+ add-on).

All sound setups include a sound technician and backup DG support!`;
  } else {
    reply = `Hello and welcome to HappyLokam! ✨ I am **Sarah AI**, your dedicated luxury celebration concierge.

I can help you:
• Find verified AC banquet halls, heritage lawns, and party villas in ${city}.
• Estimate complete event budgets (venues, per-plate catering, decor, DJs, photographers).
• Check verified availability and lock dates with a 20% token deposit.

What special occasion are you planning today?`;
  }

  return {
    reply,
    suggestedCards: context.availableInventory?.slice(0, 3),
    suggestedQuestions: generateSuggestedQuestions(userQuery),
  };
}

function generateSuggestedQuestions(query: string): string[] {
  const q = query.toLowerCase();
  if (q.includes('wedding')) {
    return [
      'What are the per-plate catering rates in Patna?',
      'Show me top AC banquet halls with lawn',
      'What is included in the 4K photography package?',
    ];
  }
  if (q.includes('bachelor') || q.includes('dj')) {
    return [
      'Show me private pool villas for parties',
      'Tell me about the cold pyro & dry ice package',
      'What are the timings for party DJs?',
    ];
  }
  return [
    'Plan a 300-guest wedding under ₹3 Lakhs',
    'Show me high-bass DJ & pyro packages',
    'What are the best outdoor lawns in Patna?',
    'How does the 20% token deposit work?',
  ];
}

export const SARAH_QUICK_PROMPTS = [
  { id: 'p1', label: '💍 300-Guest Wedding in Patna', query: 'Need an AC banquet hall in Patna for 300 guests with pure veg food under 2.5 lakhs' },
  { id: 'p2', label: '🕺 Bachelor Party with DJ & Pyro', query: 'Private pool villa with high-bass DJ and cold pyro guns for bachelor party' },
  { id: 'p3', label: '🎂 100-Guest Birthday Party', query: 'Rooftop cafe or banquet in Patna for 100 guests with catering and balloon decor' },
  { id: 'p4', label: '📸 4K Pre-Wedding Cinema', query: 'Cinematic 4K drone photography team with candid wedding coverage' },
  { id: 'p5', label: '🍽️ Royal Feast Catering', query: 'Multi-cuisine catering buffet with live chaat and tandoor counters for 500 guests' },
];
