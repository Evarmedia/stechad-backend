const nodemailer = require("nodemailer");
const fs = require("fs");
const escapeHtml = require("./escapeHtml");

const transporter = nodemailer.createTransport({
  host: "smtp.hostinger.com",
  port: 465,
  secure: true,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS, // Old password changed
  },
  tls: {
    rejectUnauthorized: true,
  },
  debug: true,
  connectionTimeout: 30000, // 30 seconds
});

// Every replacement is escaped here, so callers pass plain text. trustedHtml is for markup the caller built and escaped itself.
// cc, replyTo, fromName and attachments are optional (the work report email sends as "Name via Stechad" with a PDF).
const sendEmail = async ({ to, subject, htmlFilePath, replacements, trustedHtml = {}, cc, replyTo, fromName, attachments }) => {
  try {
    // One pass, so a placeholder typed into a value is never filled in.
    const html = fs.readFileSync(htmlFilePath, "utf8").replace(/{{(\w+)}}/g, (placeholder, key) =>
      Object.hasOwn(trustedHtml, key) ? trustedHtml[key] : Object.hasOwn(replacements, key) ? escapeHtml(replacements[key]) : placeholder);

    await transporter.sendMail({
      from: fromName ? { name: fromName, address: "no_reply@stechad.com" } : "no_reply@stechad.com",
      to,
      ...(cc?.length ? { cc } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(attachments ? { attachments } : {}),
      subject,
      html,
    });
    console.log("Email sent successfully!");
  } catch (error) {
    console.error("Error sending email:", error);
    throw error;
  }
};

module.exports = sendEmail;
