const mongoose = require('mongoose');
const Event = require('../models/Event');
const Category = require('../models/Category');
const Registration = require('../models/Registration');
const { findRegistrations } = require('../utils/registrationCache');
const Result = require('../models/Result');
const ResultCard = require('../models/ResultCard');
const OverallPodium = require('../models/OverallPodium');
const {
  cleanStr,
  findMatchedAthleteCategory,
  getMatchedSubcategoryKey,
} = require('../utils/categoryMatcher');

// Public listing deliberately exposes only editorial event fields. The regular
// event feed remains unchanged for the existing portals.
exports.getPublicEvents = async (_req, res) => {
  try {
    const events = await Event.find({ status: { $in: ['upcoming', 'live', 'closed', 'ended'] } })
      .select('title slug description coverImageUrl ruleBookPdfUrl ruleBookText eventType eventDate standardDeadline lateFeeStartDate registrationDeadline status categories videoSubmissionsOpen isVideoUnlocked createdAt')
      .sort({ eventDate: 1 })
      .lean();

    const ids = events.map((event) => event._id);
    const embeddedCatIds = [];
    for (const ev of events) {
      for (const c of ev.categories || []) {
        const cid = c && typeof c === 'object' ? c._id : c;
        if (cid && mongoose.Types.ObjectId.isValid(String(cid))) {
          embeddedCatIds.push(new mongoose.Types.ObjectId(String(cid)));
        }
      }
    }

    const categoryRows = (ids.length || embeddedCatIds.length)
      ? await Category.find({
          $or: [
            ...(ids.length ? [{ eventId: { $in: ids } }, { event: { $in: ids } }] : []),
            ...(embeddedCatIds.length ? [{ _id: { $in: embeddedCatIds } }] : []),
          ],
        })
          .select('_id eventId event name')
          .lean()
      : [];
    const categoriesByEvent = new Map();
    const categoryNameById = new Map(categoryRows.map((c) => [String(c._id), c.name]));
    const addCategory = (eventId, cat) => {
      if (!eventId || !cat) return;
      const key = String(eventId);
      if (!categoriesByEvent.has(key)) categoriesByEvent.set(key, []);
      const list = categoriesByEvent.get(key);
      const catId = String(cat._id || cat);
      const resolvedName =
        (typeof cat === 'object' ? cat.name : null) || categoryNameById.get(catId) || '';
      if (!resolvedName) return;
      if (!list.some((c) => String(c._id || c) === catId)) {
        list.push({
          _id: (typeof cat === 'object' && cat._id) ? cat._id : catId,
          name: resolvedName,
        });
      }
    };

    for (const category of categoryRows) {
      addCategory(category.eventId, category);
      addCategory(category.event, category);
    }
    for (const event of events) {
      for (const category of event.categories || []) {
        addCategory(event._id, category);
      }
    }

    const data = events.map((event) => {
      // The Admin Portal's explicit status is authoritative. A past event date
      // must not silently turn an administrator's live/open event into closed.
      const eventEnded = event.status === 'ended';
      const eventCats = categoriesByEvent.get(String(event._id)) || [];

      return {
        _id: event._id,
        title: event.title,
        slug: event.slug,
        description: event.description,
        coverImageUrl: event.coverImageUrl,
        ruleBookPdfUrl: event.ruleBookPdfUrl,
        ruleBookText: event.ruleBookText,
        eventType: event.eventType,
        eventDate: event.eventDate,
        standardDeadline: event.standardDeadline,
        lateFeeStartDate: event.lateFeeStartDate,
        registrationDeadline: event.registrationDeadline,
        status: event.status,
        categoriesCount: eventCats.length,
        categories: eventCats,
        eventEnded,
        registrationOpen: event.status === 'live' && !eventEnded,
        videoSubmissionsOpen: Boolean(event.videoSubmissionsOpen || event.isVideoUnlocked),
        isVideoUnlocked: Boolean(event.videoSubmissionsOpen || event.isVideoUnlocked),
      };
    });

    return res.status(200).json({ success: true, count: data.length, data });
  } catch (error) {
    console.error('getPublicEvents Error:', error);
    return res.status(500).json({ success: false, message: 'Unable to load events.' });
  }
};

