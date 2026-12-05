const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { sendPasswordResetEmail } = require('../utils/emailService');
const User = require('../models/User');
const { protect } = require('../middlewares/authMiddleware');
const { JWT_SECRET, ADMIN_SECRET_KEY, USER_TOKEN_TTL, ADMIN_TOKEN_TTL, safeEqual } = require('../config/security');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const isStr = (v) => typeof v === 'string';

// ==========================================
// 1. TEAM HEAD / USER REGISTRATION
// @route POST /api/v1/auth/register
// ==========================================
router.post('/register', async (req, res) => {
  try {
    // NOTE: `role` is intentionally NOT read from the request body. Every self-registered
    // account is a team head; admins can only be created server-side.
    const { name, teamName, email, phone, password } = req.body || {};

    if (!isStr(name) || !isStr(email) || !isStr(password) || !name.trim() || !email.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Name, email, and password are required fields.',
      });
    }
    if ((teamName !== undefined && !isStr(teamName)) || (phone !== undefined && !isStr(phone))) {
      return res.status(400).json({ success: false, message: 'Invalid input.' });
    }
    if (name.length > 100 || email.length > 254 || (teamName || '').length > 120 || (phone || '').length > 30) {
      return res.status(400).json({ success: false, message: 'One or more fields are too long.' });
    }
    if (!EMAIL_RE.test(email.trim())) {
      return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ success: false, message: 'Password must be between 8 and 128 characters.' });
    }

    const cleanEmail = email.toLowerCase().trim();

    // Check if user already exists
    const existingUser = await User.findOne({ email: cleanEmail });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: 'An account with this email address already exists.',
      });
    }

    // Pass plain password directly — User.js pre('save') hook will hash it ONCE
    const user = await User.create({
      name: name.trim(),
      fullName: name.trim(),
      teamName: teamName ? teamName.trim() : '',
      email: cleanEmail,
      phone: phone ? phone.trim() : '',
      password: password,
      role: 'team_head',
    });

    // Generate JWT Token
    const token = jwt.sign(
      { id: user._id },
      JWT_SECRET,
      { expiresIn: USER_TOKEN_TTL, algorithm: 'HS256' }
    );

    return res.status(201).json({
      success: true,
      message: 'Account registered successfully!',
      token,
      user: {
        id: user._id,
        name: user.name,
        teamName: user.teamName,
        email: user.email,
        phone: user.phone,
        role: user.role,
      },
    });
  } catch (error) {
    console.error('Registration Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error occurred during registration.',
    });
  }
});

// ==========================================
// 2. TEAM HEAD / USER LOGIN
// @route POST /api/v1/auth/login
// ==========================================
router.post('/login', async (req, res) => {
  try {
    const { email, phone, identifier, password } = req.body || {};
    const rawId = identifier || email || phone || '';

    if (!isStr(rawId) || !isStr(password)) {
      return res.status(400).json({ success: false, message: 'Please provide email or phone number and password.' });
    }
    const loginIdentifier = rawId.trim().slice(0, 254);

    if (!loginIdentifier || !password) {
      return res.status(400).json({
        success: false,
        message: 'Please provide email or phone number and password.',
      });
    }


    const rawInput = loginIdentifier.trim();
    const cleanEmail = rawInput.toLowerCase();
    const cleanDigits = rawInput.replace(/\D/g, '');

    const orConditions = [
      { email: cleanEmail },
      { phone: rawInput },
      { phoneNumber: rawInput },
      { contactPhone: rawInput },
    ];

    if (cleanDigits.length >= 7) {
      const variants = new Set([cleanDigits, rawInput]);

      let core10 = '';
      if (cleanDigits.startsWith('92') && cleanDigits.length >= 11) {
        core10 = cleanDigits.slice(2);
      } else if (cleanDigits.startsWith('0') && cleanDigits.length >= 10) {
        core10 = cleanDigits.slice(1);
      } else if (cleanDigits.length === 10) {
        core10 = cleanDigits;
      }

      if (core10) {
        variants.add(core10);
        variants.add('0' + core10);
        variants.add('92' + core10);
        variants.add('+92' + core10);
        variants.add('+92 ' + core10);
        if (core10.length === 10) {
          variants.add(`0${core10.slice(0, 3)}-${core10.slice(3)}`);
          variants.add(`0${core10.slice(0, 3)} ${core10.slice(3)}`);
          variants.add(`+92-${core10.slice(0, 3)}-${core10.slice(3)}`);
          variants.add(`+92 ${core10.slice(0, 3)} ${core10.slice(3)}`);
        }
      }

      for (const v of variants) {
        orConditions.push({ phone: v });
        orConditions.push({ phoneNumber: v });
        orConditions.push({ contactPhone: v });
      }

      const numVal = Number(cleanDigits);
      if (!isNaN(numVal)) {
        orConditions.push({ phone: numVal });
        orConditions.push({ phoneNumber: numVal });
      }
      if (core10) {
        const coreNum = Number(core10);
        if (!isNaN(coreNum)) {
          orConditions.push({ phone: coreNum });
          orConditions.push({ phoneNumber: coreNum });
        }
      }

      const core9 = cleanDigits.slice(-9);
      if (core9.length === 9) {
        const looseRegex = new RegExp(core9.split('').join('\\D*'), 'i');
        orConditions.push({ phone: looseRegex });
        orConditions.push({ phoneNumber: looseRegex });
        orConditions.push({ contactPhone: looseRegex });
      }
    }

    // Fetch user with password field included
    const user = await User.findOne({ $or: orConditions }).select('+password');

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email/phone or password.',
      });
    }

    // Verify Password
    let isMatch = false;
    if (typeof user.matchPassword === 'function') {
      isMatch = await user.matchPassword(password);
    } else {
      const bcrypt = require('bcryptjs');
      isMatch = await bcrypt.compare(password, user.password);
    }

    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email/phone or password.',
      });
    }


    // Generate Token
    const token = jwt.sign(
      { id: user._id },
      JWT_SECRET,
      { expiresIn: USER_TOKEN_TTL, algorithm: 'HS256' }
    );

    return res.status(200).json({
      success: true,
      message: 'Login successful!',
      token,
      user: {
        id: user._id,
        name: user.name || user.fullName,
        teamName: user.teamName,
        email: user.email,
        phone: user.phone,
        role: user.role,
      },
    });
  } catch (error) {
    console.error('Login Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error occurred during login.',
    });
  }
});

