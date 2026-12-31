const express = require('express');
const router = express.Router();
const adminController = require('../controllers/adminController');
const eventController = require('../controllers/eventController');
const categoryController = require('../controllers/categoryController');
const resultCardController = require('../controllers/resultCardController');
const standingsController = require('../controllers/standingsController');
const { protect, adminOnly } = require('../middlewares/authMiddleware');

// 0. EVENT MANAGEMENT (ADMIN)
router.post('/events', protect, adminOnly, eventController.createEvent);
router.put('/events/:id', protect, adminOnly, eventController.updateEvent);
router.put('/events/:id/status', protect, adminOnly, eventController.updateEventStatus);
router.put('/events/:id/toggle-video-lock', protect, adminOnly, eventController.toggleEventVideoLock);
router.put('/events/:id/video-lock', protect, adminOnly, eventController.toggleEventVideoLock);
router.delete('/events/:id', protect, adminOnly, eventController.deleteEvent);

// 1. DASHBOARD
router.get('/dashboard', protect, adminOnly, adminController.getAdminDashboard);
router.get('/', protect, adminOnly, adminController.getAdminDashboard);

// 2. NOTIFICATIONS
router.get('/notifications', protect, adminOnly, (req, res, next) => {
  if (typeof adminController.getNotifications === 'function') {
    return adminController.getNotifications(req, res, next);
  }
  return res.status(200).json({ success: true, data: [] });
});
router.patch('/notifications/read-all', protect, adminOnly, (req, res, next) => {
  if (typeof adminController.markAllNotificationsAsRead === 'function') {
    return adminController.markAllNotificationsAsRead(req, res, next);
  }
  return res.status(200).json({ success: true, message: 'All read' });
});

// 3. CATEGORIES
router.get('/events/:eventId/categories', protect, adminOnly, adminController.getEventCategories);
router.get('/categories', protect, adminOnly, adminController.getEventCategories);
router.post('/events/:eventId/categories', protect, adminOnly, categoryController.createCategory);
router.post('/categories', protect, adminOnly, categoryController.createCategory);
router.put('/categories/:id', protect, adminOnly, categoryController.updateCategory);
router.patch('/categories/:id', protect, adminOnly, categoryController.updateCategory);
router.delete('/categories/:id', protect, adminOnly, categoryController.deleteCategory);

// 4. TEAMS & REGISTRATIONS
router.get('/events/:eventId/registrations', protect, adminOnly, adminController.getEventRegistrations);
router.get('/events/:eventId/teams', protect, adminOnly, adminController.getEventRegistrations);
router.get('/registrations', protect, adminOnly, adminController.getEventRegistrations);
router.get('/teams', protect, adminOnly, adminController.getEventRegistrations);
router.get('/registrations/:id', protect, adminOnly, adminController.getRegistrationById);
router.get('/teams/:id', protect, adminOnly, adminController.getRegistrationById);
router.put('/registrations/:id', protect, adminOnly, adminController.updateRegistrationTeam);
router.patch('/registrations/:id', protect, adminOnly, adminController.updateRegistrationTeam);
router.put('/teams/:id', protect, adminOnly, adminController.updateRegistrationTeam);
router.patch('/teams/:id', protect, adminOnly, adminController.updateRegistrationTeam);

// ATHLETE MANAGEMENT (ADMIN)
router.put('/registrations/:id/athletes/:athleteId', protect, adminOnly, adminController.updateRegistrationAthlete);
router.delete('/registrations/:id/athletes/:athleteId', protect, adminOnly, adminController.deleteRegistrationAthlete);
router.put('/events/:eventId/registrations/:id/athletes/:athleteId', protect, adminOnly, adminController.updateRegistrationAthlete);
router.delete('/events/:eventId/registrations/:id/athletes/:athleteId', protect, adminOnly, adminController.deleteRegistrationAthlete);

// VERIFY PAYMENT & STATUS MUTATIONS
router.all('/registrations/:id/verify-payment', protect, adminOnly, adminController.updateRegistrationStatus);
router.all('/registrations/:id/status', protect, adminOnly, adminController.updateRegistrationStatus);
router.all('/payments/:id/verify-payment', protect, adminOnly, adminController.updateRegistrationStatus);
router.all('/payments/:id/status', protect, adminOnly, adminController.updateRegistrationStatus);

router.post('/registrations/:id/approve', protect, adminOnly, (req, res) => {
  req.body.status = 'approved';
  return adminController.updateRegistrationStatus(req, res);
});
router.post('/registrations/:id/reject', protect, adminOnly, (req, res) => {
  req.body.status = 'rejected';
  return adminController.updateRegistrationStatus(req, res);
});

// 5. RESULTS MANAGEMENT ROUTES
router.get('/results', adminController.getPublicResults);
router.post('/results', protect, adminOnly, adminController.assignResult);
router.put('/results/:id/toggle-publish', protect, adminOnly, adminController.toggleResultPublish);
router.get('/admin/results', adminController.getPublicResults);
router.post('/admin/results', protect, adminOnly, adminController.assignResult);
router.put('/admin/results/:id/toggle-publish', protect, adminOnly, adminController.toggleResultPublish);
// Per-pool ranking: awards Gold, Silver, 1st Bronze, 2nd Bronze by score, Participation to the rest
router.post('/results/rank-pool', protect, adminOnly, adminController.rankPoolResults);

// 5A. RESULT CARDS (finalised podium card per division / pool, shown on the public Results page)
router.get('/result-cards', protect, adminOnly, resultCardController.getAdminResultCards);
router.post('/result-cards', protect, adminOnly, resultCardController.saveResultCard);
router.post('/result-cards/bulk-publish', protect, adminOnly, resultCardController.bulkPublishResultCards);
router.post('/result-cards/bulk-unpublish', protect, adminOnly, resultCardController.bulkUnpublishResultCards);

// 5A-2. OVERALL TEAM STANDINGS, PODIUM ANNOUNCEMENT AND TEAM PROFILES (city, flag, coach)
router.get('/standings', protect, adminOnly, standingsController.getAdminStandings);
router.put('/standings/settings', protect, adminOnly, standingsController.saveStandingsSettings);
router.get('/team-profiles', protect, adminOnly, standingsController.getTeamProfiles);
router.put('/team-profiles', protect, adminOnly, standingsController.saveTeamProfile);

// 5B. POOLS (split a large category / division into pools)
router.post('/pools/auto-split', protect, adminOnly, adminController.autoSplitPools);
router.put('/pools/assign', protect, adminOnly, adminController.assignPool);

// 6. PAYMENTS LIST
router.get('/events/:eventId/payments', protect, adminOnly, adminController.getPayments);
router.get('/payments', protect, adminOnly, adminController.getPayments);

module.exports = router;