// Helper: Safely extract 24-character hex ID string
const extractIdStr = (val) => {
  if (!val) return '';
  if (typeof val === 'string') return val.trim();
  if (val instanceof mongoose.Types.ObjectId) return val.toString();
  if (typeof val === 'object') {
    if (val._id) return extractIdStr(val._id);
    if (val.categoryId) return extractIdStr(val.categoryId);
    if (val.id && typeof val.id === 'string') return val.id.trim();
    if (typeof val.toString === 'function') {
      const s = val.toString();
      if (s !== '[object Object]') return s;
    }
  }
  return String(val);
};

// Helper: Dynamically enrich categories with live athlete & belt counts
const enrichEventCategories = (categories, registrations) => {
  if (!categories || categories.length === 0) return [];

  return categories.map((cat) => {
    const catIdStr = extractIdStr(cat._id);

    let totalEnrolled = 0;
    const subCounts = {};

    registrations.forEach((reg) => {
      const rawAthletes = Array.isArray(reg.athletes) ? reg.athletes : [];

      rawAthletes.forEach((ath) => {
        const matchedCatItem = findMatchedAthleteCategory(ath, catIdStr, cat.name, categories.length);
        if (matchedCatItem) {
          totalEnrolled++;
          const subKey = getMatchedSubcategoryKey(ath, matchedCatItem);
          if (subKey) {
            subCounts[subKey] = (subCounts[subKey] || 0) + 1;
          }
        }
      });
    });

    const rawSubs =
      cat.subcategories ||
      cat.subDivisions ||
      cat.subCategories ||
      cat.divisions ||
      ['white', 'blue', 'green'];

    const formattedSubDivisions = rawSubs.map((sub, sIdx) => {
      const sName = typeof sub === 'string' ? sub.trim() : (sub.name || sub.title || '').trim();
      const sKey = cleanStr(sName);
      let count = subCounts[sKey] || 0;

      // Agar sub-division match na mila ho lekin category mein enrolled hon, pehli belt ko assign karein
      if (count === 0 && totalEnrolled > 0 && sIdx === 0 && Object.keys(subCounts).length === 0) {
        count = totalEnrolled;
      }

      return {
        name: sName,
        title: sName,
        subCategory: sName,
        division: sName,
        count: count,
        registeredCount: count,
        enrolledCount: count,
        registered: count,
        enrolledAthletes: count,
      };
    });

    const resolvedFee = Number(cat.baseFee ?? cat.fee ?? cat.entryFee ?? cat.price ?? 0);

    return {
      ...cat,
      _id: cat._id,
      id: cat._id,
      name: cat.name,
      baseFee: resolvedFee,
      fee: Number(cat.fee ?? resolvedFee),
      price: Number(cat.price ?? resolvedFee),
      entryFee: Number(cat.entryFee ?? resolvedFee),
      enrolledAthletes: totalEnrolled,
      registeredAthletes: totalEnrolled,
      totalRegistered: totalEnrolled,
      enrolledCount: totalEnrolled,
      registeredCount: totalEnrolled,
      athletesCount: totalEnrolled,
      count: totalEnrolled,
      subcategories: formattedSubDivisions,
      subDivisions: formattedSubDivisions,
      subCategories: formattedSubDivisions,
      divisions: formattedSubDivisions,
    };
  });
};

