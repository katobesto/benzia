import crypto from 'node:crypto';
import path from 'node:path';

import { DEFAULT_BRAVE_SEARCH_ENDPOINT, normalizeBraveEndpoint } from './brave-search.js';

const numberFromEnv = (name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};

const normalizeBaseUrl = (value) => value.replace(/\/+$/, '');

export function loadConfig() {
  const generatedAdminToken = !process.env.ADMIN_TOKEN;
  return {
    adminToken: process.env.ADMIN_TOKEN || crypto.randomBytes(24).toString('base64url'),
    generatedAdminToken,
    adminHost: process.env.ADMIN_HOST || '127.0.0.1',
    adminPort: numberFromEnv('ADMIN_PORT', 3400, { min: 1, max: 65535 }),
    gatewayHost: process.env.GATEWAY_HOST || '0.0.0.0',
    trustCloudflareProxy: process.env.TRUST_CLOUDFLARE_PROXY === 'true',
    gatewayPort: numberFromEnv('GATEWAY_PORT', 3401, { min: 1, max: 65535 }),
    publicGatewayUrl: normalizeBaseUrl(process.env.PUBLIC_GATEWAY_URL || `http://localhost:${process.env.GATEWAY_PORT || 3401}`),
    // La directiva CSP upgrade-insecure-requests sólo tiene sentido si el gateway
    // escucha HTTPS; por defecto se deduce de PUBLIC_GATEWAY_URL.
    cspUpgradeInsecureRequests: process.env.CSP_UPGRADE_INSECURE_REQUESTS === undefined
      ? normalizeBaseUrl(process.env.PUBLIC_GATEWAY_URL || `http://localhost:${process.env.GATEWAY_PORT || 3401}`).startsWith('https://')
      : process.env.CSP_UPGRADE_INSECURE_REQUESTS === 'true',
    upstreamBaseUrl: normalizeBaseUrl(process.env.LM_STUDIO_BASE_URL || 'http://127.0.0.1:1234'),
    upstreamApiKey: process.env.LM_STUDIO_API_KEY || '',
    serverProxyTarget: 'http://127.0.0.1:4000',
    llamaCppLogPath: process.env.LLAMA_CPP_LOG_PATH || '',
    braveSearchEndpoint: normalizeBraveEndpoint(process.env.BRAVE_SEARCH_ENDPOINT || DEFAULT_BRAVE_SEARCH_ENDPOINT),
    braveSearchApiKey: process.env.BRAVE_SEARCH_API_KEY || '',
    searxEndpoint: (process.env.SEARX_ENDPOINT || '').trim(),
    wikipediaEndpoint: (process.env.WIKIPEDIA_ENDPOINT || '').trim(),
    dataDir: path.resolve(process.env.DATA_DIR || './data'),
    requestTimeoutMs: numberFromEnv('REQUEST_TIMEOUT_MS', 900000, { min: 1000, max: 1800000 }),
    rateLimitAuthPerMinute: numberFromEnv('RATE_LIMIT_AUTH_PER_MINUTE', 20, { min: 1, max: 10000 }),
    rateLimitKeyPerMinute: numberFromEnv('RATE_LIMIT_KEY_PER_MINUTE', 120, { min: 1, max: 100000 }),
    rateLimitInferencePerMinute: numberFromEnv('RATE_LIMIT_INFERENCE_PER_MINUTE', 120, { min: 1, max: 10000 }),
    researchPlannerModel: process.env.RESEARCH_PLANNER_MODEL || '',
    researchDirectSearch: process.env.RESEARCH_DIRECT_SEARCH === 'true',
    maxConcurrentInference: numberFromEnv('MAX_CONCURRENT_INFERENCE', 0, { min: 0, max: 1000 }),
    inferenceQueueSize: numberFromEnv('INFERENCE_QUEUE_SIZE', 16, { min: 0, max: 1000 }),
    inferenceQueueWaitMs: numberFromEnv('INFERENCE_QUEUE_WAIT_MS', 10000, { min: 100, max: 120000 }),
    metricsRetentionDays: numberFromEnv('METRICS_RETENTION_DAYS', 30, { min: 1, max: 3650 })
  };
}
