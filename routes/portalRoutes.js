const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');

// Models
const Event = require('../models/Event');
const Category = require('../models/Category');
const Registration = require('../models/Registration');
const { findRegistrations } = require('../utils/registrationCache');
const Notification = require('../models/Notification');
const portalController = require('../controllers/portalController');
const adminController = require('../controllers/adminController');
const videoController = require('../controllers/videoController');
const resultController = require('../controllers/resultController');
const videoUpload = require('../middlewares/videoUploadMiddleware');
const { extractYouTubeId, normalizeVideoUrl } = require('../utils/youtubeService');
const { detectVideoProvider } = require('../utils/videoStorageService');
const {
  cleanStr,
  findTargetAthlete,
  findTargetAthleteCategory,
  applyVideoToAthleteCategory,
  stripPrivateResultFields,
  RESULT_SLOT_FIELDS,
} = require('../utils/categoryMatcher');

// Middlewares
const { protect, adminOnly, ownsRegistration } = require('../middlewares/authMiddleware');
const User = require('../models/User');

const OBJECT_ID_RE = /^[a-f\d]{24}$/i;

// Server-side price floor: sum of the official fee of every athlete-category selection,
// mirroring the frontend pricing (PKR: baseFee/fee/entryFee, USD: baseFeeUSD or 20).
// Client-sent totals can never be lower than this.
const computeServerBaseFee = async (athletes, isUSD, targetEvent = null) => {
  const ids = [];
  const selectedEntries = [];
  (Array.isArray(athletes) ? athletes : []).forEach((ath) => {
    (ath?.selectedCategories || ath?.categories || []).forEach((c) => {
      selectedEntries.push(c);
      const id = typeof c === 'object' && c !== null ? c.categoryId || c._id || c.id : c;
      if (id && OBJECT_ID_RE.test(String(id))) ids.push(String(id));
    });
  });
  if (selectedEntries.length === 0) return 0;

  const cats = ids.length > 0
    ? await Category.find({ _id: { $in: [...new Set(ids)] } })
        .select('baseFee fee entryFee baseFeeUSD')
        .lean()
    : [];
  const feeMap = {};
  cats.forEach((c) => {
    feeMap[String(c._id)] = isUSD
      ? Number(c.baseFeeUSD) > 0 ? Number(c.baseFeeUSD) : 20
      : Number(c.baseFee ?? c.fee ?? c.entryFee ?? 0);
  });

  const embeddedFeeByName = {};
  if (Array.isArray(targetEvent?.categories)) {
    targetEvent.categories.forEach((c) => {
      if (c && typeof c === 'object') {
        const feeVal = isUSD
          ? Number(c.baseFeeUSD) > 0 ? Number(c.baseFeeUSD) : 20
          : Number(c.fee ?? c.baseFee ?? c.entryFee ?? c.price ?? 0);
        if (c._id) feeMap[String(c._id)] = feeMap[String(c._id)] ?? feeVal;
        if (c.name) embeddedFeeByName[String(c.name).trim().toLowerCase()] = feeVal;
      }
    });
  }

  return selectedEntries.reduce((sum, entry) => {
    const id = typeof entry === 'object' && entry !== null ? entry.categoryId || entry._id || entry.id : entry;
    const name = typeof entry === 'object' && entry !== null ? (entry.categoryName || entry.name || '') : '';
    if (id && feeMap[String(id)] !== undefined) return sum + feeMap[String(id)];
    if (name && embeddedFeeByName[String(name).trim().toLowerCase()] !== undefined) {
      return sum + embeddedFeeByName[String(name).trim().toLowerCase()];
    }
    return sum;
  }, 0);
};

