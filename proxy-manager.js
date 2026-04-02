import fetch from 'node-fetch';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { getProxyConfigs, getProxySourceConfig } from './config.js';
import { logInfo, logError, logDebug } from './logger.js';

let proxyIndex = 0;
let lastSnapshot = '';
let dynamicProxies = [];
let lastRefreshAt = 0;
let refreshTimer = null;
let refreshPromise = null;
const DEFAULT_PROXY_VALIDATION_URLS = [
  'https://api.factory.ai/',
  'https://api.workos.com/'
];

function getProxyAddress(urlValue) {
  try {
    const parsed = new URL(urlValue);
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch (_error) {
    return String(urlValue || '');
  }
}

function snapshotConfigs(configs) {
  try {
    return JSON.stringify(configs);
  } catch (error) {
    logDebug('Failed to snapshot proxy configs', { error: error.message });
    return '';
  }
}

function normalizeProxyUrl(rawValue) {
  const value = String(rawValue || '').trim();
  if (!value) {
    return null;
  }

  if (value.includes('://')) {
    return value;
  }

  return `http://${value}`;
}

function normalizeProxyEntry(entry, index, sourceName) {
  if (typeof entry === 'string') {
    const url = normalizeProxyUrl(entry);
    if (!url) {
      return null;
    }
    return {
      name: `${sourceName}-${index + 1}`,
      url,
      address: getProxyAddress(url)
    };
  }

  if (!entry || typeof entry !== 'object') {
    return null;
  }

  const url = normalizeProxyUrl(entry.url || entry.proxy || entry.address);
  if (!url) {
    return null;
  }

  return {
    ...entry,
    name: entry.name || `${sourceName}-${index + 1}`,
    url,
    address: entry.address || getProxyAddress(url)
  };
}

function parseProxySourceResponse(body, sourceName) {
  const text = String(body || '').trim();
  if (!text) {
    return [];
  }

  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      const entries = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.data)
          ? parsed.data
          : Array.isArray(parsed?.proxies)
            ? parsed.proxies
            : [];

      return entries
        .map((entry, index) => normalizeProxyEntry(entry, index, sourceName))
        .filter(Boolean);
    } catch (error) {
      logDebug('Failed to parse proxy source JSON response', { error: error.message });
    }
  }

  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);

  return lines
    .map((line, index) => normalizeProxyEntry(line, index, sourceName))
    .filter(Boolean);
}

function getActiveProxies() {
  const sourceProxies = Array.isArray(dynamicProxies) ? dynamicProxies : [];
  const staticProxies = getProxyConfigs();
  return [...sourceProxies, ...staticProxies];
}

export function getActiveProxyCount() {
  return getActiveProxies().length;
}

function getValidationUrls(source) {
  if (Array.isArray(source?.validation_urls) && source.validation_urls.length > 0) {
    return source.validation_urls
      .map(url => String(url || '').trim())
      .filter(Boolean);
  }

  return DEFAULT_PROXY_VALIDATION_URLS;
}

function getValidationTimeoutMs(source) {
  const timeoutMs = Number(source?.validation_timeout_ms);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return timeoutMs;
  }

  return 8000;
}

function shouldValidateProxySource(source) {
  return source?.validate_before_use !== false;
}

async function validateProxy(proxy, sourceName, validationUrls, timeoutMs) {
  let agent;

  try {
    agent = new HttpsProxyAgent(proxy.url);
  } catch (error) {
    logError(`Failed to create proxy agent for validation ${proxy.url}`, error);
    return false;
  }

  for (const validationUrl of validationUrls) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(validationUrl, {
        method: 'GET',
        agent,
        signal: controller.signal
      });

      await response.text();
      logInfo(`Validated proxy ${proxy.address} via ${validationUrl} (${response.status})`);
    } catch (error) {
      logError(`Proxy ${proxy.address} failed validation against ${validationUrl}`, error);
      return false;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  logInfo(`Proxy ${proxy.address} accepted into ${sourceName}`);
  return true;
}

async function filterValidProxies(proxies, source) {
  if (!Array.isArray(proxies) || proxies.length === 0) {
    return [];
  }

  if (!shouldValidateProxySource(source)) {
    return proxies;
  }

  const sourceName = source?.name || 'proxy-source';
  const validationUrls = getValidationUrls(source);
  const timeoutMs = getValidationTimeoutMs(source);

  logInfo(`Validating ${proxies.length} proxies from ${sourceName} before use`);
  const results = await Promise.all(
    proxies.map(async proxy => ({
      proxy,
      ok: await validateProxy(proxy, sourceName, validationUrls, timeoutMs)
    }))
  );

  const validProxies = results.filter(result => result.ok).map(result => result.proxy);
  logInfo(`Validated ${validProxies.length}/${proxies.length} proxies from ${sourceName}`);
  return validProxies;
}

