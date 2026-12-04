/**
 * Returns the configured external SFA API base URL (without trailing slash).
 */
export function getSfaApiBaseUrl() {
  const baseUrl = (process.env.SFA_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error('Missing required environment variable: SFA_API_BASE_URL');
  }
  return baseUrl;
}

/**
 * Builds an external SFA API endpoint URL from `SFA_API_BASE_URL`,
 * honoring an optional per-endpoint environment override.
 */
export function getSfaApiUrl(endpoint, overrideEnvKey = null) {
  if (overrideEnvKey && process.env[overrideEnvKey]) {
    return process.env[overrideEnvKey].trim();
  }
  const cleanEndpoint = String(endpoint || '').replace(/^\/+/, '');
  return `${getSfaApiBaseUrl()}/${cleanEndpoint}`;
}

/**
 * Returns the configured SFA API key from `SFA_API_KEY`.
 */
export function getSfaApiKey() {
  const apiKey = (process.env.SFA_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('Missing required environment variable: SFA_API_KEY');
  }
  return apiKey;
}
