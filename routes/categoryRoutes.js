const express = require('express');
const router = express.Router();

const categoryController = require('../controllers/categoryController');
const { protect, adminOnly } = require('../middlewares/authMiddleware');

// Get categories (Handles /api/v1/categories AND /api/v1/categories?eventId=...)
router.get('/', categoryController.getCategories);

// Handles /api/v1/categories/event/:eventId
router.get('/event/:eventId', categoryController.getCategoriesByEvent);

// Single category
router.get('/:id', categoryController.getCategoryById);

// Admin Mutation routes
router.post('/', protect, adminOnly, categoryController.createCategory);
router.put('/:id', protect, adminOnly, categoryController.updateCategory);
router.patch('/:id', protect, adminOnly, categoryController.updateCategory);
router.delete('/:id', protect, adminOnly, categoryController.deleteCategory);

module.exports = router;