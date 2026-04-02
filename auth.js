import fs from 'fs';
import path from 'path';
import os from 'os';
import fetch from 'node-fetch';
import { logDebug, logError, logInfo } from './logger.js';
import { getActiveProxyCount, getNextProxyAgent } from './proxy-manager.js';

const REFRESH_URL = 'https://api.workos.com/user_management/authenticate';
const CLIENT_ID = 'client_01HNM792M5G5G1A2THWPXKFMXB';
const REFRESH_INTERVAL_HOURS = 6;

// Token pool: array of { email, accessToken, refreshToken, lastRefreshTime, filePath, blocked }
let tokenPool = [];
let currentIndex = 0;
let authSource = null; // 'pool' or 'factory_key' or 'client'
let factoryApiKey = null;
const RETRYABLE_NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT'
]);

function isRetryableNetworkError(error) {
  if (!error) {
    return false;
  }

  if (RETRYABLE_NETWORK_ERROR_CODES.has(error.code)) {
    return true;
  }

  const message = String(error.message || '').toLowerCase();
  return [
    'proxy connection ended before receiving connect response',
    'socket hang up',
    'network timeout',
    'request timeout',
    'tunneling socket could not be established'
  ].some(fragment => message.includes(fragment));
}

async function fetchWithProxyFallback(url, options) {
  const proxyCount = getActiveProxyCount();
  const totalAttempts = Math.max(proxyCount, 0) + 1;
  let lastError = null;

  for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
    const useDirect = attempt >= proxyCount;
    const requestOptions = { ...options };

    if (!useDirect) {
      const proxyAgentInfo = getNextProxyAgent(url);
      if (proxyAgentInfo?.agent) {
        requestOptions.agent = proxyAgentInfo.agent;
      }
    }

    try {
      return await fetch(url, requestOptions);
    } catch (error) {
      lastError = error;
      if (!isRetryableNetworkError(error) || useDirect) {
        throw error;
      }

      logError(`Token refresh failed via proxy, rotating (${attempt + 1}/${proxyCount})`, error);
    }
  }

  throw lastError || new Error('Token refresh failed');
}

/**
 * Scan a directory for *@*.json token files
 */
function scanTokenFiles(dir) {
  const files = [];
  try {
    if (!fs.existsSync(dir)) return files;
    for (const f of fs.readdirSync(dir)) {
      if (f.includes('@') && f.endsWith('.json')) {
        files.push(path.join(dir, f));
      }
    }
  } catch (e) {
    logError(`Error scanning ${dir}`, e);
  }
  return files;
}

/**
 * Refresh a single token entry
 */