// Helper to enrich athletes in registrations with human-readable category details
const enrichRegistrationsWithCategories = async (registrations) => {
  if (!Array.isArray(registrations) || registrations.length === 0) return registrations;

  try {
    const allCategories = await Category.find().select('_id name title eventId subcategories subCategories fee').lean();
    const categoryMap = {};
    allCategories.forEach((cat) => {
      const idStr = cat._id ? cat._id.toString() : '';
      if (idStr) {
        categoryMap[idStr] = cat.name || cat.title || '';
      }
    });

    const isHexId = (str) => typeof str === 'string' && /^[0-9a-fA-F]{24}$/.test(str.trim());

    return registrations.map((reg) => {
      if (!Array.isArray(reg.athletes)) return reg;
      const enrichedAthletes = reg.athletes.map((ath) => {
        let catName = ath.categoryName || '';

        const rawCats = Array.isArray(ath.selectedCategories) && ath.selectedCategories.length > 0
          ? ath.selectedCategories
          : Array.isArray(ath.categories) && ath.categories.length > 0
          ? ath.categories
          : [];

        if (!catName || isHexId(catName)) {
          if (catName && isHexId(catName) && categoryMap[catName.trim()]) {
            catName = categoryMap[catName.trim()];
          } else {
            for (const item of rawCats) {
              const id = typeof item === 'object' && item !== null
                ? (item.categoryId || item._id || item.id || '').toString()
                : (item || '').toString();
              if (id && categoryMap[id]) {
                catName = categoryMap[id];
                break;
              }
              if (typeof item === 'object' && item !== null && (item.name || item.categoryName)) {
                const nameCandidate = item.name || item.categoryName;
                if (!isHexId(nameCandidate)) {
                  catName = nameCandidate;
                  break;
                }
              }
            }
          }
        }

        const catVideos = Array.isArray(ath.categoryVideos) ? ath.categoryVideos : [];
        const normalizedCategories = rawCats.map((item, idx) => {
          const id =
            typeof item === 'object' && item !== null
              ? (item.categoryId || item._id || item.id || '').toString()
              : String(item || '').trim();
          const altCatEntry =
            Array.isArray(ath.categories) && typeof ath.categories[idx] === 'object' && ath.categories[idx] !== null
              ? ath.categories[idx]
              : Array.isArray(ath.selectedCategories) &&
                typeof ath.selectedCategories[idx] === 'object' &&
                ath.selectedCategories[idx] !== null
              ? ath.selectedCategories[idx]
              : null;

          if (typeof item === 'object' && item !== null) {
            const resolvedName = (item.name && !isHexId(item.name))
              ? item.name
              : (item.categoryName && !isHexId(item.categoryName))
              ? item.categoryName
              : (categoryMap[id] || id);
            const resolvedSub = item.subCategory || item.selectedSubcategory || item.division || item.subDivision || ath.subCategory || 'Standard Open';
            const cvMatch = catVideos.find(
              (cv) =>
                (cv.categoryIndex !== undefined && cv.categoryIndex === idx) ||
                (id && cv.categoryId && String(cv.categoryId) === id) ||
                (resolvedName && cv.categoryName && cleanStr(cv.categoryName) === cleanStr(resolvedName))
            );
            const resolvedVideoUrl = item.videoUrl || altCatEntry?.videoUrl || cvMatch?.videoUrl || null;
            return {
              ...item,
              categoryId: id,
              name: resolvedName,
              categoryName: resolvedName,
              subCategory: resolvedSub,
              division: resolvedSub,
              ...(resolvedVideoUrl
                ? {
                    videoUrl: resolvedVideoUrl,
                    videoProvider: item.videoProvider || altCatEntry?.videoProvider || cvMatch?.videoProvider || null,
                    youtubeId: item.youtubeId || altCatEntry?.youtubeId || cvMatch?.youtubeId || null,
                    videoStatus: item.videoStatus || altCatEntry?.videoStatus || cvMatch?.videoStatus || 'submitted',
                    submittedAt: item.submittedAt || altCatEntry?.submittedAt || cvMatch?.submittedAt || null,
                  }
                : {}),
            };
          }
          const resolvedName = categoryMap[id] || id;
          const cvMatch = catVideos.find(
            (cv) =>
              (cv.categoryIndex !== undefined && cv.categoryIndex === idx) ||
              (id && cv.categoryId && String(cv.categoryId) === id)
          );
          const resolvedVideoUrl = altCatEntry?.videoUrl || cvMatch?.videoUrl || null;
          return {
            categoryId: id,
            name: resolvedName,
            categoryName: resolvedName,
            subCategory: ath.subCategory || ath.belt || 'Standard Open',
            division: ath.subCategory || ath.belt || 'Standard Open',
            ...(resolvedVideoUrl
              ? {
                  videoUrl: resolvedVideoUrl,
                  videoProvider: altCatEntry?.videoProvider || cvMatch?.videoProvider || null,
                  youtubeId: altCatEntry?.youtubeId || cvMatch?.youtubeId || null,
                  videoStatus: altCatEntry?.videoStatus || cvMatch?.videoStatus || 'submitted',
                  submittedAt: altCatEntry?.submittedAt || cvMatch?.submittedAt || null,
                }
              : {}),
          };
        });

        const fallbackCatName = normalizedCategories[0]?.name && !isHexId(normalizedCategories[0]?.name)
          ? normalizedCategories[0]?.name
          : ath.belt && ath.belt.trim().toUpperCase() !== 'WHITE'
          ? ath.belt
          : 'General Category';

        return stripPrivateResultFields({
          ...ath,
          categoryName: (catName && !isHexId(catName)) ? catName : fallbackCatName,
          selectedCategories: normalizedCategories,
          categories: normalizedCategories,
        });
      });

      return {
        ...reg,
        athletes: enrichedAthletes,
      };
    });
  } catch (enrichErr) {
    console.error('Error enriching registrations with categories:', enrichErr);
    return registrations.map((reg) => ({
      ...reg,
      athletes: Array.isArray(reg.athletes)
        ? reg.athletes.map((ath) => stripPrivateResultFields({ ...ath }))
        : reg.athletes,
    }));
  }
};

// ==========================================
// 1. GET PORTAL DASHBOARD DATA
// @route GET /api/v1/portal/dashboard
// ==========================================
router.get('/dashboard', protect, async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const userObjId = mongoose.Types.ObjectId.isValid(String(userId)) ? new mongoose.Types.ObjectId(String(userId)) : null;
    const userIdStr = String(userId);
    const userEmail = req.user.email ? String(req.user.email).trim().toLowerCase() : '';

    const events = await Event.find({
      status: { $in: ['live', 'upcoming'] },
    })
      .sort({ eventDate: 1 })
      .lean();

    const myRegistrations = await findRegistrations({
      $or: [
        ...(userObjId ? [{ userId: userObjId }, { user: userObjId }, { 'teamId.userId': userObjId }, { createdBy: userObjId }] : []),
        { userId: userIdStr },
        { user: userIdStr },
        { 'teamId.userId': userIdStr },
        { createdBy: userIdStr },
        ...(userEmail ? [{ coachEmail: userEmail }, { email: userEmail }, { coachEmail: new RegExp(`^${userEmail}$`, 'i') }, { email: new RegExp(`^${userEmail}$`, 'i') }] : []),
      ],
    }, {
      sort: { createdAt: -1 },
      populate: [['eventId', 'title eventDate eventType status standardDeadline coverImageUrl videoSubmissionsOpen isVideoUnlocked']],
    });

    const enrichedMyRegistrations = await enrichRegistrationsWithCategories(myRegistrations);

    const totalRegistrations = enrichedMyRegistrations.length;
    const pendingPayments = enrichedMyRegistrations.filter(
      (r) =>
        r.registrationStatus === 'under_review' ||
        r.registrationStatus === 'pending_payment' ||
        r.paymentOption === 'half'
    ).length;
    const approved = enrichedMyRegistrations.filter(
      (r) => r.registrationStatus === 'approved'
    ).length;
    const upcomingEventsCount = events.length;

    return res.status(200).json({
      success: true,
      data: {
        user: {
          name: req.user.name || req.user.fullName || 'Team Head',
          email: req.user.email,
          role: req.user.role || 'team_head',
        },
        metrics: {
          totalRegistrations,
          pendingPayments,
          approved,
          upcomingEventsCount,
        },
        events,
        myRegistrations: enrichedMyRegistrations,
      },
    });
  } catch (error) {
    console.error('Portal Dashboard Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to load portal dashboard data.',
      error: error.message,
    });
  }
});

