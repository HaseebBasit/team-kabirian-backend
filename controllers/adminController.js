const mongoose = require('mongoose');
const Event = require('../models/Event');
const Category = require('../models/Category');
const Registration = require('../models/Registration');
const Notification = require('../models/Notification');
const User = require('../models/User');
const {
  cleanStr,
  findMatchedAthleteCategory,
  getMatchedSubcategoryKey,
} = require('../utils/categoryMatcher');

// Safe Dynamic Result Model with strict: false (Prevents StrictModeError)
const resultSchemaFields = {
  eventId: { type: mongoose.Schema.Types.ObjectId, ref: 'Event', required: true },
  categoryId: { type: String, default: '' },
  categoryName: { type: String, default: 'General' },
  subCategory: { type: String, default: 'Open' },
  teamName: { type: String, default: '' },
  playerName: { type: String, required: true },
  position: { type: String, required: true },
  score: { type: String, default: '' },
  isPublished: { type: Boolean, default: false },
};

let Result;
if (mongoose.models.Result) {
  Result = mongoose.models.Result;
  Result.schema.add(resultSchemaFields);
} else {
  Result = mongoose.model('Result', new mongoose.Schema(resultSchemaFields, { timestamps: true, strict: false }));
}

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

// Formatter to unify fields for frontend
const formatRegistrationForAdmin = (reg) => {
  const u = reg.userId || {};
  const ev = reg.eventId || {};

  const teamName =
    reg.teamName ||
    u.teamName ||
    (u.name ? `${u.name}'s Team` : 'Registered Team');
  const coachName = reg.coachName || u.name || 'Head Coach';
  const coachPhone = reg.coachPhone || reg.phone || u.phone || u.phoneNumber || 'N/A';
  const coachEmail = reg.coachEmail || reg.email || u.email || 'N/A';

  const athletesList = Array.isArray(reg.athletes) ? reg.athletes : [];

  const totalCategoryEntries = athletesList.reduce((acc, a) => {
    const raw = Array.isArray(a.selectedCategories) && a.selectedCategories.length > 0
      ? a.selectedCategories
      : Array.isArray(a.categories) && a.categories.length > 0
      ? a.categories
      : [];
    return acc + (raw.length > 0 ? raw.length : 1);
  }, 0);

  const slip =
    reg.paymentSlipUrl ||
    reg.paymentProofUrl ||
    reg.slipUrl ||
    reg.receiptUrl ||
    reg.proofUrl ||
    reg.paymentProof ||
    reg.paymentSlip ||
    '';

  const remainingSlip =
    reg.remainingSlipUrl ||
    reg.remainingPaymentSlipUrl ||
    reg.secondPaymentSlipUrl ||
    reg.finalSlipUrl ||
    '';

  const rawStatus = (reg.registrationStatus || reg.status || 'under_review').toLowerCase();
  const paymentType = (reg.paymentOption || 'full').toLowerCase();

  return {
    ...reg,
    _id: reg._id,
    id: reg._id,
    teamName,
    team: {
      _id: reg.teamId || reg._id,
      id: reg.teamId || reg._id,
      name: teamName,
    },
    headCoach: coachName,
    coachName,
    coach: {
      name: coachName,
      phone: coachPhone,
      email: coachEmail,
    },
    teamHead: {
      name: coachName,
      phone: coachPhone,
      email: coachEmail,
    },
    phone: coachPhone,
    email: coachEmail,
    totalAthletes: athletesList.length,
    athletesCount: athletesList.length,
    athleteCount: athletesList.length,
    totalCategoryEntries,
    categoriesCount: totalCategoryEntries,
    categoryEntriesCount: totalCategoryEntries,
    athletes: athletesList,
    players: athletesList,
    members: athletesList,
    eventTitle: ev.title || 'Tournament Event',
    event: ev.title || 'Tournament Event',
    totalAmountDue: Number(reg.totalAmountDue) || 0,
    totalAmountPaid: Number(reg.totalAmountPaid) || 0,
    amount: Number(reg.totalAmountPaid) || Number(reg.totalAmountDue) || 0,
    remainingBalance: Number(reg.remainingBalance) || 0,
    paymentOption: paymentType,
    paymentType: paymentType === 'half' ? 'Half Payment' : 'Full Payment',
    paymentStatus: rawStatus === 'approved' ? 'Paid' : 'Pending',
    status: rawStatus,
    registrationStatus: rawStatus,
    transactionId: reg.transactionId || 'N/A',
    paymentDate: reg.paymentDate || reg.createdAt,
    createdAt: reg.createdAt,
    receiptUrl: slip,
    slipUrl: slip,
    paymentSlipUrl: slip,
    proofUrl: slip,
    paymentProof: slip,
    paymentProofUrl: slip,
    paymentSlip: slip,
    remainingSlipUrl: remainingSlip,
    remainingPaymentSlipUrl: remainingSlip,
  };
};

