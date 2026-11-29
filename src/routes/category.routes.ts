import { Router } from 'express';
import {
  getAllCategories,
  getCategoryById,
  createCategory,
  updateCategory,
  deleteCategory,
  clearAllCategories,
  createSubCategory,
  updateSubCategory,
  deleteSubCategory,
  createSectionItem,
} from '../controllers/section.controller';
import { requireAdmin } from '../middleware/auth.middleware';

const router = Router();

// Public browsing
router.get('/', getAllCategories);

// Admin Category Management (Protected)
router.delete('/clear/all', requireAdmin, clearAllCategories);
router.delete('/clear-all', requireAdmin, clearAllCategories);

router.get('/:id', getCategoryById);
router.post('/', requireAdmin, createCategory);
router.put('/:id', requireAdmin, updateCategory);
router.delete('/:id', requireAdmin, deleteCategory);

// Subcategories Management (Nested 3-Tier CRUD)
router.post('/:categoryId/subcategories', requireAdmin, createSubCategory);
router.put('/:categoryId/subcategories/:subId', requireAdmin, updateSubCategory);
router.delete('/:categoryId/subcategories/:subId', requireAdmin, deleteSubCategory);

// Category Items
router.post('/:categoryId/items', requireAdmin, createSectionItem);

export default router;
