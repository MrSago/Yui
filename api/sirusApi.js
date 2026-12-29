const fs = require("node:fs/promises");
const path = require("node:path");

const axios = require("axios");
const bottleneck = require("bottleneck");
const { CookieJar } = require("tough-cookie");

const { sirus: config } = require("../config/index.js");
const logger = require("../logger.js").child({ module: "api/sirusApi" });

// Realm names mapping
const REALM_NAMES = {
  9: "Scourge x2",
  22: "Neverest x3",
  42: "Soulseeker x1",
  57: "Sirus x5",
};

// Realm rates mapping
const REALM_RATE = {
  9: "x2",
  22: "x3",
  42: "x1",
  57: "x5",
};

// API URLs
const CHANGELOG_API_URL = "https://sirus.su/api/statistic/changelog";
const COOKIE_REFRESH_API_URL = "https://sirus.su/api/v2/data";
const API_BASE_URL = "https://sirus.su/api/base";
const LATEST_FIGHTS_API = "progression/pve/latest-boss-kills";
const BOSS_KILL_API = "details/bossfight";

// Public URLs
const ITEM_URL = "https://sirus.su/base/item";
const GUILDS_URL = "https://sirus.su/base/guilds";
const PVE_PROGRESS_URL = "https://sirus.su/base/pve-progression/boss-kill";
const CHANGELOG_URL = "https://sirus.su/statistic/changelog";

// Default headers for requests
const DEFAULT_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9,ru;q=0.8",
  "Accept-Encoding": "gzip, deflate, br, zstd",
  "Sec-GPC": 1,
  Connection: "keep-alive",
  "Upgrade-Insecure-Requests": "1",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Sec-Fetch-User": "?1",
  Priority: "u=0, i",
  TE: "trailers",
};

const CACHE_TTL_MS = 1000 * 60;
const COOKIE_REFRESH_INTERVAL_MS = 1000 * 60 * 60 * 12;
const responseCache = new Map();

const apiLimiter = new bottleneck({
  minTime: config.apiLimiter.minTime,
  maxConcurrent: config.apiLimiter.maxConcurrent,
});

const COOKIE_FILE = path.resolve("/app/data/sirus_cookie.txt");

let cookieJar = new CookieJar();

let cookieInitPromise;
let cookieRefreshPromise;
let cookieRefreshTimer;
let saveQueue = Promise.resolve();

async function initCookies() {
  try {
    const raw = await fs.readFile(COOKIE_FILE, "utf8");

    try {
      cookieJar = CookieJar.deserializeSync(JSON.parse(raw));
    } catch {
      for (const part of raw.trim().split(";")) {
        const separator = part.indexOf("=");

        if (separator === -1) continue;

        const name = part.slice(0, separator).trim();
        const value = part.slice(separator + 1).trim();

        if (!name) continue;

        await cookieJar.setCookie(
          `${name}=${value}; Path=/`,
          "https://sirus.su",
        );
      }

      await saveCookies();
    }

    logger.info("Sirus cookies loaded");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;

    logger.warn("Sirus cookie file not found");
  }
}

function ensureCookiesInitialized() {
  if (!cookieInitPromise) {
    cookieInitPromise = initCookies().then(() => {
      scheduleNextCookieRefresh(0);
    });
  }

  return cookieInitPromise;
}

/**
 * Schedules the next proactive cookie refresh
 * @param {number} delayMs - Delay before refreshing
 */
function scheduleNextCookieRefresh(delayMs) {
  if (cookieRefreshTimer) return;

  cookieRefreshTimer = setTimeout(async () => {
    cookieRefreshTimer = null;

    try {
      await refreshCookies();
    } finally {
      scheduleNextCookieRefresh(COOKIE_REFRESH_INTERVAL_MS);
    }
  }, delayMs);

  if (typeof cookieRefreshTimer.unref === "function") {
    cookieRefreshTimer.unref();
  }
}

/**
 * Applies Set-Cookie headers to the cookie jar
 * @param {string} url - Request URL
 * @param {string|string[]|undefined} setCookieHeaders - Set-Cookie header(s)
 * @returns {Promise<number>} Number of applied cookies
 */
async function applySetCookieHeaders(url, setCookieHeaders) {
  if (!setCookieHeaders) return 0;

  const headers = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : [setCookieHeaders];
  let applied = 0;

  for (const setCookie of headers) {
    try {
      await cookieJar.setCookie(setCookie, url);
      applied += 1;
    } catch (error) {
      logger.warn(
        { err: error, url },
        "Failed to apply Sirus Set-Cookie header",
      );
    }
  }

  return applied;
}