// ==========================================
// 2. GET ALL EVENTS WITH CATEGORIES
// @route GET /api/v1/portal/events
// ==========================================
router.get('/events', protect, async (req, res) => {
  try {
    const [events, allCategories] = await Promise.all([
      Event.find({
        status: { $in: ['live', 'upcoming', 'completed'] },
      })
        .sort({ eventDate: 1 })
        .lean(),
      Category.find().lean(),
    ]);

    const populatedEvents = events.map((ev) => {
      const evIdStr = ev._id.toString();

      let matched = allCategories.filter((c) => {
        if (!c.eventId) return false;
        const cEvId = c.eventId._id ? c.eventId._id.toString() : c.eventId.toString();
        return cEvId === evIdStr;
      });

      if (!matched.length && Array.isArray(ev.categories) && ev.categories.length > 0) {
        const idStrings = ev.categories.map((c) => (c && c._id ? c._id.toString() : String(c)));
        matched = allCategories.filter((c) => idStrings.includes(c._id.toString()));
        if (!matched.length) {
          matched = ev.categories.filter((c) => c && typeof c === 'object' && c.name);
        }
      }

      const enrichedCategories = matched.map((c) => {
        const resolvedFee = Number(c.fee ?? c.baseFee ?? c.entryFee ?? c.price ?? 0);
        return {
          ...c,
          fee: resolvedFee,
          price: Number(c.price ?? resolvedFee),
          entryFee: Number(c.entryFee ?? resolvedFee),
          baseFee: Number(c.baseFee ?? resolvedFee),
          subCategories: c.subcategories || c.subCategories || [],
          subcategories: c.subcategories || c.subCategories || [],
        };
      });

      const bName = ev.bankName || ev.bankDetails?.bankName || '';
      const aTitle = ev.accountTitle || ev.bankDetails?.accountTitle || '';
      const aNum = ev.accountNumber || ev.bankDetails?.accountNumber || '';
      const ib = ev.iban || ev.bankDetails?.iban || '';

      return {
        ...ev,
        bankName: bName,
        accountTitle: aTitle,
        accountNumber: aNum,
        iban: ib,
        bankDetails: {
          bankName: bName,
          accountTitle: aTitle,
          accountNumber: aNum,
          iban: ib,
          qrCodeUrl: ev.bankDetails?.qrCodeUrl || '',
        },
        categories: enrichedCategories,
      };
    });

    return res.status(200).json({
      success: true,
      data: populatedEvents,
    });
  } catch (error) {
    console.error('Portal Events Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch tournaments.',
      error: error.message,
    });
  }
});

// ==========================================
// 3. GET TEAM HEAD REGISTRATIONS
// @route GET /api/v1/portal/registrations
// ==========================================
router.get('/registrations', protect, async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const registrations = await Registration.find({
      $or: [
        { userId: userId },
        { user: userId },
        { 'teamId.userId': userId },
        { createdBy: userId },
      ],
    })
      .populate('eventId', 'title eventDate eventType status standardDeadline coverImageUrl bankName accountTitle accountNumber iban bankDetails videoSubmissionsOpen isVideoUnlocked')
      .populate('athletes.selectedCategories', 'name fee')
      .sort({ createdAt: -1 })
      .lean();

    const enrichedRegistrations = await enrichRegistrationsWithCategories(registrations);

    return res.status(200).json({
      success: true,
      count: enrichedRegistrations.length,
      data: enrichedRegistrations,
    });
  } catch (error) {
    console.error('Portal Get Registrations Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch registrations.',
      error: error.message,
    });
  }
});

// ==========================================
// 3B. GET DRAFT REGISTRATIONS
// @route GET /api/v1/portal/registrations/drafts
// ==========================================
router.get('/registrations/drafts', protect, async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const drafts = await Registration.find({
      $or: [
        { userId: userId },
        { user: userId },
        { 'teamId.userId': userId },
        { createdBy: userId },
      ],
      $and: [
        {
          $or: [
            { registrationStatus: 'draft' },
            { status: 'draft' },
            { paymentStatus: 'unpaid' },
            { paymentStatus: 'Unpaid' },
            { isDraft: true },
          ],
        },
      ],
    })
      .populate('eventId', 'title eventDate eventType status standardDeadline lateDeadline baseFee baseFeeUSD lateFeeRate lateFeeRateUSD coverImageUrl bankName accountTitle accountNumber iban bankDetails videoSubmissionsOpen isVideoUnlocked')
      .populate('athletes.selectedCategories', 'name fee')
      .sort({ updatedAt: -1 })
      .lean();

    const enriched = await enrichRegistrationsWithCategories(drafts);
    return res.status(200).json({ success: true, count: enriched.length, data: enriched });
  } catch (error) {
    console.error('Portal Get Drafts Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
});

