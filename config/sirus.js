/**
 * @file Configuration for Sirus API and rate limiting
 * @description Settings for Sirus API rate limiting and axios configuration
 */

module.exports = {
  apiLimiter: {
    minTime: 1000,
    maxConcurrent: 1,
  },

  axios: {
    timeoutMs: 10000,
    maxRetries: 3,
  },

  backoff: {
    baseMs: 2000,
    maxMs: 15000,
  },
};