async function saveCookies() {
  saveQueue = saveQueue
    .catch(() => {})
    .then(async () => {
      const serialized = JSON.stringify(cookieJar.serializeSync(), null, 2);

      const tempFile = `${COOKIE_FILE}.tmp`;

      await fs.writeFile(tempFile, serialized, { mode: 0o600 });
      await fs.rename(tempFile, COOKIE_FILE);
    });

  return saveQueue;
}

function getCachedResponse(cacheKey) {
  const cached = responseCache.get(cacheKey);
  if (!cached) {
    return null;
  }

  if (cached.expiresAt <= Date.now()) {
    responseCache.delete(cacheKey);
    return null;
  }

  return cached.value;
}

function setCachedResponse(cacheKey, value) {
  responseCache.set(cacheKey, {
    value,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}

/**
 * Get changelog from Sirus.su
 * @returns {Promise<Object|null>} Changelog data or null on error
 */
async function getChangelog() {
  logger.info({ url: CHANGELOG_API_URL }, "Fetching changelog");
  const data = await makeGetRequest(CHANGELOG_API_URL);

  if (!data) {
    logger.warn("Failed to get changelog from Sirus.su");
    return null;
  }

  return data;
}

/**
 * Get latest boss kills for a guild
 * @param {number} realmId - Realm ID
 * @param {number} guildSirusId - Guild ID on Sirus
 * @returns {Promise<Array|null>} Array of boss kills or null on error
 */
async function getLatestBossKills(realmId, guildSirusId) {
  const url = `${API_BASE_URL}/${realmId}/${LATEST_FIGHTS_API}?guild=${guildSirusId}&lang=ru`;
  logger.info(
    `Fetching latest boss kills for guild ${guildSirusId} on realm ${realmId}`,
  );

  const data = await makeGetRequest(url);

  if (!data) {
    logger.warn(
      `Failed to get latest boss kills for guild ${guildSirusId} on realm ${realmId}`,
    );
    return null;
  }

  return data;
}

/**
 * Get detailed information about a boss kill
 * @param {number} realmId - Realm ID
 * @param {number} recordId - Boss kill record ID
 * @returns {Promise<Object|null>} Boss kill details or null on error
 */
async function getBossKillDetails(realmId, recordId) {
  const url = `${API_BASE_URL}/${realmId}/${BOSS_KILL_API}/${recordId}?lang=ru`;
  logger.info(
    `Fetching boss kill details for record ${recordId} on realm ${realmId}`,
  );

  const data = await makeGetRequest(url);

  if (!data) {
    logger.warn(
      `Failed to get boss kill details for record ${recordId} on realm ${realmId}`,
    );
    return null;
  }

  return data;
}

/**
 * Build item URL
 * @param {number} itemEntry - Item entry ID
 * @param {number} realmId - Realm ID
 * @returns {string} Item URL
 */
function getItemUrl(itemEntry, realmId) {
  return `${ITEM_URL}/${itemEntry}/${realmId}`;
}

/**
 * Build guild URL
 * @param {number} realmId - Realm ID
 * @param {number} guildId - Guild ID
 * @returns {string} Guild URL
 */
function getGuildUrl(realmId, guildId) {
  const realm = getRealmRateById(realmId) || realmId;
  return `${GUILDS_URL}/${realm}/${guildId}`;
}

/**
 * Build PVE progress URL for boss kill
 * @param {number} realmId - Realm ID
 * @param {number} recordId - Boss kill record ID
 * @returns {string} PVE progress URL
 */
function getPveProgressUrl(realmId, recordId) {
  const realm = getRealmRateById(realmId) || realmId;
  return `${PVE_PROGRESS_URL}/${realm}/${recordId}`;
}

/**
 * Get changelog page URL
 * @returns {string} Changelog URL
 */
function getChangelogUrl() {
  return CHANGELOG_URL;
}

/**
 * Get realm name by ID
 * @param {number} realmId - Realm ID
 * @returns {string|null} Realm name or null if not found
 */
function getRealmNameById(realmId) {
  return REALM_NAMES[realmId] || null;
}

/**
 * Get realm rate by ID
 * @param {number} realmId - Realm ID
 * @returns {string|null} Realm name or null if not found
 */
function getRealmRateById(realmId) {
  return REALM_RATE[realmId] || null;
}

/**
 * Refresh Sirus cookies by requesting the data endpoint,
 * which returns new cookies via Set-Cookie headers
 * @returns {Promise<boolean>} Whether cookies were refreshed
 */
async function refreshCookies() {
  if (cookieRefreshPromise) {
    return cookieRefreshPromise;
  }

  cookieRefreshPromise = (async () => {
    try {
      logger.info({ url: COOKIE_REFRESH_API_URL }, "Refreshing Sirus cookies");

      const response = await limitedGet(COOKIE_REFRESH_API_URL, {
        headers: DEFAULT_HEADERS,
        timeout: config.axios.timeoutMs,
        validateStatus: () => true,
      });

      const setCookies = response.headers["set-cookie"] || [];
      if (!setCookies.length) {
        logger.warn("Sirus cookie refresh returned no Set-Cookie headers");
        return false;
      }

      await saveCookies();
      logger.info({ status: response.status }, "Sirus cookies refreshed");
      return true;
    } catch (error) {
      logger.error({ err: error }, "Failed to refresh Sirus cookies");
      return false;
    } finally {
      cookieRefreshPromise = null;
    }
  })();

  return cookieRefreshPromise;
}

/**
 * Wrapper for axios GET requests with rate limiting
 * @param {string} url - Full URL to request
 */
async function limitedGet(url, options = {}) {
  await ensureCookiesInitialized();

  return apiLimiter.schedule(async () => {
    const cookie = await cookieJar.getCookieString(url);

    let response;
    try {
      response = await axios.get(url, {
        ...options,
        headers: {
          ...options.headers,
          ...(cookie ? { Cookie: cookie } : {}),
        },
      });
    } catch (error) {
      await applySetCookieHeaders(url, error.response?.headers?.["set-cookie"]);
      throw error;
    }

    await applySetCookieHeaders(url, response.headers["set-cookie"]);

    return response;
  });
}

/** Sleep for specified milliseconds
 * @param {number} ms - Milliseconds to sleep
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Makes a GET request to Sirus API
 * @param {string} url - Full URL to request
 * @param {Object} options - Additional axios options
 * @returns {Promise<Object|null>} Response data or null on error
 */
async function makeGetRequest(url, options = {}) {
  const axiosOptions = {
    headers: DEFAULT_HEADERS,
    timeout: config.axios.timeoutMs,
    cache: true,
    ...options,
  };

  const cacheKey = url;
  const cachedResponse = getCachedResponse(cacheKey);
  if (cachedResponse) {
    logger.debug({ url: url }, "Using cached API response:");
    return cachedResponse;
  }

  let attempt = 0;
  let authRefreshAttempted = false;
  while (attempt <= config.axios.maxRetries) {
    try {
      logger.debug({ url, attempt: attempt + 1 }, "Making API request");
      const response = await limitedGet(url, axiosOptions);
      await saveCookies();
      logger.debug({ url: url }, "API request successful:");
      setCachedResponse(cacheKey, response.data);
      return response.data;
    } catch (error) {
      await saveCookies();
      attempt += 1;

      const status = error && error.response && error.response.status;
      if (status === 401 || status === 403) {
        if (!authRefreshAttempted) {
          authRefreshAttempted = true;
          logger.warn(
            { status, url },
            "Sirus authentication failed, refreshing cookies",
          );

          const refreshed = await refreshCookies();
          if (refreshed) {
            attempt -= 1;
            continue;
          }
        }

        logger.error({ status, url }, "Sirus authentication failed");
        return null;
      }

      const isNetworkError = !error.response;
      const isTimeout = error && error.code === "ECONNABORTED";
      const isRetryableStatus = status >= 500 || status === 429;

      if (
        attempt > config.axios.maxRetries ||
        (!isNetworkError && !isTimeout && !isRetryableStatus)
      ) {
        logger.error(
          `Sirus API request failed: ${url} after ${attempt} attempts`,
        );
        logger.error({ err: error }, "Error details:");
        if (error.response) {
          logger.error(
            { status: error.response.status, url },
            "Response status",
          );
        }
        return null;
      }

      const retryAfter = error.response?.headers?.["retry-after"];
      const retryAfterMs = retryAfter ? Number(retryAfter) * 1000 : 0;
      const backoff = Math.min(
        config.backoff.maxMs,
        config.backoff.baseMs * Math.pow(2, attempt - 1),
      );
      const jitter = Math.floor(Math.random() * backoff);
      const waitMs = Math.max(retryAfterMs, backoff + jitter);

      logger.warn({ url, status }, "Transient error on request");
      logger.warn(
        `Retrying in ${waitMs} ms (attempt ${attempt} of ${config.axios.maxRetries})`,
      );

      await sleep(waitMs);
    }
  }
  return null;
}

module.exports = {
  getChangelog,
  getLatestBossKills,
  getBossKillDetails,
  getItemUrl,
  getGuildUrl,
  getPveProgressUrl,
  getChangelogUrl,
  getRealmNameById,
};