// ==========================================
// 1. DASHBOARD ANALYTICS & STATS
// ==========================================
exports.getAdminDashboard = async (req, res) => {
  try {
    const [events, rawRegistrations, categories, results] = await Promise.all([
      Event.find().sort({ eventDate: 1 }).lean(),
      Registration.find({ registrationStatus: { $ne: 'draft' }, paymentStatus: { $ne: 'unpaid' } })
        .populate('userId', 'name email phone phoneNumber teamName')
        .populate('eventId', 'title eventDate eventType status standardDeadline isResultsPublished')
        .sort({ createdAt: -1 })
        .lean(),
      Category.find().lean(),
      Result.find().sort({ createdAt: -1 }).lean(),
    ]);

    const registrations = rawRegistrations.map(formatRegistrationForAdmin);

    let totalAthletes = 0;
    let totalRevenue = 0;
    let pendingPaymentsCount = 0;
    let halfPaymentsCount = 0;
    let fullPaymentsCount = 0;
    let pendingApprovalsCount = 0;

    registrations.forEach((r) => {
      const athCount = (r.athletes || []).length;
      totalAthletes += athCount;
      totalRevenue += Number(r.totalAmountPaid) || 0;

      const isApproved = r.registrationStatus === 'approved';
      const isPending =
        r.registrationStatus === 'under_review' ||
        r.registrationStatus === 'pending_payment' ||
        r.registrationStatus === 'pending';

      if (r.paymentOption === 'half') {
        halfPaymentsCount++;
      } else if (isApproved && r.paymentOption === 'full') {
        fullPaymentsCount++;
      }

      if (isPending) {
        pendingPaymentsCount++;
        pendingApprovalsCount++;
      }
    });

    const uniqueTeamNames = new Set(registrations.map((r) => r.teamName));
    const totalTeamsCount = uniqueTeamNames.size || registrations.length;

    const metricsData = {
      totalEvents: events.length,
      totalRegistrations: registrations.length,
      totalTeams: totalTeamsCount,
      totalAthletes,
      totalRevenue,
      pendingPayments: pendingPaymentsCount,
      halfPayments: halfPaymentsCount,
      fullPayments: fullPaymentsCount,
      pendingApprovals: pendingApprovalsCount,
      categoriesConfigured: categories.length,
      totalCategories: categories.length,
      activeCategories: categories.length,
      activeDivisions: categories.length,
      categoriesCount: categories.length,
      configuredCategories: categories.length,
    };

    return res.status(200).json({
      success: true,
      data: {
        metrics: metricsData,
        stats: metricsData,
        events,
        registrations,
        categories,
        results,
        recentRegistrations: registrations.slice(0, 10),
      },
    });
  } catch (error) {
    console.error('getAdminDashboard Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 2. NOTIFICATIONS
// ==========================================
// Get Notifications (Auto-generates from recent registrations & payments if empty)
exports.getNotifications = async (req, res) => {
  try {
    const Registration = mongoose.models.Registration || mongoose.model('Registration', new mongoose.Schema({}, { strict: false }));
    const recentRegs = await Registration.find({ registrationStatus: { $ne: 'draft' }, paymentStatus: { $ne: 'unpaid' } }).sort({ createdAt: -1 }).limit(10).lean();

    const notifications = recentRegs.map((reg, idx) => ({
      _id: reg._id || idx,
      title: 'New Team Registration',
      message: `${reg.teamName || 'A team'} has registered for tournament with ${reg.athletes?.length || 0} athletes.`,
      type: 'registration',
      createdAt: reg.createdAt || new Date(),
      read: reg.status === 'approved',
    }));

    return res.status(200).json({
      success: true,
      data: notifications,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 3. CATEGORIES & LIVE ROSTER COUNTS
// ==========================================
exports.getEventCategories = async (req, res) => {
  try {
    const eventId = req.params.eventId || req.params.id || req.query.eventId;
    let categoryQuery = {};
    if (eventId && mongoose.Types.ObjectId.isValid(String(eventId))) {
      categoryQuery = {
        $or: [
          { eventId: new mongoose.Types.ObjectId(String(eventId)) },
          { event: new mongoose.Types.ObjectId(String(eventId)) },
        ],
      };
    }

    const [categories, registrations] = await Promise.all([
      Category.find(categoryQuery).lean(),
      Registration.find(
        eventId && mongoose.Types.ObjectId.isValid(String(eventId))
          ? {
              $or: [
                { eventId: new mongoose.Types.ObjectId(String(eventId)) },
                { eventId: String(eventId) },
                { event: new mongoose.Types.ObjectId(String(eventId)) },
              ],
              registrationStatus: { $ne: 'draft' },
              paymentStatus: { $ne: 'unpaid' },
            }
          : { registrationStatus: { $ne: 'draft' }, paymentStatus: { $ne: 'unpaid' } }
      ).lean(),
    ]);

    const enrichedCategories = categories.map((cat) => {
      const catIdStr = cat._id.toString();

      let matchingAthletes = [];
      const subCounts = {};

      registrations.forEach((reg) => {
        const athletesList = Array.isArray(reg.athletes) ? reg.athletes : [];

        athletesList.forEach((ath) => {
          const matchedCatItem = findMatchedAthleteCategory(ath, catIdStr, cat.name, categories.length);
          if (matchedCatItem) {
            matchingAthletes.push(ath);
            const subKey = getMatchedSubcategoryKey(ath, matchedCatItem);
            if (subKey) {
              subCounts[subKey] = (subCounts[subKey] || 0) + 1;
            }
          }
        });
      });

      const totalEnrolled = matchingAthletes.length;
      const rawSubList =
        cat.subcategories || cat.subDivisions || cat.subCategories || cat.divisions || [];

      const formattedSubDivisions = rawSubList.map((sub, sIdx) => {
        const subName = typeof sub === 'string' ? sub.trim() : (sub.name || sub.title || '').trim();
        const sKey = cleanStr(subName);
        let count = subCounts[sKey] || 0;

        if (count === 0 && totalEnrolled > 0 && sIdx === 0 && Object.keys(subCounts).length === 0) {
          count = totalEnrolled;
        }

        return {
          name: subName,
          title: subName,
          count,
          registeredCount: count,
          enrolledCount: count,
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
        enrolledAthletes: totalEnrolled,
        registeredAthletes: totalEnrolled,
        totalRegistered: totalEnrolled,
        subcategories: formattedSubDivisions,
      };
    });

    return res.status(200).json({
      success: true,
      count: enrichedCategories.length,
      data: enrichedCategories,
      categories: enrichedCategories,
    });
  } catch (error) {
    console.error('getEventCategories Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 4. TEAM REGISTRATIONS LIST & DETAILS
// ==========================================
exports.getEventRegistrations = async (req, res) => {
  try {
    const eventId = req.params.eventId || req.params.id || req.query.eventId;
    let query = {};
    if (eventId && mongoose.Types.ObjectId.isValid(String(eventId))) {
      query = {
        $or: [
          { eventId: new mongoose.Types.ObjectId(String(eventId)) },
          { eventId: String(eventId) },
          { event: new mongoose.Types.ObjectId(String(eventId)) },
        ],
      };
    }

    const registrations = await Registration.find({ ...query, registrationStatus: { $ne: 'draft' }, paymentStatus: { $ne: 'unpaid' } })
      .populate('userId', 'name email phone phoneNumber teamName')
      .populate('eventId', 'title eventDate eventType status standardDeadline')
      .sort({ createdAt: -1 })
      .lean();

    const formatted = registrations.map(formatRegistrationForAdmin);

    return res.status(200).json({
      success: true,
      count: formatted.length,
      data: formatted,
      registrations: formatted,
      teams: formatted,
    });
  } catch (error) {
    console.error('getEventRegistrations Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

exports.getRegistrationById = async (req, res) => {
  try {
    const id = req.params.id || req.params.registrationId;
    if (!id || !mongoose.Types.ObjectId.isValid(String(id))) {
      return res.status(400).json({ success: false, message: 'Invalid ID format.' });
    }

    const reg = await Registration.findById(id)
      .populate('userId', 'name email phone phoneNumber teamName')
      .populate('eventId', 'title eventDate eventType status standardDeadline')
      .populate('athletes.selectedCategories', 'name fee')
      .lean();

    if (!reg) {
      return res.status(404).json({ success: false, message: 'Registration not found.' });
    }

    const formatted = formatRegistrationForAdmin(reg);

    return res.status(200).json({
      success: true,
      data: formatted,
      registration: formatted,
      team: formatted,
    });
  } catch (error) {
    console.error('getRegistrationById Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 5. UPDATE STATUS & REMAINING PAYMENT SLIP HANDLER (CASTERROR FIXED)
// ==========================================
exports.updateRegistrationStatus = async (req, res) => {
  try {
    const id =
      req.params.id ||
      req.params.registrationId ||
      req.body.registrationId ||
      req.body._id ||
      req.body.id;

    if (!id || id === 'undefined' || id === 'null' || !mongoose.Types.ObjectId.isValid(String(id))) {
      return res.status(400).json({
        success: false,
        message: 'Valid Registration ID is required.',
      });
    }

    const {
      status,
      registrationStatus,
      paymentOption,
      totalAmountPaid,
      remainingBalance,
      remainingSlipUrl,
      remainingPaymentSlipUrl,
      secondTransactionId,
      remainingPaymentDate,
      athletes,
    } = req.body;

    const existingReg = await Registration.findById(id);
    if (!existingReg) {
      return res.status(404).json({ success: false, message: 'Registration not found.' });
    }

    const updateFields = {};

    if (status || registrationStatus) {
      const targetStatus = (status || registrationStatus).toLowerCase();
      updateFields.registrationStatus = targetStatus;
      updateFields.status = targetStatus;
      updateFields.paymentStatus = targetStatus === 'approved' ? 'Paid' : 'Rejected';
    }

    if (paymentOption) {
      updateFields.paymentOption = paymentOption.toLowerCase();
    }
    if (totalAmountPaid !== undefined && totalAmountPaid !== null) {
      updateFields.totalAmountPaid = Number(totalAmountPaid);
    }
    if (remainingBalance !== undefined && remainingBalance !== null) {
      updateFields.remainingBalance = Number(remainingBalance);
    }

    if (remainingSlipUrl || remainingPaymentSlipUrl) {
      const slip = remainingSlipUrl || remainingPaymentSlipUrl;
      updateFields.remainingSlipUrl = slip;
      updateFields.remainingPaymentSlipUrl = slip;
      updateFields.secondPaymentSlipUrl = slip;
      updateFields.finalSlipUrl = slip;
      updateFields.remainingPaymentStatus = 'submitted';
    }
    if (secondTransactionId) {
      updateFields.secondTransactionId = secondTransactionId.trim();
    }
    if (remainingPaymentDate) {
      updateFields.remainingPaymentDate = remainingPaymentDate;
    }
    if (Array.isArray(athletes)) {
      updateFields.athletes = athletes;
    }

    if (req.body.teamName !== undefined) updateFields.teamName = req.body.teamName.trim();
    if (req.body.coachName !== undefined) updateFields.coachName = req.body.coachName.trim();
    if (req.body.coachPhone !== undefined || req.body.phone !== undefined) {
      const p = (req.body.coachPhone || req.body.phone || '').trim();
      updateFields.coachPhone = p;
      updateFields.phone = p;
    }
    if (req.body.coachEmail !== undefined || req.body.email !== undefined) {
      const em = (req.body.coachEmail || req.body.email || '').trim();
      updateFields.coachEmail = em;
      updateFields.email = em;
    }

    const updated = await Registration.findByIdAndUpdate(
      id,
      { $set: updateFields },
      { returnDocument: 'after' }
    )
      .populate('userId', 'name email phone teamName')
      .populate('eventId', 'title eventDate eventType status');

    return res.status(200).json({
      success: true,
      message: 'Registration & payment details updated successfully.',
      data: formatRegistrationForAdmin(updated.toObject()),
    });
  } catch (error) {
    console.error('updateRegistrationStatus Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 5B. UPDATE REGISTRATION ATHLETE (ADMIN)
// ==========================================
exports.updateRegistrationAthlete = async (req, res) => {
  try {
    const { id, athleteId } = req.params;
    const {
      name,
      age,
      gender,
      cnic,
      cnicOrBForm,
      subCategory,
      division,
      subDivision,
      belt,
      categoryId,
      categoryName,
      selectedCategories,
      categories,
      athleteIndex: bodyAthleteIndex,
      originalName,
      originalCnic,
    } = req.body;

    const reg = await Registration.findById(id);
    if (!reg) {
      return res.status(404).json({ success: false, message: 'Registration not found.' });
    }

    let athleteIndex = -1;
    // 1. By ObjectId match
    if (athleteId && mongoose.Types.ObjectId.isValid(String(athleteId))) {
      athleteIndex = reg.athletes.findIndex(
        (a) => a._id && a._id.toString() === athleteId.toString()
      );
    }
    // 2. By numeric athleteId param
    if (athleteIndex === -1 && athleteId !== undefined && athleteId !== null && !isNaN(Number(athleteId))) {
      const idxNum = Number(athleteId);
      if (idxNum >= 0 && idxNum < reg.athletes.length) {
        athleteIndex = idxNum;
      }
    }
    // 3. By bodyAthleteIndex
    if (athleteIndex === -1 && bodyAthleteIndex !== undefined && !isNaN(Number(bodyAthleteIndex))) {
      const idxNum = Number(bodyAthleteIndex);
      if (idxNum >= 0 && idxNum < reg.athletes.length) {
        athleteIndex = idxNum;
      }
    }
    // 4. By originalName or name fallback
    if (athleteIndex === -1 && (originalName || name)) {
      const targetName = (originalName || name || '').trim().toLowerCase();
      athleteIndex = reg.athletes.findIndex(
        (a) => (a.name || '').trim().toLowerCase() === targetName
      );
    }
    // 5. By originalCnic or cnic fallback
    if (athleteIndex === -1 && (originalCnic || cnic || cnicOrBForm)) {
      const targetCnic = (originalCnic || cnic || cnicOrBForm || '').trim().toLowerCase();
      athleteIndex = reg.athletes.findIndex(
        (a) => (a.cnic || a.cnicOrBForm || '').trim().toLowerCase() === targetCnic
      );
    }

    if (athleteIndex === -1 || !reg.athletes[athleteIndex]) {
      return res.status(404).json({ success: false, message: 'Athlete not found in registration.' });
    }

    const ath = reg.athletes[athleteIndex];
    if (name !== undefined) ath.name = String(name).trim();
    if (age !== undefined) ath.age = Number(age);
    if (gender !== undefined) ath.gender = gender;
    if (cnic !== undefined || cnicOrBForm !== undefined) {
      const cleanCnic = String(cnic || cnicOrBForm || '').trim();
      ath.cnic = cleanCnic;
      ath.cnicOrBForm = cleanCnic;
    }

    // Load Event & Event Categories for validation and accurate fee recalculation
    const rawEventId = reg.eventId?._id || reg.eventId;
    const eventDoc = rawEventId && mongoose.Types.ObjectId.isValid(String(rawEventId))
      ? await Event.findById(rawEventId).lean()
      : null;

    let eventCategories = [];
    if (rawEventId && mongoose.Types.ObjectId.isValid(String(rawEventId))) {
      const evObjId = new mongoose.Types.ObjectId(String(rawEventId));
      eventCategories = await Category.find({
        $or: [{ eventId: evObjId }, { event: evObjId }],
      }).lean();
    }
    if (eventCategories.length === 0 && Array.isArray(eventDoc?.categories)) {
      eventCategories = eventDoc.categories.filter((c) => c && typeof c === 'object' && c.name);
    }

    const isUSD = (reg.currency || reg.paymentCurrency || ath.currency || '').toUpperCase() === 'USD';
    const findEventCategory = (cId, cName) => {
      const idStr = cId ? String(cId).trim() : '';
      const nameLower = cName ? String(cName).trim().toLowerCase() : '';
      if (idStr) {
        const byId = eventCategories.find((ec) => String(ec._id || ec.id || '') === idStr);
        if (byId) return byId;
      }
      if (nameLower) {
        const byName = eventCategories.find(
          (ec) => String(ec.name || ec.title || '').trim().toLowerCase() === nameLower
        );
        if (byName) return byName;
      }
      return null;
    };

    const existingAthleteCatNames = new Set(
      [
        ...(Array.isArray(ath.selectedCategories) ? ath.selectedCategories : []),
        ...(Array.isArray(ath.categories) ? ath.categories : []),
      ]
        .map((c) => (typeof c === 'object' && c !== null ? c.categoryName || c.name || '' : ''))
        .filter(Boolean)
        .map((n) => String(n).trim().toLowerCase())
    );
    const existingAthleteCatIds = new Set(
      [
        ...(Array.isArray(ath.selectedCategories) ? ath.selectedCategories : []),
        ...(Array.isArray(ath.categories) ? ath.categories : []),
      ]
        .map((c) =>
          typeof c === 'object' && c !== null ? String(c.categoryId || c._id || c.id || '') : String(c || '')
        )
        .filter(Boolean)
        .map((id) => id.trim().toLowerCase())
    );
    if (ath.categoryName) existingAthleteCatNames.add(String(ath.categoryName).trim().toLowerCase());
    if (ath.categoryId) existingAthleteCatIds.add(String(ath.categoryId).trim().toLowerCase());

    const incomingRawList =
      Array.isArray(selectedCategories) && selectedCategories.length > 0
        ? selectedCategories
        : Array.isArray(categories) && categories.length > 0
        ? categories
        : null;

    if (incomingRawList) {
      const normalizedCategories = [];
      for (const item of incomingRawList) {
        const rawId = typeof item === 'object' && item !== null
          ? (item.categoryId || item._id || item.id || '')
          : item;
        const rawName = typeof item === 'object' && item !== null
          ? (item.categoryName || item.name || item.title || '').trim()
          : '';
        const rawSub = typeof item === 'object' && item !== null
          ? (item.subCategory || item.selectedSubcategory || item.division || item.subDivision || '').trim()
          : '';

        const matchedEvCat = findEventCategory(rawId, rawName);

        if (eventCategories.length > 0 && !matchedEvCat) {
          const isLegacyExisting =
            (rawName && existingAthleteCatNames.has(rawName.toLowerCase())) ||
            (rawId && existingAthleteCatIds.has(String(rawId).trim().toLowerCase()));
          if (!isLegacyExisting) {
            return res.status(400).json({
              success: false,
              message: `Category "${rawName || rawId}" does not belong to this tournament event.`,
            });
          }
        }

        const resolvedId = matchedEvCat
          ? String(matchedEvCat._id || matchedEvCat.id || rawId || '')
          : String(rawId || '');
        const resolvedName = matchedEvCat
          ? String(matchedEvCat.name || matchedEvCat.title || rawName)
          : (rawName || 'General');
        const resolvedSub = rawSub || ath.subCategory || ath.division || 'Standard Open';

        const resolvedFee = matchedEvCat
          ? (isUSD
              ? (Number(matchedEvCat.baseFeeUSD) > 0 ? Number(matchedEvCat.baseFeeUSD) : 20)
              : Number(matchedEvCat.fee ?? matchedEvCat.baseFee ?? matchedEvCat.entryFee ?? matchedEvCat.price ?? 0))
          : Number(item?.fee ?? 0);

        const resolvedLateFee = matchedEvCat
          ? (isUSD
              ? Number(matchedEvCat.lateFeeUSD ?? eventDoc?.lateFeeUSD ?? 5)
              : Number(matchedEvCat.lateFee ?? eventDoc?.lateFee ?? 0))
          : Number(item?.lateFee ?? eventDoc?.lateFee ?? 0);

        const isDuplicate = normalizedCategories.some(
          (nc) =>
            ((nc.categoryId && resolvedId && String(nc.categoryId) === String(resolvedId)) ||
              nc.categoryName.toLowerCase() === resolvedName.toLowerCase()) &&
            nc.subCategory.toLowerCase() === resolvedSub.toLowerCase()
        );
        if (isDuplicate) continue;

        const existingCatsList = [
          ...(Array.isArray(ath.selectedCategories) ? ath.selectedCategories : []),
          ...(Array.isArray(ath.categories) ? ath.categories : []),
        ].filter((c) => typeof c === 'object' && c !== null && c.videoUrl);
        const existingCatVideo =
          (typeof item === 'object' && item !== null && item.videoUrl ? item : null) ||
          existingCatsList.find(
            (ec) =>
              (resolvedId && String(ec.categoryId || ec._id || ec.id || '') === String(resolvedId)) ||
              (resolvedName && String(ec.categoryName || ec.name || '').trim().toLowerCase() === resolvedName.toLowerCase())
          );

        normalizedCategories.push({
          categoryId: resolvedId || undefined,
          _id: resolvedId || undefined,
          id: resolvedId || undefined,
          categoryName: resolvedName,
          name: resolvedName,
          subCategory: resolvedSub,
          selectedSubcategory: resolvedSub,
          division: resolvedSub,
          fee: resolvedFee,
          lateFee: resolvedLateFee,
          currency: isUSD ? 'USD' : 'PKR',
          ...(existingCatVideo
            ? {
                videoUrl: existingCatVideo.videoUrl,
                videoProvider: existingCatVideo.videoProvider || null,
                youtubeId: existingCatVideo.youtubeId || null,
                videoStatus: existingCatVideo.videoStatus || 'submitted',
                submittedAt: existingCatVideo.submittedAt || null,
              }
            : {}),
        });
      }

      if (normalizedCategories.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'Athlete must have at least one valid category.',
        });
      }

      ath.selectedCategories = normalizedCategories;
      ath.categories = normalizedCategories;
      ath.categoryId = normalizedCategories[0].categoryId || null;
      ath.categoryName = normalizedCategories[0].categoryName;
      ath.subCategory = normalizedCategories[0].subCategory;
      ath.selectedSubcategory = normalizedCategories[0].subCategory;
      ath.division = normalizedCategories[0].subCategory;
      ath.subDivision = normalizedCategories[0].subCategory;
      ath.belt = normalizedCategories[0].subCategory;
    } else {
      // Legacy single-category update fallback (when caller only sends categoryName / subCategory)
      const resolvedSubCategory = subCategory !== undefined ? subCategory : division !== undefined ? division : belt;
      if (resolvedSubCategory !== undefined) {
        ath.subCategory = resolvedSubCategory;
        ath.selectedSubcategory = resolvedSubCategory;
        ath.division = resolvedSubCategory;
        ath.subDivision = resolvedSubCategory;
        ath.belt = resolvedSubCategory;
      }
      if (categoryName !== undefined) ath.categoryName = categoryName;
      if (categoryId !== undefined) ath.categoryId = categoryId;

      const newCatName = categoryName || ath.categoryName || 'General';
      const newSubCat = resolvedSubCategory || ath.subCategory || ath.division || ath.belt || 'Standard Open';
      const matchedEvCat = findEventCategory(categoryId, newCatName);

      if (Array.isArray(ath.selectedCategories) && ath.selectedCategories.length > 0) {
        ath.selectedCategories = ath.selectedCategories.map((c, idx) => {
          if (idx === 0 && typeof c === 'object' && c !== null) {
            return {
              ...c,
              categoryId: matchedEvCat ? String(matchedEvCat._id || matchedEvCat.id || c.categoryId || '') : c.categoryId,
              categoryName: newCatName || c.categoryName || c.name,
              name: newCatName || c.name || c.categoryName,
              subCategory: newSubCat || c.subCategory || c.division,
              division: newSubCat || c.division || c.subCategory,
              fee: matchedEvCat
                ? (isUSD ? (Number(matchedEvCat.baseFeeUSD) || 20) : Number(matchedEvCat.fee ?? matchedEvCat.baseFee ?? c.fee ?? 0))
                : Number(c.fee ?? 0),
            };
          }
          return c;
        });
        ath.categories = ath.selectedCategories;
      } else if (newCatName || newSubCat) {
        const singleEntry = {
          categoryId: matchedEvCat ? String(matchedEvCat._id || matchedEvCat.id || '') : undefined,
          categoryName: matchedEvCat ? matchedEvCat.name : newCatName,
          name: matchedEvCat ? matchedEvCat.name : newCatName,
          subCategory: newSubCat,
          division: newSubCat,
          fee: matchedEvCat
            ? (isUSD ? (Number(matchedEvCat.baseFeeUSD) || 20) : Number(matchedEvCat.fee ?? matchedEvCat.baseFee ?? 0))
            : 0,
        };
        ath.selectedCategories = [singleEntry];
        ath.categories = [singleEntry];
      }
    }

    // Recalculate registration fees dynamically across all athletes
    let recalculatedBase = 0;
    let recalculatedLate = 0;
    const isRegLate = Boolean(reg.isLateRegistration || (Number(reg.lateFee) > 0));

    (reg.athletes || []).forEach((a) => {
      const aCats = Array.isArray(a.selectedCategories) && a.selectedCategories.length > 0
        ? a.selectedCategories
        : Array.isArray(a.categories) && a.categories.length > 0
        ? a.categories
        : [];

      aCats.forEach((c) => {
        if (typeof c === 'object' && c !== null) {
          const matched = findEventCategory(c.categoryId || c._id || c.id, c.categoryName || c.name);
          const cFee = c.fee !== undefined && c.fee !== null && !isNaN(Number(c.fee))
            ? Number(c.fee)
            : matched
            ? (isUSD ? (Number(matched.baseFeeUSD) || 20) : Number(matched.fee ?? matched.baseFee ?? 0))
            : 0;
          const cLate = c.lateFee !== undefined && c.lateFee !== null && !isNaN(Number(c.lateFee))
            ? Number(c.lateFee)
            : matched
            ? (isUSD ? Number(matched.lateFeeUSD ?? eventDoc?.lateFeeUSD ?? 5) : Number(matched.lateFee ?? eventDoc?.lateFee ?? 0))
            : Number(eventDoc?.lateFee ?? 0);
          recalculatedBase += cFee;
          if (isRegLate) recalculatedLate += cLate;
        } else if (c) {
          const matched = findEventCategory(c, '');
          if (matched) {
            recalculatedBase += isUSD ? (Number(matched.baseFeeUSD) || 20) : Number(matched.fee ?? matched.baseFee ?? 0);
            if (isRegLate) recalculatedLate += isUSD ? Number(matched.lateFeeUSD ?? 5) : Number(matched.lateFee ?? eventDoc?.lateFee ?? 0);
          }
        }
      });
    });

    if (recalculatedBase > 0 || incomingRawList) {
      const newTotalDue = recalculatedBase + recalculatedLate;
      reg.baseAmount = recalculatedBase;
      reg.lateFee = recalculatedLate;
      reg.totalAmountDue = newTotalDue;
      const alreadyPaid = Number(reg.totalAmountPaid) || 0;
      const isDraftOrUnpaid =
        (reg.registrationStatus || '').toLowerCase() === 'draft' ||
        (reg.paymentStatus || '').toLowerCase() === 'unpaid';
      reg.remainingBalance = isDraftOrUnpaid
        ? newTotalDue
        : Math.max(0, newTotalDue - alreadyPaid);
    }

    reg.markModified('athletes');
    await reg.save();

    const populated = await Registration.findById(id)
      .populate('userId', 'name email phone teamName')
      .populate('eventId', 'title eventDate eventType status');

    return res.status(200).json({
      success: true,
      message: 'Athlete information and categories updated successfully.',
      data: formatRegistrationForAdmin(populated.toObject()),
    });
  } catch (error) {
    console.error('updateRegistrationAthlete Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 5C. DELETE REGISTRATION ATHLETE (ADMIN)
// ==========================================
exports.deleteRegistrationAthlete = async (req, res) => {
  try {
    const { id, athleteId } = req.params;
    const reg = await Registration.findById(id);
    if (!reg) {
      return res.status(404).json({ success: false, message: 'Registration not found.' });
    }

    let athleteIndex = -1;
    if (athleteId && mongoose.Types.ObjectId.isValid(String(athleteId))) {
      athleteIndex = reg.athletes.findIndex(
        (a) => a._id && a._id.toString() === athleteId.toString()
      );
    }
    if (athleteIndex === -1 && !isNaN(Number(athleteId))) {
      const idxNum = Number(athleteId);
      if (idxNum >= 0 && idxNum < reg.athletes.length) {
        athleteIndex = idxNum;
      }
    }
    if (athleteIndex === -1 && req.body && req.body.originalName) {
      athleteIndex = reg.athletes.findIndex(
        (a) => (a.name || '').trim().toLowerCase() === String(req.body.originalName).trim().toLowerCase()
      );
    }

    if (athleteIndex === -1 || !reg.athletes[athleteIndex]) {
      return res.status(404).json({ success: false, message: 'Athlete not found in registration.' });
    }

    reg.athletes.splice(athleteIndex, 1);
    reg.totalAthletes = reg.athletes.length;
    reg.athletesCount = reg.athletes.length;
    reg.markModified('athletes');
    await reg.save();

    const populated = await Registration.findById(id)
      .populate('userId', 'name email phone teamName')
      .populate('eventId', 'title eventDate eventType status');

    return res.status(200).json({
      success: true,
      message: 'Athlete removed successfully from registration.',
      data: formatRegistrationForAdmin(populated.toObject()),
    });
  } catch (error) {
    console.error('deleteRegistrationAthlete Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 5D. UPDATE REGISTRATION TEAM DATA (ADMIN)
// ==========================================
exports.updateRegistrationTeam = async (req, res) => {
  try {
    const id = req.params.id;
    const { teamName, coachName, coachPhone, coachEmail, phone, email } = req.body;

    if (!id || !mongoose.Types.ObjectId.isValid(String(id))) {
      return res.status(400).json({ success: false, message: 'Valid Registration ID is required.' });
    }

    const reg = await Registration.findById(id);
    if (!reg) {
      return res.status(404).json({ success: false, message: 'Registration not found.' });
    }

    const updateFields = {};
    if (teamName !== undefined) updateFields.teamName = String(teamName).trim();
    if (coachName !== undefined) updateFields.coachName = String(coachName).trim();
    if (coachPhone !== undefined || phone !== undefined) {
      const p = String(coachPhone || phone || '').trim();
      updateFields.coachPhone = p;
      updateFields.phone = p;
    }
    if (coachEmail !== undefined || email !== undefined) {
      const em = String(coachEmail || email || '').trim();
      updateFields.coachEmail = em;
      updateFields.email = em;
    }

    const updated = await Registration.findByIdAndUpdate(
      id,
      { $set: updateFields },
      { returnDocument: 'after' }
    )
      .populate('userId', 'name email phone teamName')
      .populate('eventId', 'title eventDate eventType status');

    if (reg.userId && (updateFields.teamName || updateFields.phone || updateFields.coachName)) {
      try {
        await User.findByIdAndUpdate(reg.userId, {
          $set: {
            ...(updateFields.teamName ? { teamName: updateFields.teamName } : {}),
            ...(updateFields.coachName ? { name: updateFields.coachName } : {}),
            ...(updateFields.phone ? { phone: updateFields.phone } : {}),
          },
        });
      } catch (_) {}
    }

    return res.status(200).json({
      success: true,
      message: 'Team information updated successfully.',
      data: formatRegistrationForAdmin(updated.toObject()),
    });
  } catch (error) {
    console.error('updateRegistrationTeam Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// 6. PAYMENTS LIST
// ==========================================
exports.getPayments = async (req, res) => {
  try {
    const eventId = req.params.eventId || req.params.id || req.query.eventId;
    let query = {};
    if (eventId && mongoose.Types.ObjectId.isValid(String(eventId))) {
      query = {
        $or: [
          { eventId: new mongoose.Types.ObjectId(String(eventId)) },
          { eventId: String(eventId) },
          { event: new mongoose.Types.ObjectId(String(eventId)) },
        ],
      };
    }

    const registrations = await Registration.find({ ...query, registrationStatus: { $ne: 'draft' }, paymentStatus: { $ne: 'unpaid' } })
      .populate('userId', 'name email phone teamName')
      .populate('eventId', 'title eventDate')
      .sort({ createdAt: -1 })
      .lean();

    const payments = registrations.map(formatRegistrationForAdmin);

    return res.status(200).json({
      success: true,
      count: payments.length,
      data: payments,
      payments: payments,
    });
  } catch (error) {
    console.error('getPayments Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

exports.updatePaymentStatus = async (req, res) => {
  return exports.updateRegistrationStatus(req, res);
};

// ==========================================
// 7. TOURNAMENT RESULTS & PODIUM MANAGEMENT
// ==========================================
const syncAthleteMedalInRegistration = async (eventId, playerName, position, score, isPublished) => {
  try {
    if (!eventId || !mongoose.Types.ObjectId.isValid(String(eventId))) return;

    const regs = await Registration.find({
      $or: [
        { eventId: new mongoose.Types.ObjectId(String(eventId)) },
        { eventId: String(eventId) },
      ],
    });

    for (const reg of regs) {
      let modified = false;
      const updatedAthletes = (reg.athletes || []).map((ath) => {
        const athObj = ath.toObject ? ath.toObject() : { ...ath };
        if ((athObj.name || '').trim().toLowerCase() === (playerName || '').trim().toLowerCase()) {
          modified = true;
          return {
            ...athObj,
            medal: position,
            position: position,
            result: position,
            score: score || athObj.score || '',
            isResultPublished: Boolean(isPublished),
          };
        }
        return athObj;
      });

      if (modified) {
        await Registration.updateOne(
          { _id: reg._id },
          { $set: { athletes: updatedAthletes } }
        );
      }
    }

    if (isPublished) {
      await Event.findByIdAndUpdate(eventId, {
        $set: { isResultsPublished: true, resultsPublished: true },
      });
    }
  } catch (err) {
    console.warn('syncAthleteMedalInRegistration warning:', err.message);
  }
};

exports.assignResult = async (req, res) => {
  try {
    const {
      eventId,
      categoryId,
      categoryName,
      subCategory,
      teamName,
      playerName,
      position,
      score,
      isPublished,
    } = req.body;

    if (!eventId || !playerName) {
      return res.status(400).json({
        success: false,
        message: 'eventId and playerName are required.',
      });
    }

  const savedResult = await Result.findOneAndUpdate(
      {
        eventId: new mongoose.Types.ObjectId(String(eventId)),
        playerName: playerName.trim(),
        categoryName: categoryName || 'General',
      },
      {
        $set: {
          eventId: new mongoose.Types.ObjectId(String(eventId)),
          categoryId: categoryId ? String(categoryId) : '',
          categoryName: categoryName || 'General',
          subCategory: subCategory || 'Open',
          teamName: teamName || 'Registered Team',
          playerName: playerName.trim(),
          position: position || '1st (Gold 🥇)',
          score: score || '9.85',
          isPublished: Boolean(isPublished),
        },
      },
      { upsert: true, returnDocument: 'after', strict: false }
    );

    await syncAthleteMedalInRegistration(eventId, playerName, position, score, isPublished);

    return res.status(200).json({
      success: true,
      message: 'Result assigned successfully.',
      data: savedResult,
    });
  } catch (error) {
    console.error('assignResult Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

exports.toggleResultPublish = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || id === 'undefined' || !mongoose.Types.ObjectId.isValid(String(id))) {
      return res.status(400).json({ success: false, message: 'Valid Result ID is required.' });
    }

    const existing = await Result.findById(id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Result not found.' });
    }

    existing.isPublished = !existing.isPublished;
    await existing.save();

    await syncAthleteMedalInRegistration(
      existing.eventId,
      existing.playerName,
      existing.position,
      existing.score,
      existing.isPublished
    );

    return res.status(200).json({
      success: true,
      message: 'Result visibility updated.',
      data: existing,
    });
  } catch (error) {
    console.error('toggleResultPublish Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

exports.getPublicResults = async (req, res) => {
  try {
    const results = await Result.find({ isPublished: true })
      .populate('eventId', 'title eventDate eventType')
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      count: results.length,
      data: results,
      results,
    });
  } catch (error) {
    console.error('getPublicResults Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};