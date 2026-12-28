const express = require('express');
const router = express.Router();
const {
  getPublicResults,
  getPublicResultEvents,
  getPublicResultsForEvent,
} = require('../controllers/publicController');
const { getPublicResultCards } = require('../controllers/resultCardController');

router.get('/results', getPublicResults);
router.get('/results/events', getPublicResultEvents);
router.get('/results/cards', getPublicResultCards); // must stay above /results/:eventId
router.get('/results/:eventId', getPublicResultsForEvent);

module.exports = router;
