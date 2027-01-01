const { body, validationResult } = require('express-validator');
const { normalizeEmail } = require('../utils/email');
const { MIN_PASSWORD_LENGTH, PASSWORD_RULE } = require('../utils/passwordPolicy');

// Handle validation errors
const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req);

  if (!errors.isEmpty()) {
    const formattedErrors = {};

    errors.array().forEach((err) => {
      // Only record first error per field
      const field = err.path || err.param;
      if (!formattedErrors[field]) {
        formattedErrors[field] = err.msg;
      }
    });

    return res.status(400).json({
      success: false,
      message: "Validation failed",
      errors: formattedErrors,
    });
  }

  next();
};


// User registration validation
const validateRegistration = [
  body('email').customSanitizer(normalizeEmail).isEmail().withMessage('Enter a valid email address'),
  body('password').isString().bail().isLength({ min: MIN_PASSWORD_LENGTH }).withMessage(PASSWORD_RULE),
  body('confirm_password').custom((value, { req }) => value === req.body.password).withMessage('Passwords do not match'),
  // body('first_name').notEmpty().trim(),
  // body('last_name').notEmpty().trim(),
  body('role').isIn(['talent', 'account']).withMessage('Only talent and business accounts can register directly; workforce roles require an invitation'),
  // Business sign-up names the company; its organization is created after email verification.
  body('company_name').optional({ values: 'null' }).custom((value, { req }) => req.body.role === 'account' && typeof value === 'string' && value.trim().length >= 2 && value.trim().length <= 200).withMessage('Enter your company name (2 to 200 characters)'),
  body('accept_terms').custom((value) => value === true).withMessage('Accept the Terms and Conditions and Privacy Policy to create an account'),
  body('terms_version').custom((value) => Number(value) === require('../services/terms').TERMS_VERSION).withMessage('Our terms have changed. Reload the page and accept the current version.'),
  handleValidationErrors
];

// User login validation
const validateLogin = [
  body('email').customSanitizer(normalizeEmail).isString().withMessage('Enter a valid email address').bail().isEmail().withMessage('Enter a valid email address'),
  body('password').isString().bail().notEmpty().withMessage('Password is required'),
  handleValidationErrors
];

const validateEmail = [
  body('email').customSanitizer(normalizeEmail).isString().withMessage('Enter a valid email address').bail().isEmail().withMessage('Enter a valid email address'),
  handleValidationErrors,
];

// Job creation validation
const validateJobCreation = [
  body("title").notEmpty().withMessage("Job title is required").trim(),
  body("company").notEmpty().withMessage("Company is required").trim(),
  body("location").notEmpty().withMessage("Location is required").trim(),
  body("description").notEmpty().withMessage("Description is required").trim(),

  body("employment_type")
    .isIn(["full-time", "contract", "part-time"])
    .withMessage("Employment type is invalid"),

  body("openings").optional({ values: "falsy" }).isInt({ min: 1 }).withMessage("Openings must be at least 1"),

  body("experience_level")
    .optional({ values: "falsy" })
    .isIn(["entry", "intermediate", "advanced", "expert"])
    .withMessage("Experience level is invalid"),

  body("skills_required")
    .isArray({ min: 1 })
    .withMessage("At least one skill is required"),

  body("requirements")
    .isArray({ min: 1 })
    .withMessage("At least one requirement is required"),

  body("responsibilities")
    .isArray({ min: 1 })
    .withMessage("At least one responsibility is required"),

  handleValidationErrors,
];


// Application validation
const validateApplication = [
  body('job_id').isUUID(),
  body('talent_id').isUUID(),
  // body('job_title').notEmpty().trim(),
  // body('talent_name').notEmpty().trim(),
  // body('cover_letter').optional().trim(),
  // body('proposed_rate').optional().isNumeric(),
  // body('availability').optional().trim(),
  handleValidationErrors
];

module.exports = {
  validateRegistration,
  validateLogin,
  validateEmail,
  validateJobCreation,
  validateApplication,
  handleValidationErrors
};
