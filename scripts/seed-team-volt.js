/**
 * Safe, idempotent seed script to add 3 NEW approved athletes (video pending)
 * in a new approved registration batch for Volt Taekwondo under the live event.
 *
 * Usage:
 *   node scripts/seed-team-volt.js --dry-run   # Preview only (no DB writes)
 *   node scripts/seed-team-volt.js             # Live insert/upsert
 *
 * Guarantees:
 *   - Does NOT trigger any email, SMS, WhatsApp, or Notification side effects.
 *   - Allows duplicate CNIC/B-Form numbers (all 3 intentionally share 36102-5444330-7).
 *   - Deduplicates strictly by (clubName + athleteName) within the target event.
 *   - Populates categories, selectedCategories, categoryVideos, and root athlete fields
 *     so all 3 appear immediately in Admin Video Review and Results / Pool tabs.
 */
const dns = require('dns');
const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: path.join(__dirname, '../.env') });

const mongoose = require('mongoose');
const Event = require('../models/Event');
const Category = require('../models/Category');
const User = require('../models/User');
const Registration = require('../models/Registration');

const isDryRun = process.argv.includes('--dry-run');

const SHARED_CNIC = '36102-5444330-7';
const BATCH_TRANSACTION_ID = 'ADMIN-SEED-VOLT-20261227';
const PREFERRED_TEAM_MATCH = /^volt\s+taekwondo$/i;
const FALLBACK_TEAM_MATCH = /volt/i;

const ATHLETE_SPECS = [
  {
    name: 'Muhammad Saad',
    gender: 'Male',
    cnic: SHARED_CNIC,
    slots: [
      { categoryPattern: /^speed\s*kicking\s*\(male\)$/i, subPattern: /^under\s*10$/i, fallbackSub: 'Under 10' },
      { categoryPattern: /^speed\s*punching\s*\(male\)$/i, subPattern: /^under\s*10$/i, fallbackSub: 'Under 10' },
    ],
  },
  {
    name: 'Farukh',
    gender: 'Male',
    cnic: SHARED_CNIC,
    slots: [
      { categoryPattern: /^parents?\s*performance$/i, subPattern: /open/i, fallbackSub: 'Open Division' },
    ],
  },
  {
    name: 'Essa',
    gender: 'Male',
    cnic: SHARED_CNIC,
    slots: [
      { categoryPattern: /^breaking\s*\(male\)$/i, subPattern: /^under\s*5$/i, fallbackSub: 'Under5' },
    ],
  },
];

function resolveConnectUri(rawUri) {
  return new Promise((resolve) => {
    if (!rawUri || !rawUri.startsWith('mongodb+srv://')) return resolve(rawUri);
    try {
      const parsed = new URL(rawUri);
      dns.resolveSrv(`_mongodb._tcp.${parsed.hostname}`, (err, records) => {
        if (err || !Array.isArray(records) || records.length === 0) return resolve(rawUri);
        const hosts = records.map((r) => `${r.name}:${r.port}`).join(',');
        const params = new URLSearchParams(parsed.search);
        params.set('tls', 'true');
        if (!params.has('authSource')) params.set('authSource', 'admin');
        resolve(`mongodb://${parsed.username}:${parsed.password}@${hosts}${parsed.pathname}?${params.toString()}`);
      });
    } catch (e) {
      resolve(rawUri);
    }
  });
}

