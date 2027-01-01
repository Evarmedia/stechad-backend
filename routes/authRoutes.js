const express = require('express');
/**
 * @swagger
 * tags:
 *   name: Authentication
 *   description: User authentication and account management
 */

const {
  signup,
  login,
  logout,
  sendOtp,
  verifyEmail,
  resetPassword,
  editPassword,
  acceptInvite,
  getMe
} = require('../controllers/authController');
const { authenticate, authenticateIdentity } = require('../middleware/auth');
const { validateRegistration, validateLogin, validateEmail } = require('../middleware/validation');

const codeAttemptLimit = require('../middleware/codeAttemptLimit');
const { signInLimits, codeEmailLimits } = require('../middleware/signInLimits');
const passport = require('passport');

const router = express.Router();
const { refreshLogout, refreshAccessToken, listSessions, deleteSession, clearSessionHistory, logoutAll } = require('../controllers/sessionController');
router.get('/sessions', authenticateIdentity, listSessions);
router.delete('/sessions', authenticateIdentity, clearSessionHistory);
router.delete('/sessions/:sessionId', authenticateIdentity, deleteSession);
router.post('/logout-all', refreshLogout(true), authenticateIdentity, logoutAll);

/**
 * @swagger
 * /auth/refresh-token:
 *   post:
 *     summary: Refresh an active user's session
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [refresh_token]
 *             properties:
 *               refresh_token:
 *                 type: string
 *     responses:
 *       200:
 *         description: New access and refresh tokens in data.token and data.refreshToken
 *       401:
 *         description: Invalid, expired, or inactive session
 */
router.post('/refresh-token', refreshAccessToken);
const { asyncRoute } = require('../utils/http');
const preferences = require('../controllers/preferencesController');
router.get('/preferences', authenticate, asyncRoute(preferences.getPreferences));
router.put('/preferences', authenticate, asyncRoute(preferences.updatePreferences));

/**
 * @swagger
 * /auth/google:
 *   get:
 *     summary: Redirect to Google OAuth for authentication
 *     tags: [Authentication]
 *     description: This route redirects the user to Google's OAuth 2.0 authentication page.
 *     responses:
 *       302:
 *         description: Redirects to Google OAuth page
 *         headers:
 *           Location:
 *             description: Redirect location to Google OAuth
 *             schema:
 *               type: string
 *               example: 'https://accounts.google.com/o/oauth2/auth?scope=profile%20email&response_type=code&client_id=YOUR_GOOGLE_CLIENT_ID&redirect_uri=http://localhost:5000/auth/google/callback'
 *       400:
 *         description: Bad request if there is a problem with the OAuth initiation
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 message:
 *                   type: string
 *                   example: 'Failed to initiate Google OAuth.'
 */
// Redirect to Google OAuth
const oauth = require('../services/authOAuth');
router.get('/google', asyncRoute(async (req, res, next) => {
  const state = await oauth.start(req, res);
  return passport.authenticate('google', { scope: ['profile', 'email'], session: false, prompt: 'select_account', accessType: 'online', state })(req, res, next);
}));
router.post('/oauth/exchange', asyncRoute(async (req, res) => {
  const data = await oauth.exchange(req.body.code, req.body.code_verifier, req);
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data });
}));

