const cloudinary = require('cloudinary').v2;

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

exports.getUploadSignature = (req, res) => {
  try {
    const { uploadType = 'Payment' } = req.body || {};
    const timestamp = Math.round(new Date().getTime() / 1000);

    // Team heads may only upload payment slips; covers / rule books are admin-only.
    const folders = {
      Payment: 'kabirians/payments',
      Video: 'kabirians/videos',
      Cover: 'kabirians/covers',
      RuleBook: 'kabirians/rulebooks',
      CoachPhoto: 'kabirians/coaches',
    };
    const adminOnlyTypes = ['Cover', 'RuleBook', 'Video', 'CoachPhoto'];
    const isAdminUser = String(req.user?.role || '').toLowerCase() === 'admin';

    if (!folders[uploadType]) {
      return res.status(400).json({ success: false, message: 'Invalid upload type.' });
    }
    if (adminOnlyTypes.includes(uploadType) && !isAdminUser) {
      return res.status(403).json({ success: false, message: 'You are not allowed to upload this file type.' });
    }
    const folder = folders[uploadType];

    const paramsToSign = {
      folder,
      timestamp,
    };

    const signature = cloudinary.utils.api_sign_request(
      paramsToSign,
      process.env.CLOUDINARY_API_SECRET
    );

    return res.status(200).json({
      success: true,
      data: {
        signature,
        timestamp,
        apiKey: process.env.CLOUDINARY_API_KEY,
        cloudName: process.env.CLOUDINARY_CLOUD_NAME,
        folder,
      },
    });
  } catch (error) {
    console.error('Signature Error:', error);
    return res.status(500).json({ success: false, message: 'Could not prepare the upload.' });
  }
};