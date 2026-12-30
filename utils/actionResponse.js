// Runs a workforce action and answers in the route's existing shape: errors with a status keep their message, others answer `failure` (or the raw message).
module.exports = (run, { status = 200, message, failure } = {}) => async (req, res) => {
  try {
    const data = await run(req);
    return res.status(status).json({ success: true, ...(message && { message }), data });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, message: error.message, ...(error.code && { code: error.code }), ...(error.detail && { error: error.detail }) });
    return res.status(500).json({ success: false, message: failure || error.message, ...(failure && { error: error.message }) });
  }
};
