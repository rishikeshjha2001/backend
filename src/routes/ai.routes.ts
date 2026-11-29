import { Router } from 'express';
import {
  chatWithSarah,
  searchListingsNLP,
  getQuickPrompts,
} from '../controllers/ai.controller';

const router = Router();

// Sarah AI Concierge Chat
router.post('/chat', chatWithSarah);

// Natural Language Celebration Search (both POST and GET supported)
router.post('/nlp-search', searchListingsNLP);
router.get('/nlp-search', searchListingsNLP);

// Sarah AI Quick Prompts
router.get('/quick-prompts', getQuickPrompts);

export default router;