// ==========================================
// 3C. GET SINGLE REGISTRATION (FOR DRAFT EDITING)
// @route GET /api/v1/portal/registrations/:id
// ==========================================
router.get('/registrations/:id', protect, ownsRegistration('id'), async (req, res) => {
  try {
    const reg = await Registration.findById(req.params.id)
      .populate('eventId', 'title eventDate eventType status standardDeadline lateDeadline baseFee baseFeeUSD lateFeeRate lateFeeRateUSD coverImageUrl bankName accountTitle accountNumber iban bankDetails categoryFees categoryFeesUSD videoSubmissionsOpen isVideoUnlocked')
      .populate('athletes.selectedCategories', 'name fee')
      .lean();

    if (!reg) {
      return res.status(404).json({ success: false, message: 'Registration not found.' });
    }

    const enriched = await enrichRegistrationsWithCategories([reg]);
    return res.status(200).json({ success: true, data: enriched[0] });
  } catch (error) {
    console.error('Portal Get Single Registration Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
});

// ==========================================
// 3D. UPDATE EXISTING DRAFT REGISTRATION
// @route PUT /api/v1/portal/registrations/:id
// ==========================================
router.put('/registrations/:id', protect, ownsRegistration('id'), async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const { id } = req.params;
    const {
      athletes,
      paymentOption,
      paymentMethod,
      transactionId,
      paymentDate,
      paymentSlipUrl,
      slipUrl,
      baseAmount,
      lateFee,
      isLateRegistration,
      totalAmountDue,
      currency,
      isDraft,
    } = req.body;

    const existingReg = await Registration.findById(id);
    if (!existingReg) {
      return res.status(404).json({ success: false, message: 'Registration record not found.' });
    }

    let parsedAthletes = athletes;
    if (typeof athletes === 'string') {
      try {
        parsedAthletes = JSON.parse(athletes);
      } catch (e) {
        parsedAthletes = [];
      }
    }

    const allCategories = await Category.find().select('_id name title').lean();
    const catMap = {};
    allCategories.forEach((c) => {
      const idStr = c._id ? c._id.toString() : '';
      if (idStr) {
        catMap[idStr] = c.name || c.title || '';
      }
    });

    const isInt = currency === 'USD' || existingReg.currency === 'USD';

    let sanitizedAthletes = existingReg.athletes;
    if (Array.isArray(parsedAthletes) && parsedAthletes.length > 0) {
      sanitizedAthletes = parsedAthletes.map((ath, idx) => {
        const rawCategories = ath.selectedCategories || ath.categories || [];
        const formattedCats = rawCategories.map((c) => {
          let cId = typeof c === 'object' && c !== null ? (c.categoryId || c._id || c.id) : c;
          let cName = typeof c === 'object' && c !== null ? (c.categoryName || c.name) : '';
          let subCat = typeof c === 'object' && c !== null ? (c.subCategory || c.division || 'Standard Open') : 'Standard Open';
          if (!cName && cId && catMap[String(cId)]) cName = catMap[String(cId)];
          return {
            categoryId: cId,
            categoryName: cName || 'General',
            name: cName || 'General',
            subCategory: subCat,
            selectedSubcategory: subCat,
            division: subCat,
            fee: Number(c?.fee) || 0,
            lateFee: Number(c?.lateFee) || 0,
            currency: isInt ? 'USD' : 'PKR',
            ...(typeof c === 'object' && c !== null && c.videoUrl
              ? {
                  videoUrl: c.videoUrl,
                  videoProvider: c.videoProvider || null,
                  youtubeId: c.youtubeId || null,
                  videoStatus: c.videoStatus || 'submitted',
                  submittedAt: c.submittedAt || null,
                }
              : {}),
          };
        });

        // Keep admin-owned result data (score, medal, pool, notes) on entries the team head did not change.
        const prevAth = (existingReg.athletes || []).find(
          (a) => ath._id && a._id && String(a._id) === String(ath._id)
        );
        const prevCats = prevAth
          ? (Array.isArray(prevAth.selectedCategories) && prevAth.selectedCategories.length > 0
              ? prevAth.selectedCategories
              : prevAth.categories || [])
          : [];
        formattedCats.forEach((fc) => {
          const prev = prevCats.find(
            (pc) =>
              pc && typeof pc === 'object' &&
              String(pc.categoryId || pc._id || '') === String(fc.categoryId || '') &&
              cleanStr(pc.subCategory || pc.division) === cleanStr(fc.subCategory)
          );
          if (prev) {
            RESULT_SLOT_FIELDS.forEach((key) => {
              if (prev[key] !== undefined) fc[key] = prev[key];
            });
          }
        });

        const primaryCat = formattedCats[0] || {
          categoryName: ath.categoryName || 'General',
          subCategory: ath.subCategory || 'Standard Open',
        };

        const resolvedCatName = primaryCat.categoryName || 'General';
        const resolvedSubCat = primaryCat.subCategory || 'Standard Open';

        return {
          _id: ath._id || new mongoose.Types.ObjectId(),
          name: ath.name ? ath.name.trim() : `Athlete #${idx + 1}`,
          age: Number(ath.age) || 0,
          gender: ath.gender || 'Male',
          cnic: (ath.cnic || ath.cnicOrBForm || '').trim(),
          cnicOrBForm: (ath.cnic || ath.cnicOrBForm || '').trim(),
          categoryName: resolvedCatName,
          subCategory: resolvedSubCat,
          selectedSubcategory: resolvedSubCat,
          subDivision: resolvedSubCat,
          division: resolvedSubCat,
          belt: resolvedSubCat,
          currency: isInt ? 'USD' : 'PKR',
          paymentCurrency: isInt ? 'USD' : 'PKR',
          isInternational: isInt,
          categories: formattedCats,
          selectedCategories: formattedCats,
          videoUrl: ath.videoUrl || null,
          videoProvider: ath.videoProvider || null,
          youtubeId: ath.youtubeId || null,
          submissionVideoUrl: ath.submissionVideoUrl || '',
          youtubeUrl: ath.youtubeUrl || '',
          videoStatus: ath.videoStatus || 'pending',
        };
      });
    }

    const draftMode = isDraft !== undefined ? Boolean(isDraft) : (existingReg.registrationStatus === 'draft');
    const finalSlip = paymentSlipUrl || slipUrl || existingReg.paymentSlipUrl || '';

    existingReg.athletes = sanitizedAthletes;
    existingReg.totalAthletes = sanitizedAthletes.length;
    existingReg.athletesCount = sanitizedAthletes.length;
    if (paymentOption) existingReg.paymentOption = paymentOption;
    if (paymentMethod) existingReg.paymentMethod = paymentMethod;
    {
      const serverBase = await computeServerBaseFee(sanitizedAthletes, (currency || existingReg.currency) === 'USD');
      const clientBase = Math.max(0, Number(baseAmount) || 0);
      const clientLate = Math.max(0, Number(lateFee) || 0);
      const newBase = Math.max(clientBase, serverBase);
      existingReg.baseAmount = newBase;
      existingReg.lateFee = clientLate;
      existingReg.totalAmountDue = Math.max(Number(totalAmountDue) || 0, newBase + clientLate);
    }
    if (isLateRegistration !== undefined) existingReg.isLateRegistration = Boolean(isLateRegistration);
    if (currency) existingReg.currency = currency;

    if (!draftMode && (finalSlip || (transactionId && transactionId !== 'DRAFT'))) {
      existingReg.registrationStatus = 'under_review';
      existingReg.status = 'under_review';
      existingReg.paymentStatus = 'Pending';
      existingReg.paymentSlipUrl = finalSlip;
      existingReg.slipUrl = finalSlip;
      existingReg.receiptUrl = finalSlip;
      existingReg.paymentProof = finalSlip;
      existingReg.transactionId = transactionId || existingReg.transactionId;
      existingReg.paymentDate = paymentDate ? new Date(paymentDate) : new Date();
      existingReg.totalAmountPaid = existingReg.totalAmountDue;
      existingReg.remainingBalance = 0;
    } else {
      existingReg.registrationStatus = 'draft';
      existingReg.status = 'draft';
      existingReg.paymentStatus = 'unpaid';
      existingReg.remainingBalance = existingReg.totalAmountDue;
    }

    existingReg.markModified('athletes');
    await existingReg.save();

    return res.status(200).json({
      success: true,
      message: draftMode ? 'Draft updated successfully.' : 'Registration submitted for verification.',
      data: existingReg,
    });
  } catch (error) {
    console.error('Portal Update Draft Registration Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
});

// ==========================================
// 3E. DELETE / DISCARD DRAFT REGISTRATION
// @route DELETE /api/v1/portal/registrations/:id
// ==========================================
router.delete('/registrations/:id', protect, ownsRegistration('id'), async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const { id } = req.params;
    const reg = await Registration.findById(id);
    if (!reg) {
      return res.status(404).json({ success: false, message: 'Registration not found.' });
    }

    const ownerId = reg.userId ? (reg.userId._id || reg.userId).toString() : '';
    if (ownerId && ownerId !== userId.toString() && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Not authorized to delete this registration.' });
    }

    await Registration.findByIdAndDelete(id);
    return res.status(200).json({ success: true, message: 'Draft registration discarded successfully.' });
  } catch (error) {
    console.error('Portal Delete Draft Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
});

// Athlete Update & Remove Aliases
router.put('/registrations/:id/athletes/:athleteId', protect, ownsRegistration('id'), adminController.updateRegistrationAthlete);
router.delete('/registrations/:id/athletes/:athleteId', protect, ownsRegistration('id'), adminController.deleteRegistrationAthlete);

// ==========================================
// 4. SUBMIT REGISTRATION
// @route POST /api/v1/portal/registrations
// ==========================================
router.post('/registrations', protect, async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const {
      eventId,
      athletes,
      paymentOption,
      transactionId,
      paymentDate,
      paymentSlipUrl,
      slipUrl,
      baseAmount,
      lateFee,
      isLateRegistration,
      totalAmountDue: clientTotalDue,
    } = req.body || {};

    if (!eventId || !OBJECT_ID_RE.test(String(eventId))) {
      return res.status(400).json({ success: false, message: 'A valid event ID is required.' });
    }
    const targetEvent = await Event.findById(eventId).select('status categories').lean();
    if (!targetEvent) {
      return res.status(404).json({ success: false, message: 'Event not found.' });
    }
    const isDraftRequest = req.body?.isDraft === true || req.body?.isDraft === 'true';
    if (!isDraftRequest && targetEvent.status !== 'live') {
      return res.status(400).json({ success: false, message: 'Registration for this event is closed.' });
    }

    let parsedAthletes = athletes;
    if (typeof athletes === 'string') {
      try {
        parsedAthletes = JSON.parse(athletes);
      } catch (e) {
        parsedAthletes = [];
      }
    }

    if (!eventId || !parsedAthletes || parsedAthletes.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Event ID and at least one athlete are required.',
      });
    }

    const allCategories = await Category.find().select('_id name title').lean();
    const catMap = {};
    allCategories.forEach((c) => {
      const idStr = c._id ? c._id.toString() : '';
      if (idStr) {
        catMap[idStr] = c.name || c.title || '';
      }
    });

    const isHexId = (str) => typeof str === 'string' && /^[0-9a-fA-F]{24}$/.test(str.trim());

    const sanitizedAthletes = parsedAthletes.map((ath, idx) => {
      const rawCategories = ath.selectedCategories || ath.categories || [];

      const categoryObjectIds = rawCategories
        .map((c) => {
          if (typeof c === 'object' && c !== null) {
            return c.categoryId || c._id || c.id;
          }
          return c;
        })
        .filter((id) => id && mongoose.Types.ObjectId.isValid(String(id)))
        .map((id) => new mongoose.Types.ObjectId(String(id)));

      let catName = ath.categoryName || '';
      if (!catName || isHexId(catName)) {
        if (catName && isHexId(catName) && catMap[catName.trim()]) {
          catName = catMap[catName.trim()];
        } else if (rawCategories[0]) {
          const firstRaw = rawCategories[0];
          if (typeof firstRaw === 'object' && firstRaw !== null) {
            catName = firstRaw.categoryName || firstRaw.name || '';
          }
          if ((!catName || isHexId(catName)) && categoryObjectIds[0]) {
            catName = catMap[categoryObjectIds[0].toString()] || '';
          }
        }
      }

      const subDivisionName =
        rawCategories[0]?.subCategory || rawCategories[0]?.division || ath.belt || 'Standard Open';

      const detailedCategories = rawCategories.map((c) => {
        if (typeof c === 'object' && c !== null) {
          const cIdStr = (c.categoryId || c._id || c.id || '').toString();
          const cName = (c.categoryName && !isHexId(c.categoryName))
            ? c.categoryName
            : (c.name && !isHexId(c.name))
            ? c.name
            : (catMap[cIdStr] || 'Category');
          const cSub = c.subCategory || c.selectedSubcategory || c.division || ath.subCategory || ath.belt || 'Standard Open';
          return {
            categoryId: cIdStr,
            _id: cIdStr,
            id: cIdStr,
            categoryName: cName,
            name: cName,
            subCategory: cSub,
            selectedSubcategory: cSub,
            division: cSub,
            fee: Number(c.fee) || 0,
            lateFee: Number(c.lateFee) || 0,
          };
        }
        const cIdStr = String(c || '').trim();
        const cName = catMap[cIdStr] || 'Category';
        return {
          categoryId: cIdStr,
          _id: cIdStr,
          id: cIdStr,
          categoryName: cName,
          name: cName,
          subCategory: ath.subCategory || ath.belt || 'Standard Open',
          selectedSubcategory: ath.subCategory || ath.belt || 'Standard Open',
          division: ath.subCategory || ath.belt || 'Standard Open',
          fee: 0,
          lateFee: 0,
        };
      });

      return {
        name: String(ath.name || `Athlete ${idx + 1}`).trim(),
        age: Number(ath.age) || 18,
        gender: ath.gender || 'Male',
        cnic: String(ath.cnic || 'N/A').trim(),
        categoryName: catName || (detailedCategories[0]?.categoryName || 'General Category'),
        selectedCategories: detailedCategories.length > 0 ? detailedCategories : categoryObjectIds,
        categories: detailedCategories.length > 0 ? detailedCategories : categoryObjectIds,
        subCategory: subDivisionName,
        division: subDivisionName,
        belt: ath.belt || 'white',
        videoUrl: null,
        videoProvider: null,
        youtubeId: null,
        submissionVideoUrl: '',
        videoStatus: 'pending',
      };
    });

    const serverBase = await computeServerBaseFee(sanitizedAthletes, String(req.body.currency || '').toUpperCase() === 'USD', targetEvent);
    const safeBase = Math.max(Math.max(0, Number(baseAmount) || 0), serverBase);
    const safeLate = Math.max(0, Number(lateFee) || 0);
    const finalTotalDue = Math.max(Number(clientTotalDue) || Number(req.body.totalAmount) || 0, safeBase + safeLate);
    const isFullPayment = paymentOption !== 'half';
    // Amounts "paid" are only claims until an admin verifies the slip; never trust client values.
    const finalAmountPaid = isFullPayment ? finalTotalDue : finalTotalDue / 2;
    const finalRemaining = finalTotalDue - finalAmountPaid;

    const isDraft =
      req.body.isDraft === true ||
      req.body.isDraft === 'true' ||
      paymentOption === 'pay_later' ||
      paymentOption === 'draft' ||
      req.body.registrationStatus === 'draft' ||
      req.body.status === 'draft';

    const finalSlip = paymentSlipUrl || slipUrl || req.body.paymentSlip || '';

    const newRegistration = await Registration.create({
      eventId,
      userId,
      teamName: req.user.teamName || req.user.name || `${req.user.name}'s Team`,
      coachName: req.user.name || 'Head Coach',
      coachPhone: req.user.phone || req.user.phoneNumber || '',
      coachEmail: req.user.email || '',
      phone: req.user.phone || req.user.phoneNumber || '',
      email: req.user.email || '',
      totalAthletes: sanitizedAthletes.length,
      athletesCount: sanitizedAthletes.length,
      athletes: sanitizedAthletes,
      paymentOption: isDraft ? 'full' : (paymentOption || 'full'),
      paymentMethod: req.body.paymentMethod || 'Bank Transfer',
      isLateRegistration: Boolean(isLateRegistration),
      baseAmount: safeBase,
      lateFee: safeLate,
      totalAmountDue: finalTotalDue,
      totalAmountPaid: isDraft ? 0 : finalAmountPaid,
      remainingBalance: isDraft ? finalTotalDue : finalRemaining,
      transactionId: transactionId || (isDraft ? 'DRAFT' : 'N/A'),
      paymentDate: paymentDate ? new Date(paymentDate) : new Date(),
      paymentSlipUrl: finalSlip,
      slipUrl: finalSlip,
      receiptUrl: finalSlip,
      proofUrl: finalSlip,
      paymentProof: finalSlip,
      paymentSlip: finalSlip,
      registrationStatus: isDraft ? 'draft' : 'under_review',
      status: isDraft ? 'draft' : 'under_review',
      paymentStatus: isDraft ? 'unpaid' : 'Pending',
    });

    try {
      if (!isDraft) await Notification.create({
        title: 'New Team Registration',
        message: `${req.user.name || 'A team'} has registered ${sanitizedAthletes.length} athletes.`,
        type: 'registration',
        eventId: eventId,
        registrationId: newRegistration._id,
        isRead: false,
        read: false,
      });
    } catch (notifErr) {
      console.warn('Notification log skipped:', notifErr.message);
    }

    return res.status(201).json({
      success: true,
      message: isDraft ? 'Registration draft saved successfully! You can pay later.' : 'Registration submitted successfully!',
      data: newRegistration,
    });
  } catch (error) {
    console.error('Portal Registration Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to submit registration.',
      error: error.message,
    });
  }
});

