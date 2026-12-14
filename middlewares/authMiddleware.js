const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Registration = require('../models/Registration');
const { JWT_SECRET } = require('../config/security');

// 1. Authentication Middleware (Bearer token only)
const protect = async (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;

  if (!token) {
    return res.status(401).json({ success: false, message: 'Not authorized, token missing.' });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  } catch (error) {
    return res.status(401).json({ success: false, message: 'Token invalid or session expired.' });
  }

  try {
    // Master admin session (issued only by /auth/admin-login after the secret key check)
    if (decoded.id === 'admin-master' && decoded.role === 'admin') {
      req.user = {
        _id: 'admin-master',
        role: 'admin',
        name: 'Master Admin',
        email: decoded.email || '',
      };
      return next();
    }

    // Every other session: the role ALWAYS comes from the database, never from the token.
    const user = await User.findById(decoded.id).select('-password');
    if (!user) {
      return res.status(401).json({ success: false, message: 'User not found.' });
    }

    req.user = user;
    return next();
  } catch (error) {
    console.error('Auth Middleware Error:', error.message);
    return res.status(401).json({ success: false, message: 'Token invalid or session expired.' });
  }
};

const isAdmin = (user) => Boolean(user) && String(user.role || '').toLowerCase() === 'admin';

// 2. Role Authorization Middleware
const authorize = (...roles) => {
  const allowed = roles.map((r) => String(r).toLowerCase().trim());
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Not authorized, session missing.' });
    }
    const userRole = String(req.user.role || '').toLowerCase().trim();
    if (userRole === 'admin' || allowed.includes(userRole)) {
      return next();
    }
    return res.status(403).json({ success: false, message: 'You are not authorized to access this resource.' });
  };
};

const adminOnly = authorize('admin');

// 3. Registration ownership: the logged-in team head must own the registration
// (admins may access any). Loads it once and stores it on req.registration.
// paramName is read from req.params, or from req.body when { from: 'body' } is given.
const ownsRegistration = (paramName = 'id', { from = 'params' } = {}) => async (req, res, next) => {
  try {
    const source = from === 'body' ? req.body || {} : req.params;
    const id = source[paramName];
    if (!id || !/^[a-f\d]{24}$/i.test(String(id))) {
      return res.status(404).json({ success: false, message: 'Registration not found.' });
    }
    const reg = await Registration.findById(id).select('userId user createdBy teamId').lean();
    if (!reg) {
      return res.status(404).json({ success: false, message: 'Registration not found.' });
    }
    if (isAdmin(req.user)) return next();

    const uid = String(req.user._id);
    const owners = [reg.userId, reg.user, reg.createdBy, reg.teamId && reg.teamId.userId]
      .filter(Boolean)
      .map((o) => String(o._id || o));
    if (!owners.includes(uid)) {
      return res.status(403).json({ success: false, message: 'You are not authorized to access this registration.' });
    }
    return next();
  } catch (error) {
    console.error('Ownership check error:', error.message);
    return res.status(500).json({ success: false, message: 'Server error.' });
  }
};

module.exports = {
  protect,
  authorize,
  adminOnly,
  ownsRegistration,
  isAdmin,
};