async function refreshEntry(entry) {
  logInfo(`Refreshing token for ${entry.email}...`);
  const formData = new URLSearchParams();
  formData.append('grant_type', 'refresh_token');
  formData.append('refresh_token', entry.refreshToken);
  formData.append('client_id', CLIENT_ID);

  const opts = {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formData.toString()
  };
  const response = await fetchWithProxyFallback(REFRESH_URL, opts);
  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Refresh failed for ${entry.email}: ${response.status} ${err}`);
  }

  const data = await response.json();
  entry.accessToken = data.access_token;
  entry.refreshToken = data.refresh_token;
  entry.lastRefreshTime = Date.now();
  entry.blocked = false;

  // Save back to file
  try {
    const authData = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      email: entry.email,
      last_updated: new Date().toISOString()
    };
    fs.writeFileSync(entry.filePath, JSON.stringify(authData, null, 2), 'utf-8');
  } catch (e) {
    logError(`Failed to save token for ${entry.email}`, e);
  }

  if (data.user) {
    logInfo(`  Authenticated as: ${data.user.email}`);
  }
  logInfo(`  Token refreshed for ${entry.email}`);
  return entry;
}

/**
 * Check if entry needs refresh
 */
function shouldRefresh(entry) {
  if (!entry.lastRefreshTime) return true;
  const hours = (Date.now() - entry.lastRefreshTime) / (1000 * 60 * 60);
  return hours >= REFRESH_INTERVAL_HOURS;
}

/**
 * Initialize auth - load token pool from json files
 */
export async function initializeAuth() {
  // 1. Check FACTORY_API_KEY
  const factoryKey = process.env.FACTORY_API_KEY;
  if (factoryKey && factoryKey.trim() !== '') {
    factoryApiKey = factoryKey.trim();
    authSource = 'factory_key';
    logInfo('Auth: using fixed FACTORY_API_KEY');
    return;
  }

  // 2. Scan for token pool files: project dir + ~/.factory/ + parent dir
  const searchDirs = [
    process.cwd(),
    path.resolve(process.cwd(), '..'),
    path.join(os.homedir(), '.factory')
  ];

  const seen = new Set();
  const tokenFiles = [];
  for (const dir of searchDirs) {
    for (const f of scanTokenFiles(dir)) {
      const email = path.basename(f, '.json');
      if (!seen.has(email)) {
        seen.add(email);
        tokenFiles.push(f);
      }
    }
  }

  // Also check ~/.factory/auth.json as fallback
  if (tokenFiles.length === 0) {
    const fallback = path.join(os.homedir(), '.factory', 'auth.json');
    if (fs.existsSync(fallback)) tokenFiles.push(fallback);
  }

  if (tokenFiles.length === 0) {
    authSource = 'client';
    logInfo('Auth: no token files found, using client authorization');
    return;
  }

  // Load all token files into pool
  for (const filePath of tokenFiles) {
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (!data.refresh_token) continue;
      tokenPool.push({
        email: data.email || path.basename(filePath, '.json'),
        accessToken: data.access_token || null,
        refreshToken: data.refresh_token,
        lastRefreshTime: null,
        filePath,
        blocked: false
      });
    } catch (e) {
      logError(`Failed to load ${filePath}`, e);
    }
  }

  if (tokenPool.length === 0) {
    authSource = 'client';
    logInfo('Auth: no valid tokens found');
    return;
  }

  authSource = 'pool';
  logInfo(`Auth: loaded ${tokenPool.length} account(s) into token pool:`);
  for (const entry of tokenPool) {
    logInfo(`  - ${entry.email} (${entry.filePath})`);
  }

  // Refresh all tokens on startup
  for (const entry of tokenPool) {
    try {
      await refreshEntry(entry);
    } catch (e) {
      logError(`Failed to refresh ${entry.email} on startup`, e);
    }
  }

  logInfo('Auth system initialized successfully');
}

/**
 * Get next available API key from pool (round-robin)
 */
export async function getApiKey(clientAuthorization = null) {
  if (authSource === 'factory_key' && factoryApiKey) {
    return `Bearer ${factoryApiKey}`;
  }

  if (authSource === 'pool' && tokenPool.length > 0) {
    // Find a non-blocked entry, round-robin
    for (let i = 0; i < tokenPool.length; i++) {
      const idx = (currentIndex + i) % tokenPool.length;
      const entry = tokenPool[idx];
      if (entry.blocked) continue;

      if (shouldRefresh(entry)) {
        try { await refreshEntry(entry); } catch (e) {
          logError(`Refresh failed for ${entry.email}, skipping`, e);
          entry.blocked = true;
          continue;
        }
      }

      if (entry.accessToken) {
        currentIndex = (idx + 1) % tokenPool.length;
        logDebug(`Using token: ${entry.email} (${idx + 1}/${tokenPool.length})`);
        return `Bearer ${entry.accessToken}`;
      }
    }

    // All blocked, try to unblock and refresh all
    logInfo('All tokens blocked, attempting to unblock...');
    for (const entry of tokenPool) {
      entry.blocked = false;
      try { await refreshEntry(entry); } catch (e) { entry.blocked = true; }
    }
    const available = tokenPool.find(e => !e.blocked && e.accessToken);
    if (available) return `Bearer ${available.accessToken}`;

    throw new Error('All tokens in pool are exhausted.');
  }

  if (clientAuthorization) return clientAuthorization;
  throw new Error('No authorization available.');
}

/**
 * Mark current token as 403-blocked, called from routes on 403
 */
export function markCurrentBlocked() {
  if (authSource !== 'pool') return;
  const idx = (currentIndex - 1 + tokenPool.length) % tokenPool.length;
  const entry = tokenPool[idx];
  entry.blocked = true;
  logInfo(`Token blocked: ${entry.email}`);

  // Auto-unblock after 3 minutes
  setTimeout(() => {
    entry.blocked = false;
    logInfo(`Token unblocked: ${entry.email}`);
  }, 180000);
}