// ==========================================
// 5. UPDATE ATHLETE VIDEO (SAVES PERMANENTLY TO DB)
// Supports both direct PUT & /portal/ alias paths
// ==========================================
const saveAthleteVideoHandler = async (req, res) => {
  try {
    const {
      videoUrl,
      athleteId,
      athleteIndex,
      athleteName,
      categoryId,
      categoryIndex,
      categoryName,
      subCategory,
      division,
    } = req.body;
    const regId = req.params.regId || req.body.regId || req.body.registrationId;

    if (!videoUrl) {
      return res.status(400).json({ success: false, message: 'A video link is required.' });
    }

    const reg = await Registration.findById(regId);
    if (!reg) {
      return res.status(404).json({ success: false, message: 'Registration not found.' });
    }

    // Video Submission Lock Enforcement:
    const event = reg.eventId ? await Event.findById(reg.eventId._id || reg.eventId).lean() : null;
    const isEventUnlocked = Boolean(event && (event.videoSubmissionsOpen || event.isVideoUnlocked));
    const isRegUnlocked = Boolean(reg.isVideoUnlocked);

    if (!isEventUnlocked && !isRegUnlocked) {
      return res.status(403).json({
        success: false,
        message: 'Online video submissions are currently locked by administration for this tournament.',
        isLocked: true,
      });
    }

    const { athlete: targetAth, athleteIndex: matchedAthIndex } = findTargetAthlete(reg.athletes, {
      athleteId,
      athleteIndex,
      athleteName,
    });

    if (!targetAth) {
      return res.status(404).json({
        success: false,
        message: 'Could not find the specified athlete inside this registration batch.',
      });
    }

    const categoryNameMap = {};
    const rawCatList = Array.isArray(targetAth.selectedCategories) && targetAth.selectedCategories.length > 0
      ? targetAth.selectedCategories
      : Array.isArray(targetAth.categories)
      ? targetAth.categories
      : [];
    const needsCatLookup = rawCatList.some(
      (c) => typeof c === 'string' || (typeof c === 'object' && c !== null && !c.categoryName && !c.name)
    );
    if (needsCatLookup) {
      const catDocs = await Category.find().select('_id name title').lean();
      catDocs.forEach((c) => {
        if (c._id) categoryNameMap[String(c._id)] = c.name || c.title || '';
      });
    }

    const catTarget = findTargetAthleteCategory(targetAth, {
      categoryId,
      categoryIndex,
      categoryName,
      subCategory,
      division,
      categoryNameMap,
    });

    if (!catTarget) {
      return res.status(404).json({
        success: false,
        message: 'Could not find the specified category for this athlete.',
      });
    }

    const extractedYtId = extractYouTubeId(videoUrl);
    const finalVideoUrl = extractedYtId ? `https://www.youtube.com/watch?v=${extractedYtId}` : normalizeVideoUrl(videoUrl);
    const finalYoutubeId = extractedYtId || null;
    const finalVideoProvider = detectVideoProvider(finalVideoUrl, finalYoutubeId);
    const submittedAt = new Date();

    applyVideoToAthleteCategory(targetAth, catTarget, {
      videoUrl: finalVideoUrl,
      videoProvider: finalVideoProvider,
      youtubeId: finalYoutubeId,
      submittedAt,
    });

    // Yahan se reg.videoSubmissionUrl = videoUrl HATA DI HAI taake cross-attach na ho

    reg.markModified('athletes');
    await reg.save();

    return res.status(200).json({
      success: true,
      message: 'Video saved for this athlete category.',
      registrationId: reg._id,
      athleteId: targetAth._id,
      athleteIndex: matchedAthIndex,
      categoryId: catTarget.categoryId || null,
      categoryIndex: catTarget.catIndex,
      categoryName: catTarget.categoryName || '',
      subCategory: catTarget.subCategory || '',
      videoUrl: finalVideoUrl,
      videoProvider: finalVideoProvider,
      youtubeId: finalYoutubeId,
      videoStatus: 'submitted',
      submittedAt,
      data: reg,
    });
  } catch (err) {
    console.error('Video update error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};
// PUT /api/v1/portal/registrations/:regId/payment-status
router.put('/registrations/:regId/payment-status', protect, adminOnly, async (req, res) => {
  try {
    const { regId } = req.params;
    const { status, customAmount } = req.body;

    const reg = await Registration.findById(regId);
    if (!reg) {
      return res.status(404).json({ success: false, message: 'Registration not found.' });
    }

    // 1. Status update karein
    if (status) {
      reg.registrationStatus = status;
      reg.status = status;
      reg.paymentStatus = status === 'approved' ? 'Paid' : status === 'rejected' ? 'Rejected' : 'Pending';
    }

    // 2. Manual Custom Amount update karein (Agar admin ne amount change ki ho)
    if (customAmount !== undefined && customAmount !== null && !isNaN(customAmount)) {
      const newAmt = Number(customAmount);
      reg.totalAmountPaid = newAmt;
      reg.totalAmountDue = newAmt;
      reg.remainingBalance = 0; // Agar full approve kar rahe hain toh remaining 0
    }

    await reg.save();

    return res.status(200).json({
      success: true,
      message: 'Payment details updated.',
      data: reg,
    });
  } catch (error) {
    console.error('Payment update error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
});

// ==========================================
// ATTACH PAYMENT TO DRAFT (DYNAMIC LATE FEE RECALCULATION)
// @route POST /api/v1/portal/registrations/:id/pay
// ==========================================
router.post('/registrations/:id/pay', protect, async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const { id } = req.params;
    const {
      transactionId,
      paymentDate,
      paymentMethod,
      paymentSlipUrl,
      slipUrl,
      paymentOption,
    } = req.body;

    const reg = await Registration.findOne({
      _id: id,
      $or: [
        { userId: userId },
        { user: userId },
        { 'teamId.userId': userId },
        { createdBy: userId },
      ],
    });

    if (!reg) {
      return res.status(404).json({ success: false, message: 'Registration not found.' });
    }

    const event = await Event.findById(reg.eventId);

    // Dynamic Late Fee Calculation Rule:
    // Even if registration was drafted during the standard deadline window,
    // if today (payment time) >= lateFeeStartDate or > standardDeadline,
    // late fee MUST apply!
    let isLateNow = false;
    if (event) {
      if (event.isLateRegistration === true || event.isLateFeeActive === true || event.isLate === true) {
        isLateNow = true;
      }
      const lateStartDateStr = event.lateRegistrationStartDate || event.lateFeeStartDate || event.lateStartDate;
      if (lateStartDateStr) {
        const lateStart = new Date(lateStartDateStr);
        if (!isNaN(lateStart.getTime()) && new Date() >= lateStart) {
          isLateNow = true;
        }
      }
      const standardDeadlineStr = event.standardDeadline || event.regularDeadline || event.registrationDeadline;
      if (standardDeadlineStr) {
        const standardDeadline = new Date(standardDeadlineStr);
        if (!isNaN(standardDeadline.getTime()) && new Date() > standardDeadline) {
          isLateNow = true;
        }
      }
    }

    const isUSD = (reg.currency || reg.paymentCurrency || '').toUpperCase() === 'USD';
    const perCategoryLateRate = isUSD
      ? Number(event?.lateFeeUSD || 5)
      : Number(event?.lateFee || event?.lateRegistrationFee || 500);

    let recalculatedLateFee = 0;
    if (isLateNow) {
      const totalAthletes = Array.isArray(reg.athletes) ? reg.athletes.length : 1;
      let totalCatsCount = 0;
      (reg.athletes || []).forEach((ath) => {
        const cLen = (ath.selectedCategories || ath.categories || []).length;
        totalCatsCount += cLen > 0 ? cLen : 1;
      });
      recalculatedLateFee = (totalCatsCount || totalAthletes) * perCategoryLateRate;
    }

    const baseAmount = Number(reg.baseAmount) || Number(reg.totalAmountDue) || 0;
    const recalculatedTotalDue = baseAmount + recalculatedLateFee;

    const finalSlip = paymentSlipUrl || slipUrl || req.body.paymentSlip || '';
    const finalAmountPaid = recalculatedTotalDue;

    reg.registrationStatus = 'under_review';
    reg.status = 'under_review';
    reg.paymentStatus = 'Pending';
    reg.isLateRegistration = isLateNow;
    reg.lateFee = recalculatedLateFee;
    reg.totalAmountDue = recalculatedTotalDue;
    reg.totalAmountPaid = finalAmountPaid;
    reg.remainingBalance = 0;
    reg.transactionId = transactionId || 'N/A';
    reg.paymentDate = paymentDate ? new Date(paymentDate) : new Date();
    reg.paymentSlipUrl = finalSlip;
    reg.slipUrl = finalSlip;
    reg.receiptUrl = finalSlip;
    reg.proofUrl = finalSlip;
    reg.paymentProof = finalSlip;
    reg.paymentSlip = finalSlip;
    if (paymentOption) reg.paymentOption = paymentOption;
    if (paymentMethod) reg.paymentMethod = paymentMethod;

    await reg.save();

    // Now send notification to Admin!
    try {
      await Notification.create({
        title: 'New Team Registration',
        message: `${req.user.name || 'A team'} has attached payment for tournament registration (${(reg.athletes || []).length} athletes).`,
        type: 'registration',
        eventId: reg.eventId,
        registrationId: reg._id,
        isRead: false,
        read: false,
      });
    } catch (notifErr) {
      console.warn('Admin notification skipped:', notifErr.message);
    }

    return res.status(200).json({
      success: true,
      message: 'Payment attached successfully! Sent to admin for verification.',
      data: reg,
    });
  } catch (err) {
    console.error('Attach payment error:', err);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
});

// GET /api/v1/portal/profile
router.get('/profile', protect, async (req, res) => {
  try {
    return res.status(200).json({
      success: true,
      data: {
        name: req.user.name || req.user.fullName || 'Team Head',
        email: req.user.email,
        role: req.user.role || 'team_head',
        phone: req.user.phone || req.user.phoneNumber || '',
        teamName: req.user.teamName || '',
        cnic: req.user.cnic || '',
        address: req.user.address || '',
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
});
// Update own profile (team head)
router.put('/profile', protect, async (req, res) => {
  try {
    if (req.user._id === 'admin-master') {
      return res.status(400).json({ success: false, message: 'The master admin profile cannot be edited.' });
    }
    const limits = { name: 100, phone: 30, teamName: 120, cnic: 20, address: 300 };
    const updates = {};
    for (const [field, max] of Object.entries(limits)) {
      const v = req.body?.[field];
      if (v === undefined) continue;
      if (typeof v !== 'string' || v.length > max) {
        return res.status(400).json({ success: false, message: `Invalid value for ${field}.` });
      }
      updates[field] = v.trim();
    }
    if (updates.name !== undefined && !updates.name) {
      return res.status(400).json({ success: false, message: 'Name cannot be empty.' });
    }
    if (updates.name) updates.fullName = updates.name;
    const user = await User.findByIdAndUpdate(req.user._id, { $set: updates }, { new: true, runValidators: true }).select('-password');
    return res.status(200).json({ success: true, message: 'Profile updated.', data: user });
  } catch (error) {
    console.error('Portal Update Profile Error:', error);
    return res.status(500).json({ success: false, message: 'Server error.' });
  }
});

// Change own password (team head)
router.put('/change-password', protect, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || !currentPassword) {
      return res.status(400).json({ success: false, message: 'Current and new password are required.' });
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
      return res.status(400).json({ success: false, message: 'New password must be between 8 and 128 characters.' });
    }
    if (req.user._id === 'admin-master') {
      return res.status(400).json({ success: false, message: 'The master admin uses the admin secret key.' });
    }
    const user = await User.findById(req.user._id).select('+password');
    if (!user || !(await user.matchPassword(currentPassword))) {
      return res.status(400).json({ success: false, message: 'Current password is incorrect.' });
    }
    user.password = newPassword; // hashed by the pre-save hook
    await user.save();
    return res.status(200).json({ success: true, message: 'Password changed successfully.' });
  } catch (error) {
    console.error('Portal Change Password Error:', error);
    return res.status(500).json({ success: false, message: 'Server error.' });
  }
});

// Aliased route handlers
router.put('/registrations/:regId/video', protect, ownsRegistration('regId'), saveAthleteVideoHandler);
router.put('/portal/registrations/:regId/video', protect, ownsRegistration('regId'), saveAthleteVideoHandler);

// 3-Tier Resilient Video Upload (Cloudflare R2 -> YouTube Unlisted -> Cloudinary)
router.post('/registrations/:regId/video-upload', protect, ownsRegistration('regId'), videoController.setVideoUploadTimeout, videoUpload.single('video'), videoController.uploadAthleteVideo);
router.post('/registrations/:regId/athlete-video', protect, ownsRegistration('regId'), videoController.setVideoUploadTimeout, videoUpload.single('video'), videoController.uploadAthleteVideo);
router.post('/portal/registrations/:regId/video-upload', protect, ownsRegistration('regId'), videoController.setVideoUploadTimeout, videoUpload.single('video'), videoController.uploadAthleteVideo);
router.post('/portal/registrations/:regId/athlete-video', protect, ownsRegistration('regId'), videoController.setVideoUploadTimeout, videoUpload.single('video'), videoController.uploadAthleteVideo);

// Direct-to-Cloudflare R2 upload (fast path): presign -> browser PUT -> confirm.
// The multipart routes above remain the automatic fallback.
const ownsBodyRegistration = ownsRegistration('registrationId', { from: 'body' });
router.post('/videos/presign', protect, ownsBodyRegistration, videoController.presignVideoUpload);
router.post('/videos/confirm-upload', protect, ownsBodyRegistration, videoController.confirmVideoUpload);
router.post('/portal/videos/presign', protect, ownsBodyRegistration, videoController.presignVideoUpload);
router.post('/portal/videos/confirm-upload', protect, ownsBodyRegistration, videoController.confirmVideoUpload);

router.get('/notifications', protect, portalController.getPortalNotifications);

// Published results (score, medal, pool) of the signed-in team head's athletes
router.get('/results', protect, resultController.getMyPublishedResults);
router.patch('/notifications/read-all', protect, portalController.markPortalNotificationsRead);

module.exports = router;