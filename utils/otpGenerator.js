const { randomInt } = require('node:crypto');

const generateOTP = () => {
  return randomInt(100000, 1000000).toString(); // number of figures: 6
};

const generateOTPExpiry = () => {
  return new Date(Date.now() + 10 * 60 * 1000); // 10 minutes from now
};

module.exports = { generateOTP, generateOTPExpiry };