function getRefreshIntervalMs(source) {
  const refreshMs = Number(source?.refresh_interval_ms);
  if (Number.isFinite(refreshMs) && refreshMs > 0) {
    return refreshMs;
  }
  return 4 * 60 * 1000;
}

function shouldRefresh(source) {
  if (!source?.enabled || !source?.url) {
    return false;
  }

  if (dynamicProxies.length === 0) {
    return true;
  }

  return Date.now() - lastRefreshAt >= getRefreshIntervalMs(source);
}

export async function refreshProxySource(force = false) {
  const source = getProxySourceConfig();
  if (!source?.enabled || !source?.url) {
    dynamicProxies = [];
    lastRefreshAt = 0;
    return [];
  }

  if (!force && !shouldRefresh(source)) {
    return dynamicProxies;
  }

  if (refreshPromise) {
    return refreshPromise;
  }

  refreshPromise = (async () => {
    const timeoutMs = Number(source.timeout_ms) > 0 ? Number(source.timeout_ms) : 10000;
    const sourceName = source.name || 'proxy-source';
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      logInfo(`Refreshing proxy source ${sourceName}`);
      const response = await fetch(source.url, {
        method: 'GET',
        headers: source.headers && typeof source.headers === 'object' ? source.headers : {},
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(`Proxy source responded with ${response.status}`);
      }

      const body = await response.text();
      const proxies = parseProxySourceResponse(body, sourceName);
      const validProxies = await filterValidProxies(proxies, source);

      if (validProxies.length === 0) {
        throw new Error('Proxy source returned no valid proxies');
      }

      dynamicProxies = validProxies;
      lastRefreshAt = Date.now();
      logInfo(`Loaded ${validProxies.length} validated proxies from ${sourceName}`);
      return dynamicProxies;
    } catch (error) {
      logError(`Failed to refresh proxy source ${sourceName}`, error);
      return dynamicProxies;
    } finally {
      clearTimeout(timeoutId);
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}

export async function initializeProxySource() {
  const source = getProxySourceConfig();
  if (!source?.enabled || !source?.url) {
    return;
  }

  await refreshProxySource(true);

  if (refreshTimer) {
    clearInterval(refreshTimer);
  }

  const refreshIntervalMs = getRefreshIntervalMs(source);
  refreshTimer = setInterval(() => {
    refreshProxySource().catch(error => {
      logError('Scheduled proxy refresh failed', error);
    });
  }, refreshIntervalMs);

  if (typeof refreshTimer.unref === 'function') {
    refreshTimer.unref();
  }
}

export function getNextProxyAgent(targetUrl) {
  const source = getProxySourceConfig();
  if (shouldRefresh(source)) {
    refreshProxySource().catch(error => {
      logError('Background proxy refresh failed', error);
    });
  }

  const proxies = getActiveProxies();

  if (!Array.isArray(proxies) || proxies.length === 0) {
    return null;
  }

  const currentSnapshot = snapshotConfigs(proxies);
  if (currentSnapshot !== lastSnapshot) {
    proxyIndex = 0;
    lastSnapshot = currentSnapshot;
    logInfo('Proxy configuration changed, round-robin index reset');
  }

  for (let attempt = 0; attempt < proxies.length; attempt += 1) {
    const index = (proxyIndex + attempt) % proxies.length;
    const proxy = proxies[index];

    if (!proxy || typeof proxy.url !== 'string' || proxy.url.trim() === '') {
      logError('Invalid proxy configuration encountered', new Error(`Proxy entry at index ${index} is missing a url`));
      continue;
    }

    try {
      const agent = new HttpsProxyAgent(proxy.url);
      proxyIndex = (index + 1) % proxies.length;

      const label = proxy.name || proxy.url;
      logInfo(`Using proxy ${label} [${proxy.address}] for request to ${targetUrl}`);

      return { agent, proxy };
    } catch (error) {
      logError(`Failed to create proxy agent for ${proxy.url}`, error);
    }
  }

  logError('All configured proxies failed to initialize', new Error('Proxy initialization failure'));
  return null;
}