// ==========================================
// 1. GET ALL EVENTS (With Populated Counts)
// ==========================================
exports.getEvents = async (req, res) => {
  try {
    const [events, allCategories, allRegistrations] = await Promise.all([
      Event.find().sort({ createdAt: -1 }).lean(),
      Category.find().lean(),
      findRegistrations(),
    ]);

    const now = new Date();

    const populatedEvents = events.map((ev) => {
      const evIdStr = ev._id.toString();

      let matchedCategories = allCategories.filter((cat) => {
        const catEventId =
          cat.eventId?._id?.toString() ||
          cat.eventId?.toString() ||
          cat.event?._id?.toString() ||
          cat.event?.toString() ||
          cat.tournamentId?.toString() ||
          null;

        if (catEventId && catEventId === evIdStr) return true;

        if (Array.isArray(ev.categories) && ev.categories.length > 0) {
          const idStrings = ev.categories.map((c) =>
            c && c._id ? c._id.toString() : String(c)
          );
          if (idStrings.includes(cat._id.toString())) return true;
        }

        return false;
      });

      if (matchedCategories.length === 0 && Array.isArray(ev.categories) && ev.categories.length > 0) {
        matchedCategories = ev.categories.filter((c) => c && typeof c === 'object' && c.name);
      }

      const eventRegs = allRegistrations.filter((reg) => {
        const regEvId =
          reg.eventId?._id?.toString() ||
          reg.eventId?.toString() ||
          reg.event?.toString() ||
          '';
        return regEvId === evIdStr;
      });

      let totalAthletesForEvent = 0;
      eventRegs.forEach((reg) => {
        const athList = Array.isArray(reg.athletes) && reg.athletes.length > 0
          ? reg.athletes
          : [1];
        totalAthletesForEvent += athList.length;
      });

      const enrichedCats = enrichEventCategories(matchedCategories, eventRegs);
      const lateCutoff = ev.lateFeeStartDate || ev.standardDeadline;
      const isLateFeeActive = lateCutoff ? now > new Date(lateCutoff) : false;
      const count = enrichedCats.length;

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
        categories: enrichedCats,
        categoriesConfigured: count,
        categoriesCount: count,
        totalCategories: count,
        configuredCategories: count,
        configuredCategoriesCount: count,
        athletesCount: totalAthletesForEvent,
        totalAthletes: totalAthletesForEvent,
        enrolledAthletes: totalAthletesForEvent,
        registeredAthletes: totalAthletesForEvent,
        athleteCount: totalAthletesForEvent,
        isLateFeeActive,
      };
    });

    return res.status(200).json({
      success: true,
      count: populatedEvents.length,
      data: populatedEvents,
      events: populatedEvents,
    });
  } catch (error) {
    console.error('getEvents Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 2. GET SINGLE EVENT BY ID (Powers Categories & Divisions Page)
// ==========================================
exports.getEventById = async (req, res) => {
  try {
    const event = await Event.findById(req.params.id).lean();
    if (!event) {
      return res.status(404).json({ success: false, message: 'Tournament not found.' });
    }

    const eventIdStr = event._id.toString();

    const [allCategories, eventRegistrations] = await Promise.all([
      Category.find().lean(),
      findRegistrations({
        $or: [
          { eventId: event._id },
          { eventId: eventIdStr },
          { event: event._id },
        ],
      }),
    ]);

    let eventCategories = allCategories.filter((cat) => {
      const cId =
        cat.eventId?._id?.toString() ||
        cat.eventId?.toString() ||
        cat.event?._id?.toString() ||
        cat.event?.toString() ||
        cat.tournamentId?.toString();
      return cId === eventIdStr;
    });

    if (eventCategories.length === 0 && Array.isArray(event.categories) && event.categories.length > 0) {
      const embeddedIds = event.categories.map((c) => (c && c._id ? String(c._id) : String(c)));
      eventCategories = allCategories.filter((cat) => embeddedIds.includes(String(cat._id)));
      if (eventCategories.length === 0) {
        eventCategories = event.categories.filter((c) => c && typeof c === 'object' && c.name);
      }
    }

    // Enrich categories with live enrolled athletes & sub-divisions
    const enrichedCategories = enrichEventCategories(eventCategories, eventRegistrations);

    let totalAthletesForEvent = 0;
    eventRegistrations.forEach((reg) => {
      const athList = Array.isArray(reg.athletes) && reg.athletes.length > 0
        ? reg.athletes
        : [1];
      totalAthletesForEvent += athList.length;
    });

    const now = new Date();
    const lateCutoff = event.lateFeeStartDate || event.standardDeadline;
    const isLateFeeActive = lateCutoff ? now > new Date(lateCutoff) : false;

    const formattedCategories = enrichedCategories.map((cat) => {
      const baseFee = Number(cat.baseFee ?? cat.fee ?? 0);
      const lateFee = Number(cat.lateFee) || Number(event.lateFee) || 0;
      return {
        ...cat,
        effectiveFee: isLateFeeActive ? baseFee + lateFee : baseFee,
        isLateFeeApplied: isLateFeeActive,
      };
    });

    const bName = event.bankName || event.bankDetails?.bankName || '';
    const aTitle = event.accountTitle || event.bankDetails?.accountTitle || '';
    const aNum = event.accountNumber || event.bankDetails?.accountNumber || '';
    const ib = event.iban || event.bankDetails?.iban || '';

    return res.status(200).json({
      success: true,
      data: {
        ...event,
        bankName: bName,
        accountTitle: aTitle,
        accountNumber: aNum,
        iban: ib,
        bankDetails: {
          bankName: bName,
          accountTitle: aTitle,
          accountNumber: aNum,
          iban: ib,
          qrCodeUrl: event.bankDetails?.qrCodeUrl || '',
        },
        categories: formattedCategories,
        categoriesConfigured: formattedCategories.length,
        categoriesCount: formattedCategories.length,
        totalCategories: formattedCategories.length,
        athletesCount: totalAthletesForEvent,
        totalAthletes: totalAthletesForEvent,
        enrolledAthletes: totalAthletesForEvent,
        registeredAthletes: totalAthletesForEvent,
        isLateFeeActive,
      },
    });
  } catch (error) {
    console.error('getEventById Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 3. CREATE EVENT
// ==========================================
exports.createEvent = async (req, res) => {
  try {
    const {
      title,
      description,
      coverImageUrl,
      ruleBookPdfUrl,
      ruleBookText,
      eventType,
      eventDate,
      standardDeadline,
      lateFeeStartDate,
      registrationDeadline,
      lateFee,
      bankName,
      accountTitle,
      accountNumber,
      iban,
      bankDetails,
      categories,
    } = req.body;

    if (!title || !eventDate) {
      return res.status(400).json({
        success: false,
        message: 'Tournament title and date are required.',
      });
    }

    const finalStandardDeadline = standardDeadline || registrationDeadline || eventDate;
    const finalLateFeeStartDate = lateFeeStartDate || finalStandardDeadline;
    let finalDeadline = registrationDeadline || finalStandardDeadline;
    if (finalStandardDeadline && new Date(finalDeadline) < new Date(finalStandardDeadline)) {
      finalDeadline = finalStandardDeadline;
    }

    const cleanTitle = String(title)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)+/g, '');
    const uniqueSlug = `${cleanTitle || 'event'}-${Date.now()}`;

    const resolvedBankName = String(bankName || bankDetails?.bankName || '').trim();
    const resolvedAccountTitle = String(accountTitle || bankDetails?.accountTitle || '').trim();
    const resolvedAccountNumber = String(accountNumber || bankDetails?.accountNumber || '').trim();
    const resolvedIban = String(iban || bankDetails?.iban || '').trim();
    const resolvedQrCode = String(bankDetails?.qrCodeUrl || '').trim();

    const event = await Event.create({
      title: title.trim(),
      slug: uniqueSlug,
      description: description || '',
      coverImageUrl: coverImageUrl || '',
      ruleBookPdfUrl: ruleBookPdfUrl || '',
      ruleBookText: ruleBookText || '',
      eventType: eventType || 'online',
      eventDate,
      standardDeadline: finalStandardDeadline,
      lateFeeStartDate: finalLateFeeStartDate,
      registrationDeadline: finalDeadline,
      lateFee: Number(lateFee) || 0,
      bankName: resolvedBankName,
      accountTitle: resolvedAccountTitle,
      accountNumber: resolvedAccountNumber,
      iban: resolvedIban,
      bankDetails: {
        bankName: resolvedBankName,
        accountTitle: resolvedAccountTitle,
        accountNumber: resolvedAccountNumber,
        iban: resolvedIban,
        qrCodeUrl: resolvedQrCode,
      },
      status: 'upcoming',
      videoSubmissionsOpen: Boolean(req.body.videoSubmissionsOpen || req.body.isVideoUnlocked || false),
      isVideoUnlocked: Boolean(req.body.videoSubmissionsOpen || req.body.isVideoUnlocked || false),
      categories: [],
    });

    const categoryList = Array.isArray(categories) ? categories : [];
    const createdCategoryDocs = [];

    if (categoryList.length > 0) {
      for (const cat of categoryList) {
        const subcats = Array.isArray(cat.subcategories)
          ? cat.subcategories
          : (cat.subcategories || '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);

        const resolvedFee = Number(cat.fee ?? cat.baseFee ?? 0);
        const newCat = await Category.create({
          eventId: event._id,
          event: event._id,
          name: (cat.name || 'Category').trim(),
          baseFee: resolvedFee,
          fee: resolvedFee,
          lateFee: Number(cat.lateFee) || Number(lateFee) || 0,
          baseFeeUSD: Number(cat.baseFeeUSD) || 20,
          lateFeeUSD: Number(cat.lateFeeUSD) || 5,
          lateFeeStartDate: finalLateFeeStartDate,
          subcategories: subcats.length > 0 ? subcats : ['white', 'blue', 'green'],
          status: 'active',
        });

        createdCategoryDocs.push({
          _id: newCat._id,
          name: newCat.name,
          fee: newCat.fee,
          baseFee: newCat.baseFee,
          lateFee: newCat.lateFee,
          baseFeeUSD: newCat.baseFeeUSD,
          lateFeeUSD: newCat.lateFeeUSD,
          subcategories: newCat.subcategories,
        });
      }

      event.categories = createdCategoryDocs;
      await event.save();
    }

    const allCategoriesForEvent = await Category.find({
      $or: [{ eventId: event._id }, { event: event._id }],
    }).lean();

    return res.status(201).json({
      success: true,
      message: 'Tournament published successfully.',
      data: {
        ...event.toObject(),
        bankName: resolvedBankName,
        accountTitle: resolvedAccountTitle,
        accountNumber: resolvedAccountNumber,
        iban: resolvedIban,
        bankDetails: {
          bankName: resolvedBankName,
          accountTitle: resolvedAccountTitle,
          accountNumber: resolvedAccountNumber,
          iban: resolvedIban,
          qrCodeUrl: resolvedQrCode,
        },
        categories: allCategoriesForEvent,
        categoriesConfigured: allCategoriesForEvent.length,
        categoriesCount: allCategoriesForEvent.length,
      },
    });
  } catch (error) {
    console.error('createEvent Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 4. UPDATE EVENT
// ==========================================
exports.updateEvent = async (req, res) => {
  try {
    const {
      title,
      description,
      coverImageUrl,
      ruleBookPdfUrl,
      ruleBookText,
      eventType,
      eventDate,
      standardDeadline,
      lateFeeStartDate,
      registrationDeadline,
      lateFee,
      bankName,
      accountTitle,
      accountNumber,
      iban,
      bankDetails,
      status,
      categories,
    } = req.body;

    const event = await Event.findById(req.params.id);
    if (!event) {
      return res.status(404).json({ success: false, message: 'Tournament not found.' });
    }

    if (title !== undefined) event.title = title.trim();
    if (description !== undefined) event.description = description;
    if (coverImageUrl) event.coverImageUrl = coverImageUrl;
    if (ruleBookPdfUrl !== undefined) event.ruleBookPdfUrl = ruleBookPdfUrl;
    const safeDate = (val) => {
      if (!val || val === '' || val === null || val === undefined) return undefined;
      const d = new Date(val);
      return isNaN(d.getTime()) ? undefined : d;
    };

    if (ruleBookText !== undefined) event.ruleBookText = ruleBookText;
    if (eventType !== undefined) event.eventType = eventType;
    if (eventDate !== undefined) event.eventDate = safeDate(eventDate) || event.eventDate;
    if (standardDeadline !== undefined) event.standardDeadline = safeDate(standardDeadline) || event.standardDeadline;
    if (lateFeeStartDate !== undefined) event.lateFeeStartDate = safeDate(lateFeeStartDate);
    if (registrationDeadline !== undefined) event.registrationDeadline = safeDate(registrationDeadline) || event.registrationDeadline;
    if (lateFee !== undefined) event.lateFee = Number(lateFee) || 0;
    // Keep the final registration deadline consistent: it can never be earlier than
    // the standard deadline (older edits left it stale while the standard deadline moved).
    if (event.standardDeadline && (!event.registrationDeadline || event.registrationDeadline < event.standardDeadline)) {
      event.registrationDeadline = event.standardDeadline;
    }
    if (status !== undefined) event.status = status;
    if (req.body.videoSubmissionsOpen !== undefined) {
      const isOpen = Boolean(req.body.videoSubmissionsOpen);
      event.videoSubmissionsOpen = isOpen;
      event.isVideoUnlocked = isOpen;
    } else if (req.body.isVideoUnlocked !== undefined) {
      const isOpen = Boolean(req.body.isVideoUnlocked);
      event.videoSubmissionsOpen = isOpen;
      event.isVideoUnlocked = isOpen;
    }

    if (bankName !== undefined || bankDetails?.bankName !== undefined) {
      const bVal = String(bankName !== undefined ? bankName : bankDetails?.bankName || '').trim();
      event.bankName = bVal;
      if (!event.bankDetails) event.bankDetails = {};
      event.bankDetails.bankName = bVal;
    }
    if (accountTitle !== undefined || bankDetails?.accountTitle !== undefined) {
      const aVal = String(accountTitle !== undefined ? accountTitle : bankDetails?.accountTitle || '').trim();
      event.accountTitle = aVal;
      if (!event.bankDetails) event.bankDetails = {};
      event.bankDetails.accountTitle = aVal;
    }
    if (accountNumber !== undefined || bankDetails?.accountNumber !== undefined) {
      const numVal = String(accountNumber !== undefined ? accountNumber : bankDetails?.accountNumber || '').trim();
      event.accountNumber = numVal;
      if (!event.bankDetails) event.bankDetails = {};
      event.bankDetails.accountNumber = numVal;
    }
    if (iban !== undefined || bankDetails?.iban !== undefined) {
      const ibVal = String(iban !== undefined ? iban : bankDetails?.iban || '').trim();
      event.iban = ibVal;
      if (!event.bankDetails) event.bankDetails = {};
      event.bankDetails.iban = ibVal;
    }
    if (bankDetails?.qrCodeUrl !== undefined) {
      if (!event.bankDetails) event.bankDetails = {};
      event.bankDetails.qrCodeUrl = String(bankDetails.qrCodeUrl || '').trim();
    }

    if (Array.isArray(categories)) {
      const finalLateCutoff = safeDate(event.lateFeeStartDate) || safeDate(event.standardDeadline) || undefined;
      const updatedStructuredCats = [];

      const existingDbCategories = await Category.find({
        $or: [{ eventId: event._id }, { event: event._id }],
      });
      const incomingCategoryIds = categories
        .filter((c) => c._id && mongoose.Types.ObjectId.isValid(String(c._id)))
        .map((c) => c._id.toString());

      for (const oldCat of existingDbCategories) {
        if (!incomingCategoryIds.includes(oldCat._id.toString())) {
          await Category.findByIdAndDelete(oldCat._id);
        }
      }

      for (const cat of categories) {
        const subcats = Array.isArray(cat.subcategories)
          ? cat.subcategories
          : (cat.subcategories || '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);

        const hasValidId = cat._id && mongoose.Types.ObjectId.isValid(String(cat._id));
        const resolvedFee = Number(cat.fee ?? cat.baseFee ?? 0);

        if (hasValidId) {
          const updatedCat = await Category.findByIdAndUpdate(
            cat._id,
            {
              name: (cat.name || 'Category').trim(),
              baseFee: resolvedFee,
              fee: resolvedFee,
              price: resolvedFee,
              entryFee: resolvedFee,
              lateFee: Number(cat.lateFee) || Number(event.lateFee) || 0,
              baseFeeUSD: Number(cat.baseFeeUSD) || 20,
              lateFeeUSD: Number(cat.lateFeeUSD) || 5,
              lateFeeStartDate: finalLateCutoff,
              subcategories: subcats.length > 0 ? subcats : ['white', 'blue', 'green'],
            },
            { new: true, runValidators: true }
          );
          if (updatedCat) {
            updatedStructuredCats.push({
              _id: updatedCat._id,
              name: updatedCat.name,
              fee: updatedCat.fee ?? updatedCat.baseFee,
              baseFee: updatedCat.baseFee,
              lateFee: updatedCat.lateFee,
              baseFeeUSD: updatedCat.baseFeeUSD,
              lateFeeUSD: updatedCat.lateFeeUSD,
              subcategories: updatedCat.subcategories,
            });
          }
        } else {
          const newCat = await Category.create({
            eventId: event._id,
            event: event._id,
            name: (cat.name || 'Category').trim(),
            baseFee: resolvedFee,
            fee: resolvedFee,
            lateFee: Number(cat.lateFee) || Number(event.lateFee) || 0,
            baseFeeUSD: Number(cat.baseFeeUSD) || 20,
            lateFeeUSD: Number(cat.lateFeeUSD) || 5,
            lateFeeStartDate: finalLateCutoff,
            subcategories: subcats.length > 0 ? subcats : ['white', 'blue', 'green'],
            status: 'active',
          });
          updatedStructuredCats.push({
            _id: newCat._id,
            name: newCat.name,
            fee: newCat.fee ?? newCat.baseFee,
            baseFee: newCat.baseFee,
            lateFee: newCat.lateFee,
            baseFeeUSD: newCat.baseFeeUSD,
            lateFeeUSD: newCat.lateFeeUSD,
            subcategories: newCat.subcategories,
          });
        }
      }

      event.categories = updatedStructuredCats;
    }

    await event.save();

    const refreshedCategories = await Category.find({
      $or: [{ eventId: event._id }, { event: event._id }],
    }).lean();

    return res.status(200).json({
      success: true,
      message: 'Tournament and categories updated successfully.',
      data: {
        ...event.toObject(),
        categories: refreshedCategories,
        categoriesConfigured: refreshedCategories.length,
        categoriesCount: refreshedCategories.length,
      },
    });
  } catch (error) {
    console.error('updateEvent Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 5. UPDATE EVENT STATUS
// ==========================================
exports.updateEventStatus = async (req, res) => {
  try {
    const event = await Event.findByIdAndUpdate(
      req.params.id,
      { status: req.body.status },
      { returnDocument: 'after' }
    );
    if (!event) {
      return res.status(404).json({ success: false, message: 'Tournament not found.' });
    }
    return res.status(200).json({ success: true, data: event });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 6. DELETE EVENT
// ==========================================
exports.deleteEvent = async (req, res) => {
  try {
    const eventId = req.params.id;
    await Event.findByIdAndDelete(eventId);
    await Category.deleteMany({ $or: [{ eventId }, { event: eventId }] });
    await Registration.deleteMany({ eventId });
    await Result.deleteMany({ eventId });
    await ResultCard.deleteMany({ eventId });
    await OverallPodium.deleteMany({ eventId });
    return res.status(200).json({
      success: true,
      message: 'Tournament and linked records deleted successfully.',
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 7. TOGGLE EVENT VIDEO SUBMISSIONS LOCK
// ==========================================
exports.toggleEventVideoLock = async (req, res) => {
  try {
    const event = await Event.findById(req.params.id);
    if (!event) {
      return res.status(404).json({ success: false, message: 'Tournament not found.' });
    }

    const currentStatus = Boolean(event.videoSubmissionsOpen || event.isVideoUnlocked);
    const newStatus = req.body.videoSubmissionsOpen !== undefined
      ? Boolean(req.body.videoSubmissionsOpen)
      : req.body.unlock !== undefined
        ? Boolean(req.body.unlock)
        : !currentStatus;

    event.videoSubmissionsOpen = newStatus;
    event.isVideoUnlocked = newStatus;
    await event.save();

    return res.status(200).json({
      success: true,
      message: `Video submissions ${newStatus ? 'UNLOCKED' : 'LOCKED'} successfully for "${event.title}".`,
      videoSubmissionsOpen: newStatus,
      isVideoUnlocked: newStatus,
      data: event,
    });
  } catch (error) {
    console.error('toggleEventVideoLock Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};
