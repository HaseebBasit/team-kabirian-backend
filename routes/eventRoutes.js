const express = require('express');
const router = express.Router();

const {
  getEvents,
  getPublicEvents,
  getEventById,
  createEvent,
  updateEvent,
  updateEventStatus,
  deleteEvent,
  toggleEventVideoLock,
} = require('../controllers/eventController');

const adminController = require('../controllers/adminController');
const categoryController = require('../controllers/categoryController');
const { protect, adminOnly } = require('../middlewares/authMiddleware');

// 1. STANDARD EVENT ROUTES
router.get('/', getEvents);
router.get('/public', getPublicEvents);
router.get('/:id', getEventById);
router.post('/', protect, adminOnly, createEvent);
router.put('/:id', protect, adminOnly, updateEvent);
router.put('/:id/status', protect, adminOnly, updateEventStatus);
router.put('/:id/toggle-video-lock', protect, adminOnly, toggleEventVideoLock);
router.put('/:id/video-lock', protect, adminOnly, toggleEventVideoLock);
router.delete('/:id', protect, adminOnly, deleteEvent);

// 2. ADMIN PORTAL DIRECT EVENT SUB-ROUTES
// (Admin pages call /api/v1/events/:id/categories, :id/teams, :id/payments)
router.get('/:id/categories', protect, adminOnly, adminController.getEventCategories);
router.get('/:id/divisions', protect, adminOnly, adminController.getEventCategories);
router.post('/:id/categories', protect, adminOnly, categoryController.createCategory);
router.post('/:id/divisions', protect, adminOnly, categoryController.createCategory);

router.get('/:id/teams', protect, adminOnly, adminController.getEventRegistrations);
router.get('/:id/registrations', protect, adminOnly, adminController.getEventRegistrations);

router.get('/:id/payments', protect, adminOnly, adminController.getPayments);

module.exports = router;
