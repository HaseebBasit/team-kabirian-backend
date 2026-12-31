const express = require('express');
const router = express.Router();
const {
  getPublicResults,
  getPublicResultEvents,
  getPublicResultsForEvent,
} = require('../controllers/publicController');
const { getPublicResultCards } = require('../controllers/resultCardController');
const { getPublicStandings } = require('../controllers/standingsController');

router.get('/results', getPublicResults);
router.get('/results/events', getPublicResultEvents);
// These two must stay above /results/:eventId
router.get('/results/cards', getPublicResultCards);
router.get('/results/standings', getPublicStandings);
router.get('/results/:eventId', getPublicResultsForEvent);

module.exports = router;