/**
 * @swagger
 * /auth/google/callback:
 *   get:
 *     summary: Google OAuth callback after authentication
 *     tags: [Authentication]
 *     description: Validates browser-bound state and redirects with a one-use PKCE-bound exchange code. Tokens are returned only by POST /auth/oauth/exchange.
 *     parameters:
 *       - in: query
 *         name: code
 *         required: true
 *         description: Authorization code received from Google
 *         schema:
 *           type: string
 *           example: '4/0AY0e_g5Vpz7hf2Z58Lw9LlvFw9nlpLoZd1fv-9h-lrhD5T6sQgd3cL_FyZVYHjMKlhS'
 *     responses:
 *       200:
 *         description: Successful authentication and token generation
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: "User logged in successfully"
 *                 data:
 *                   type: object
 *                   properties:
 *                     user:
 *                       $ref: '#/components/schemas/User'
 *                     token:
 *                       type: string
 *                       example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...'
 *       400:
 *         description: Failed authentication or invalid authorization code
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
// Google callback route
const frontendUrl =
  process.env.NODE_ENV === "development"
    ? process.env.FRONTEND_URL
    : process.env.FRONTEND_PROD_URL;

// One transaction: the identity exists only if its talent enrollment (talent flow) succeeded.
async function createGoogleIdentity(profile, businessAccount) {
  const { publicTalentRole, enrollPublicTalent } = require('../modules/hr/enrollment');
  const role = businessAccount ? null : await publicTalentRole();
  if (!businessAccount && !role) throw new Error('Talent system role is not seeded');
  return require('../config/database').transaction(async (transaction) => {
    const user = await require('../models').User.unscoped().create({ ...profile, ...require('../services/terms').acceptance(), is_verified: true, last_login: new Date() }, { transaction });
    if (role) await enrollPublicTalent(user, role, { transaction });
    await require('../utils/audit').recordAudit({ action: 'auth.login', target_type: 'User', target_id: user.user_id, actor: user }, transaction);
    return user;
  });
}

router.get('/google/callback', asyncRoute(async (req, res, next) => {
  req.oauthAttemptId = await oauth.bindCallback(req);
  return passport.authenticate('google', { session: false }, (error, user) => {
    if (error || !user) return res.status(400).json({ success: false, message: 'Google authentication failed' });
    Promise.resolve().then(async () => {
      if (user.newGoogleIdentity) user = await createGoogleIdentity(user.newGoogleIdentity, await oauth.returnPath(req.oauthAttemptId) !== '/google-auth');
      const { code, returnTo } = await oauth.complete(req.oauthAttemptId, user);
      res.clearCookie(oauth.cookieName, { ...oauth.cookieOptions(), maxAge: undefined });
      res.set('Cache-Control', 'no-store');
      return res.redirect(`${frontendUrl || ''}${returnTo}?code=${encodeURIComponent(code)}`);
    }).catch(() => res.status(400).json({ success: false, message: 'Google authentication failed' }));
  })(req, res, next);
}));

/**
 * @swagger
 * /auth/signup:
 *   post:
 *     summary: Register a new user account
 *     tags: [Authentication]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *               - confirm_password
 *               - firsst_name
 *               - last_name
 *               - role
 *               - googleSignIn
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: mosimishak@gmail.com
 *               password:
 *                 type: string
 *                 minLength: 6
 *                 example: password123
 *               confirm_password:
 *                 type: string
 *                 minLength: 6
 *                 example: password123
 *               first_name:
 *                 type: string
 *                 example: Mishak
 *               last_name:
 *                 type: string
 *                 example: Mosimabale
 *               role:
 *                 type: string
 *                 enum: [talent]
 *                 example: talent
 *               googleSignIn:
 *                 type: boolean
 *                 description: Sign up using Google OAuth
 *                 example: false
 *     responses:
 *       201:
 *         description: User registered successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: User registered successfully
 *                 data:
 *                   type: object
 *                   properties:
 *                     user:
 *                       $ref: '#/components/schemas/User'
 *                     token:
 *                       type: string
 *                       example: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...
 *       400:
 *         description: User already exists or validation error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Registration failed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
// Public routes
router.post('/signup', validateRegistration, signup);

/**
 * @swagger
 * /auth/login:
 *   post:
 *     summary: User login for all roles
 *     tags: [Authentication]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: mosimishak@gmail.com
 *               password:
 *                 type: string
 *                 example: password123
 *     responses:
 *       200:
 *         description: Login successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Login successful
 *                 data:
 *                   type: object
 *                   properties:
 *                     user:
 *                       $ref: '#/components/schemas/User'
 *                     token:
 *                       type: string
 *                       example: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...
 *       401:
 *         description: Invalid credentials or account deactivated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Login failed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/login', validateLogin, signInLimits, login);

/**
 * @swagger
 * /auth/send-otp:
 *   post:
 *     summary: Send OTP to user's email for password reset or email verification
 *     tags: [Authentication]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - purpose
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: mosimishak@gmail.com
 *               purpose:
 *                 type: string
 *                 enum: [password_reset, email_verification]
 *                 example: "password_reset"
 *     responses:
 *       200:
 *         description: Accepted. The answer is the same when the email has no account
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: If this email has an account, we've sent it a code
 *       429:
 *         description: Too many codes requested
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Failed to send OTP
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/send-otp', validateEmail, codeEmailLimits, sendOtp);

/**
 * @swagger
 * /auth/verifyEmail:
 *   post:
 *     summary: Verify OTP code for password reset or email verification
 *     tags: [Authentication]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - otp
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: mosimishak@gmail.com
 *               otp:
 *                 type: string
 *                 example: "123456"
 *     responses:
 *       200:
 *         description: OTP verified successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: OTP verified successfully
 *       400:
 *         description: Invalid or expired OTP
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       429:
 *         description: Five wrong codes for this account in 15 minutes (CODE_ATTEMPTS_LIMITED)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: OTP verification failed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/verify-email', validateEmail, codeAttemptLimit, verifyEmail);

/**
 * @swagger
 * /auth/reset-password:
 *   post:
 *     summary: Reset password with verified OTP
 *     tags: [Authentication]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - otp
 *               - new_password
 *               - confirm_password
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: ada@example.com
 *               otp:
 *                 type: string
 *                 example: "123456"
 *               new_password:
 *                 type: string
 *                 minLength: 6
 *                 example: newpassword123
 *               confirm_password:
 *                 type: string
 *                 minLength: 6
 *                 example: newpassword123
 *     responses:
 *       200:
 *         description: Password reset successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Password reset successful
 *       400:
 *         description: Invalid or expired OTP
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       429:
 *         description: Five wrong codes for this account in 15 minutes (CODE_ATTEMPTS_LIMITED)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Password reset failed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/reset-password', validateEmail, codeAttemptLimit, resetPassword);

/**
 * @swagger
 * /auth/edit-password:
 *   post:
 *     summary: Edit password for authenticated users
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - old_password
 *               - new_password
 *               - confirm_password
 *             properties:
 *               old_password:
 *                 type: string
 *                 example: oldpassword123
 *               new_password:
 *                 type: string
 *                 minLength: 8
 *                 example: newpassword123
 *               confirm_password:
 *                 type: string
 *                 minLength: 8
 *                 example: newpassword123
 *     responses:
 *       200:
 *         description: Password updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Password updated successfully
 *       400:
 *         description: Current password is incorrect or validation error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Password update failed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/edit-password', authenticate, editPassword);

/**
 * @swagger
 * /auth/accept-invite/{token}:
 *   post:
 *     summary: Accept an invite and register a new user
 *     tags: [Authentication]
 *     parameters:
 *       - in: path
 *         name: token
 *         schema:
 *           type: string
 *         required: true
 *         description: Invite token
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - new_password
 *               - confirm_password
 *             properties:
 *               new_password:
 *                 type: string
 *                 description: New password
 *                 example: "password123"
 *               confirm_password:
 *                 type: string
 *                 description: Confirm new password
 *                 example: "password123"
 *               first_name:
 *                 type: string
 *                 description: User's first name (optional)
 *                 example: "King Mosi"
 *               last_name:
 *                 type: string
 *                 example: "The third"
 *                 description: User's last name (optional)
 *     responses:
 *       201:
 *         description: Invite accepted successfully. The employee ID reserved by the invitation is copied to the new workforce account.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Invite accepted and user registered successfully, Please Login
 *       400:
 *         description: Invalid or expired invite, or passwords do not match
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 message:
 *                   type: string
 *                   example: Invalid or expired invite
 *       409:
 *         description: The invitation targets a Super Admin account, which must be created by the manual seed command.
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 message:
 *                   type: string
 *                   example: Failed to accept invite
 */
router.post('/accept-invite/:token', (req, res, next) => req.get('Authorization') ? authenticateIdentity(req, res, next) : next(), acceptInvite);

// Protected routes
/**
 * @swagger
 * /auth/logout:
 *   post:
 *     summary: User logout
 *     tags: [Authentication]
 *     responses:
 *       200:
 *         description: Logout successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Logout successful
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Logout failed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/logout', refreshLogout(), authenticate, logout);

/**
 * @swagger
 * /auth/me:
 *   get:
 *     summary: Get current user profile
 *     tags: [Authentication]
 *     responses:
 *       200:
 *         description: User profile retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   $ref: '#/components/schemas/User'
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Failed to get user profile
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/me', authenticate, getMe);

module.exports = router;
