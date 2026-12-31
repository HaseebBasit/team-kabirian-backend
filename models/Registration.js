const mongoose = require('mongoose');
const { stripPrivateResultFields } = require('../utils/categoryMatcher');

const categoryVideoEntrySchema = new mongoose.Schema(
  {
    categoryId: { type: mongoose.Schema.Types.Mixed, default: null },
    categoryIndex: { type: Number, default: 0 },
    categoryName: { type: String, default: '' },
    subCategory: { type: String, default: '' },
    videoUrl: { type: String, default: null },
    videoProvider: {
      type: String,
      enum: ['cloudflare_r2', 'youtube', 'cloudinary', null],
      default: null,
    },
    youtubeId: { type: String, default: null },
    videoStatus: { type: String, default: 'pending' },
    submittedAt: { type: Date, default: null },
  },
  { _id: false, strict: false }
);

const registrationSchema = new mongoose.Schema(
  {
    eventId: { type: mongoose.Schema.Types.Mixed, ref: 'Event', required: true },
    teamId: { type: mongoose.Schema.Types.Mixed, ref: 'Team' },
    userId: { type: mongoose.Schema.Types.Mixed, ref: 'User', required: true },

    teamName: { type: String },
    // Set from the organiser's city list (scripts/import-team-cities.js)
    teamCity: { type: String },
    countryCode: { type: String },
    coachName: { type: String },
    coachPhone: { type: String },
    coachEmail: { type: String },
    phone: { type: String },
    email: { type: String },

    // Athletes with complete Category, Division, Belt & Video persistence
    athletes: [
      {
        name: { type: String, required: true },
        gender: { type: String, default: 'Male' },
        age: { type: Number },
        cnic: { type: String },
        cnicOrBForm: { type: String },
        subCategory: { type: String, default: 'white' },
        selectedSubcategory: { type: String },
        division: { type: String, default: 'white' },
        subDivision: { type: String, default: 'white' },
        belt: { type: String, default: 'white' },
        categoryId: { type: mongoose.Schema.Types.Mixed, default: null },
        categoryName: { type: String },
        // Category entries (each object may also store per-category videoUrl, videoProvider, youtubeId, videoStatus, submittedAt)
        selectedCategories: [
          { type: mongoose.Schema.Types.Mixed },
        ],
        categories: [
          { type: mongoose.Schema.Types.Mixed },
        ],
        // Per-category video submissions (independent slot per category entry)
        categoryVideos: [categoryVideoEntrySchema],
        // Legacy root-level video links & storage provider (fallback for single-category records)
        videoUrl: { type: String, default: null },
        videoProvider: {
          type: String,
          enum: ['cloudflare_r2', 'youtube', 'cloudinary', null],
          default: null,
        },
        youtubeId: { type: String, default: null },
        submissionVideoUrl: { type: String, default: '' },
        youtubeUrl: { type: String, default: '' },
        videoStatus: { type: String, default: 'pending' },
        submissionDate: { type: Date },
      },
    ],

    totalAthletes: { type: Number, default: 0 },
    athletesCount: { type: Number, default: 0 },
    categories: [{ type: mongoose.Schema.Types.Mixed }],

    // Payment Details
    paymentOption: { type: String, default: 'full' },
    paymentMethod: { type: String, default: 'Bank Transfer' },
    baseAmount: { type: Number, default: 0 },
    lateFee: { type: Number, default: 0 },
    isLateRegistration: { type: Boolean, default: false },
    totalAmountDue: { type: Number, default: 0 },
    totalAmountPaid: { type: Number, default: 0 },
    remainingBalance: { type: Number, default: 0 },

    // Payment Slips & Proofs
    transactionId: { type: String, default: 'DRAFT' },
    paymentDate: { type: Date, default: Date.now },
    paymentSlipUrl: { type: String, default: '' },
    slipUrl: { type: String, default: '' },
    receiptUrl: { type: String, default: '' },
    proofUrl: { type: String, default: '' },
    paymentProofUrl: { type: String, default: '' },

    // Secondary / Remaining Payment Slips
    remainingSlipUrl: { type: String },
    remainingPaymentSlipUrl: { type: String },
    remainingTransactionId: { type: String },
    remainingPaymentDate: { type: Date },

    // Root-level video fallback
    videoSubmissionUrl: { type: String, default: '' },
    // Individual team override for video submission lock (default: false / locked)
    isVideoUnlocked: { type: Boolean, default: false },

    registrationStatus: {
      type: String,
      default: 'under_review',
    },
    status: { type: String, default: 'under_review' },
    paymentStatus: { type: String, default: 'Pending' },
  },
  {
    timestamps: true,
    strict: false,
  }
);

// Registration documents sent to clients (video upload / payment responses) never carry judge
// notes, and carry a slot's score / medal only once that result is published. Admin screens read
// registrations with .lean(), which skips this transform.
registrationSchema.set('toJSON', {
  transform(_doc, ret) {
    if (Array.isArray(ret.athletes)) ret.athletes = ret.athletes.map((ath) => stripPrivateResultFields(ath));
    return ret;
  },
});

module.exports = mongoose.model('Registration', registrationSchema);