function normKey(val) {
  return String(val || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function getCategorySubList(cat) {
  const raw = cat?.subcategories ?? cat?.subCategories ?? cat?.divisions ?? [];
  if (Array.isArray(raw)) {
    return raw
      .map((s) => (typeof s === 'string' ? s.trim() : String(s?.name || s?.title || '').trim()))
      .filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

async function resolveActiveEvent() {
  const liveMatch = await Event.findOne({
    title: /4th\s+online\s+international/i,
    status: 'live',
  }).lean();
  if (liveMatch) return liveMatch;

  const titleMatch = await Event.findOne({ title: /4th\s+online\s+international/i }).lean();
  if (titleMatch) return titleMatch;

  return Event.findOne({ status: 'live' }).sort({ eventDate: -1 }).lean();
}

async function resolveVoltAccount(eventId) {
  // Prefer the exact "Volt Taekwondo" registration under this event (Pakistan team)
  const exactReg = await Registration.findOne({
    eventId,
    teamName: PREFERRED_TEAM_MATCH,
    transactionId: { $ne: BATCH_TRANSACTION_ID },
  }).lean();

  if (exactReg) {
    const user = exactReg.userId ? await User.findById(exactReg.userId).lean() : null;
    return {
      userId: exactReg.userId,
      teamName: exactReg.teamName || 'Volt Taekwondo',
      coachName: exactReg.coachName || user?.name || user?.fullName || 'Coach',
      coachPhone: exactReg.coachPhone || exactReg.phone || user?.phone || '',
      coachEmail: exactReg.coachEmail || exactReg.email || user?.email || '',
    };
  }

  const user =
    (await User.findOne({ teamName: PREFERRED_TEAM_MATCH }).lean()) ||
    (await User.findOne({ teamName: FALLBACK_TEAM_MATCH }).lean());
  if (!user) {
    throw new Error('Could not find existing Volt Taekwondo user account.');
  }
  return {
    userId: user._id,
    teamName: user.teamName || 'Volt Taekwondo',
    coachName: user.name || user.fullName || 'Coach',
    coachPhone: user.phone || '',
    coachEmail: user.email || '',
  };
}

function buildCategoryEntry(cat, subCategory) {
  const catId = String(cat._id);
  const catName = String(cat.name || '').trim();
  const fee = Number(cat.fee ?? cat.baseFee ?? cat.entryFee ?? cat.price ?? 0);
  const lateFee = Number(cat.lateFee ?? 0);

  return {
    categoryId: catId,
    _id: catId,
    id: catId,
    categoryName: catName,
    name: catName,
    subCategory,
    selectedSubcategory: subCategory,
    division: subCategory,
    fee,
    lateFee,
    videoUrl: '',
    videoProvider: null,
    youtubeId: null,
    videoStatus: 'pending',
    submittedAt: null,
  };
}

function buildAthleteDoc(spec, eventCategories) {
  const resolvedSlots = spec.slots.map((slot) => {
    const cat = eventCategories.find((c) => slot.categoryPattern.test(String(c.name || '').trim()));
    if (!cat) {
      throw new Error(
        `Category matching ${slot.categoryPattern} not found for athlete "${spec.name}".`
      );
    }
    const subs = getCategorySubList(cat);
    const matchedSub =
      subs.find((s) => slot.subPattern.test(s)) ||
      (subs.length === 1 ? subs[0] : slot.fallbackSub);

    return { cat, subCategory: matchedSub, entry: buildCategoryEntry(cat, matchedSub) };
  });

  const primary = resolvedSlots[0];
  const categoryEntries = resolvedSlots.map((s) => s.entry);
  const categoryVideos = resolvedSlots.map((s, idx) => ({
    categoryId: String(s.cat._id),
    categoryIndex: idx,
    categoryName: String(s.cat.name || '').trim(),
    subCategory: s.subCategory,
    videoUrl: '',
    videoProvider: null,
    youtubeId: null,
    videoStatus: 'pending',
    submittedAt: null,
  }));

  const athleteDoc = {
    name: spec.name,
    gender: spec.gender,
    cnic: spec.cnic,
    cnicOrBForm: spec.cnic,
    categoryId: String(primary.cat._id),
    categoryName: String(primary.cat.name || '').trim(),
    subCategory: primary.subCategory,
    selectedSubcategory: primary.subCategory,
    division: primary.subCategory,
    subDivision: primary.subCategory,
    belt: primary.subCategory,
    selectedCategories: categoryEntries,
    categories: categoryEntries.map((c) => ({ ...c })),
    categoryVideos,
    videoUrl: '',
    videoProvider: null,
    youtubeId: null,
    submissionVideoUrl: '',
    youtubeUrl: '',
    videoStatus: 'pending',
  };

  const totalFee = categoryEntries.reduce((sum, c) => sum + (Number(c.fee) || 0), 0);
  return { athleteDoc, totalFee, resolvedSlots };
}

async function run() {
  const rawUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!rawUri) {
    throw new Error('MONGO_URI / MONGODB_URI is not defined in backend-cloned/.env');
  }

  console.log(`Connecting to MongoDB... (${isDryRun ? 'DRY RUN' : 'LIVE SEED'})`);
  const uri = await resolveConnectUri(rawUri);
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });
  console.log(`Connected to DB: ${mongoose.connection.name}`);

  const event = await resolveActiveEvent();
  if (!event) {
    throw new Error('No active event found.');
  }
  console.log(`\nResolved Event: "${event.title}" (_id: ${event._id}, status: ${event.status})`);

  const eventCategories = await Category.find({
    $or: [{ eventId: event._id }, { eventId: String(event._id) }],
  }).lean();
  console.log(`Loaded ${eventCategories.length} categories for this event.`);

  const volt = await resolveVoltAccount(event._id);
  console.log(
    `Resolved Club: "${volt.teamName}" (userId: ${volt.userId}, coach: ${volt.coachName}, email: ${volt.coachEmail})`
  );

  // Deduplicate strictly by (clubName + athleteName) within this event.
  // Duplicate CNICs are intentionally allowed.
  const existingClubRegs = await Registration.find({
    $or: [{ eventId: event._id }, { eventId: String(event._id) }],
    teamName: new RegExp(`^${volt.teamName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
  })
    .select('_id teamName transactionId athletes.name')
    .lean();

  const existingKeys = new Set();
  for (const reg of existingClubRegs) {
    const clubKey = normKey(reg.teamName);
    for (const ath of reg.athletes || []) {
      existingKeys.add(`${clubKey}::${normKey(ath?.name)}`);
    }
  }

  console.log(`\nExisting "${volt.teamName}" registrations on this event: ${existingClubRegs.length}`);
  console.log(`Existing unique (clubName + athleteName) entries tracked: ${existingKeys.size}`);

  const toInsert = [];
  let totalBatchFee = 0;

  console.log('\n--- Resolving Requested Athletes ---');
  for (const spec of ATHLETE_SPECS) {
    const dedupeKey = `${normKey(volt.teamName)}::${normKey(spec.name)}`;
    const built = buildAthleteDoc(spec, eventCategories);
    const slotSummary = built.resolvedSlots
      .map((s) => `${s.cat.name} [${s.subCategory}] (_id: ${s.cat._id}, fee: ${s.entry.fee})`)
      .join(' + ');

    if (existingKeys.has(dedupeKey)) {
      console.log(`  [SKIP - ALREADY EXISTS] (${volt.teamName} + ${spec.name}) -> ${slotSummary}`);
      continue;
    }

    console.log(`  [TO INSERT] ${spec.name} (CNIC: ${spec.cnic}) -> ${slotSummary}`);
    toInsert.push(built.athleteDoc);
    totalBatchFee += built.totalFee;
    existingKeys.add(dedupeKey);
  }

  if (toInsert.length === 0) {
    console.log('\n--- Summary ---');
    console.log(`Mode: ${isDryRun ? 'DRY RUN' : 'LIVE'}`);
    console.log('New athletes to insert: 0 (idempotent - all 3 already exist for this club).');
    await mongoose.disconnect();
    return;
  }

  const existingSeedBatch = await Registration.findOne({
    eventId: event._id,
    teamName: volt.teamName,
    transactionId: BATCH_TRANSACTION_ID,
  });

  if (existingSeedBatch) {
    const newTotalBase = (Number(existingSeedBatch.baseAmount) || 0) + totalBatchFee;
    console.log(`\nTarget Action: APPEND ${toInsert.length} athlete(s) to existing seed batch ${existingSeedBatch._id}`);
    console.log('Athletes payload:', JSON.stringify(toInsert, null, 2));

    if (isDryRun) {
      console.log('\n[DRY RUN] No changes written to MongoDB.');
    } else {
      existingSeedBatch.athletes.push(...toInsert);
      existingSeedBatch.totalAthletes = existingSeedBatch.athletes.length;
      existingSeedBatch.athletesCount = existingSeedBatch.athletes.length;
      existingSeedBatch.baseAmount = newTotalBase;
      existingSeedBatch.totalAmountDue = newTotalBase;
      existingSeedBatch.totalAmountPaid = newTotalBase;
      existingSeedBatch.remainingBalance = 0;
      existingSeedBatch.markModified('athletes');
      await existingSeedBatch.save();
      console.log(`\n[SAVED] Updated batch ${existingSeedBatch._id} (${existingSeedBatch.athletes.length} athletes total).`);
    }
  } else {
    const newRegDoc = {
      eventId: event._id,
      userId: volt.userId,
      teamName: volt.teamName,
      coachName: volt.coachName,
      coachPhone: volt.coachPhone,
      coachEmail: volt.coachEmail,
      phone: volt.coachPhone,
      email: volt.coachEmail,
      athletes: toInsert,
      totalAthletes: toInsert.length,
      athletesCount: toInsert.length,
      categories: [],
      paymentOption: 'full',
      paymentMethod: 'Manual Admin Entry',
      baseAmount: totalBatchFee,
      lateFee: 0,
      isLateRegistration: false,
      totalAmountDue: totalBatchFee,
      totalAmountPaid: totalBatchFee,
      remainingBalance: 0,
      transactionId: BATCH_TRANSACTION_ID,
      paymentDate: new Date(),
      paymentSlipUrl: '',
      slipUrl: '',
      receiptUrl: '',
      proofUrl: '',
      paymentProofUrl: '',
      videoSubmissionUrl: '',
      isVideoUnlocked: false,
      registrationStatus: 'approved',
      status: 'approved',
      paymentStatus: 'Paid',
    };

    console.log('\nTarget Action: CREATE NEW approved Registration batch');
    console.log('Document structure:', JSON.stringify(newRegDoc, null, 2));

    if (isDryRun) {
      console.log('\n[DRY RUN] No changes written to MongoDB.');
    } else {
      const created = await Registration.create(newRegDoc);
      console.log(`\n[CREATED] New approved Registration _id: ${created._id} (${created.athletes.length} athletes).`);
    }
  }

  console.log('\n--- Summary ---');
  console.log(`Mode: ${isDryRun ? 'DRY RUN (no changes written)' : 'LIVE'}`);
  console.log(`New athletes ${isDryRun ? 'planned' : 'inserted'}: ${toInsert.length}`);
  console.log('External notifications sent: 0');

  await mongoose.disconnect();
}

run().catch((err) => {
  console.error('Seed script failed:', err);
  process.exit(1);
});
