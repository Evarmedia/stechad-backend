// Shared input handling for tasks that read one uploaded file (CVs, receipts): the file must really
// be the PDF or image it claims to be, and the form's option lists arrive as one JSON text field.
const invalid = (message) => Object.assign(new Error(message), { status: 400, code: 'VALIDATION_ERROR' });
// Each type's first bytes, so a renamed file is refused before it costs a request.
const SIGNATURES = {
  'application/pdf': (b) => b.subarray(0, 5).toString('latin1') === '%PDF-',
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
};
const NAMES = { 'application/pdf': 'PDF', 'image/jpeg': 'JPG', 'image/png': 'PNG', 'image/webp': 'WebP' };

// A multer file as the gateway's { mime_type, data }; `types` are the accepted MIME types.
function documentFrom(file, types) {
  if (!file?.buffer?.length) throw invalid('Choose a file first.');
  const allowed = types.map((type) => NAMES[type]).join(', ').replace(/, ([^,]*)$/, ' or $1');
  if (!types.includes(file.mimetype) || !SIGNATURES[file.mimetype](file.buffer)) throw invalid(`AI can read a ${allowed} file. Choose one of those.`);
  return { mime_type: file.mimetype, data: file.buffer.toString('base64') };
}

// `options` is a JSON object of string lists; each named list is trimmed, de-duplicated and bounded.
function optionsFrom(text, keys) {
  let parsed = {};
  if (text !== undefined && text !== '') {
    try { parsed = JSON.parse(text); } catch { throw invalid('options must be JSON'); }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('options must be a JSON object');
  return Object.fromEntries(keys.map((key) => {
    const value = parsed[key] ?? [];
    if (!Array.isArray(value) || value.length > 200 || value.some((item) => typeof item !== 'string' || item.length > 100)) throw invalid(`${key} must be a list of up to 200 short texts`);
    return [key, [...new Set(value.map((item) => item.trim()).filter(Boolean))]];
  }));
}

// The answer's items that match an allowed option, as the option is written; each once.
function pick(items, options) {
  const byLower = new Map(options.map((option) => [option.toLowerCase(), option]));
  return [...new Set(items.map((item) => byLower.get(String(item).trim().toLowerCase())).filter(Boolean))];
}

// Runs multer for one field and answers its errors (too big, wrong field or type) as a 400.
const singleFile = (field) => (req, res, next) => require('../../middleware/upload').upload.single(field)(req, res, (error) => {
  if (!error) return next();
  const message = error.code === 'LIMIT_FILE_SIZE' ? 'The file must be 2 MB or smaller.' : error.message;
  res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message });
});

// The route handler for a document task: `read` gets the caller, their organization, the file and the form.
const documentRoute = (read, label) => async (req, res) => {
  try { res.json({ success: true, data: await read({ organizationId: req.tenant?.organizationId, userId: req.identity.user_id, file: req.file, body: req.body }) }); }
  catch (error) {
    if (!error.status) console.error(`${label} failed:`, error.name, error.message);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'The file could not be read. Try again.', code: error.code, retry_at: error.retry_at });
  }
};

module.exports = { SIGNATURES, invalid, documentFrom, optionsFrom, pick, singleFile, documentRoute };