// ==========================================
// 3. MASTER ADMIN LOGIN (Untouched & Safe)
// @route POST /api/v1/auth/admin-login
// ==========================================
router.post('/admin-login', async (req, res) => {
  try {
    const { secretKey } = req.body || {};

    if (!ADMIN_SECRET_KEY) {
      return res.status(503).json({ success: false, message: 'Admin login is not configured.' });
    }
    const cleanInputKey = isStr(secretKey) ? secretKey.trim() : '';

    if (!cleanInputKey) {
      return res.status(400).json({
        success: false,
        message: 'Admin Secret Key is required.',
      });
    }

    if (!safeEqual(cleanInputKey, ADMIN_SECRET_KEY)) {
      return res.status(403).json({
        success: false,
        message: 'Access Denied: Invalid Admin Secret Key.',
      });
    }

    const token = jwt.sign(
      { id: 'admin-master', role: 'admin' },
      JWT_SECRET,
      { expiresIn: ADMIN_TOKEN_TTL, algorithm: 'HS256' }
    );

    return res.status(200).json({
      success: true,
      message: 'Master authentication successful!',
      token,
      user: { name: 'Admin', role: 'admin' },
    });
  } catch (error) {
    console.error('Admin Login Error:', error);
    return res.status(500).json({ success: false, message: 'Server error.' });
  }
});
// GET /api/v1/auth/me
// ==========================================
// PASSWORD RESET
// @route POST /api/v1/auth/forgot-password  { email }
// @route POST /api/v1/auth/reset-password   { token, password }
// ==========================================
const SITE_URL = (process.env.SITE_URL || 'https://www.tkdloverspak.com').replace(/\/$/, '');
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

router.post('/forgot-password', async (req, res) => {
  // Always the same response, whether or not the account exists (no account enumeration).
  const generic = { success: true, message: 'If an account exists for that email, a reset link has been sent.' };
  try {
    const { email } = req.body || {};
    if (!isStr(email) || !EMAIL_RE.test(email.trim())) {
      return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
    }
    const user = await User.findOne({ email: email.trim().toLowerCase() });
    if (!user) return res.status(200).json(generic);

    const rawToken = crypto.randomBytes(32).toString('hex');
    user.passwordResetTokenHash = hashToken(rawToken);
    user.passwordResetExpires = new Date(Date.now() + 30 * 60 * 1000);
    await user.save({ validateBeforeSave: false });

    try {
      await sendPasswordResetEmail({
        to: user.email,
        name: user.name || user.fullName,
        resetUrl: `${SITE_URL}/reset-password?token=${rawToken}`,
      });
    } catch (mailError) {
      console.error('Password reset email failed:', mailError.message);
    }
    return res.status(200).json(generic);
  } catch (error) {
    console.error('Forgot Password Error:', error);
    return res.status(200).json(generic);
  }
});

router.post('/reset-password', async (req, res) => {
  try {
    const { token, password } = req.body || {};
    if (!isStr(token) || !/^[a-f\d]{64}$/i.test(token)) {
      return res.status(400).json({ success: false, message: 'This reset link is invalid or has expired.' });
    }
    if (!isStr(password) || password.length < 8 || password.length > 128) {
      return res.status(400).json({ success: false, message: 'Password must be between 8 and 128 characters.' });
    }
    const user = await User.findOne({
      passwordResetTokenHash: hashToken(token),
      passwordResetExpires: { $gt: new Date() },
    }).select('+passwordResetTokenHash +passwordResetExpires');
    if (!user) {
      return res.status(400).json({ success: false, message: 'This reset link is invalid or has expired.' });
    }
    user.password = password; // hashed by the pre-save hook
    user.passwordResetTokenHash = undefined;
    user.passwordResetExpires = undefined;
    await user.save();
    return res.status(200).json({ success: true, message: 'Your password has been reset. You can now log in.' });
  } catch (error) {
    console.error('Reset Password Error:', error);
    return res.status(500).json({ success: false, message: 'Server error.' });
  }
});

router.get('/me', protect, async (req, res) => {
  try {
    return res.status(200).json({
      success: true,
      data: req.user
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Server error.' });
  }
});

module.exports = router;