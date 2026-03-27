async function withRetry(fn, { maxAttempts = 3, delayMs = 1000, label = 'operation' } = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === maxAttempts) {
        console.error(`[retry] ${label} failed after ${maxAttempts} attempts:`, err.message);
        throw err;
      }
      console.warn(`[retry] ${label} attempt ${attempt} failed, retrying in ${delayMs * attempt}ms...`);
      await new Promise(r => setTimeout(r, delayMs * attempt));
    }
  }
}

module.exports = { withRetry };
