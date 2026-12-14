import { searchBrave } from './brave-search.js';
import { searchDuckDuckGo } from './duckduckgo-search.js';
import { searchSearx } from './searx-search.js';
import { searchWikipedia } from './wikipedia-search.js';

// Catálogo de buscadores. `free` marca los que no necesitan clave ni cuenta
// (DuckDuckGo, SearXNG self-hosted y Wikipedia); Brave es la opción premium.
export const SEARCH_PROVIDERS = [
  { id: 'brave', free: false, label: 'Brave Search (premium)' },
  { id: 'searxng', free: true, label: 'SearXNG (instancia propia)' },
  { id: 'duckduckgo', free: true, label: 'DuckDuckGo (gratuito)' },
  { id: 'wikipedia', free: true, label: 'Wikipedia (gratuito)' }
];

export const SEARCH_PROVIDER_IDS = new Set(SEARCH_PROVIDERS.map((provider) => provider.id));
const PROVIDER_IDS = new Set([...SEARCH_PROVIDER_IDS, 'auto']);

export function normalizeSearchProvider(value) {
  const provider = String(value || 'auto').trim().toLowerCase();
  return PROVIDER_IDS.has(provider) ? provider : 'auto';
}

// Estado de configuración de un proveedor a partir de los ajustes guardados.
export function providerConfigured(id, { braveSearchApiKey = '', searxEndpoint = '', wikipediaEndpoint = '' } = {}) {
  switch (id) {
    case 'brave': return Boolean(braveSearchApiKey);
    case 'searxng': return Boolean(searxEndpoint);
    case 'duckduckgo': return true;
    case 'wikipedia': return true; // API pública sin clave
    default: return false;
  }
}

// Cadena de	failover para 'auto': primero el premium con clave, después los
// gratuitos configurados y por último DuckDuckGo, que nunca requiere clave.
export function autoSearchOrder({ braveSearchApiKey = '', searxEndpoint = '' } = {}) {
  const order = [];
  if (braveSearchApiKey) order.push('brave');
  if (searxEndpoint) order.push('searxng');
  order.push('duckduckgo');
  return order;
}

export function resolveSearchProvider({ provider = 'auto', braveSearchApiKey = '', searxEndpoint = '' } = {}) {
  const normalized = normalizeSearchProvider(provider);
  if (normalized !== 'auto') return normalized;
  return autoSearchOrder({ braveSearchApiKey, searxEndpoint })[0];
}

// Cadena de failover para 'auto' según lo configurado.
export function resolveSearchChain({ provider = 'auto', braveSearchApiKey = '', searxEndpoint = '' } = {}) {
  const normalized = normalizeSearchProvider(provider);
  if (normalized !== 'auto') return [normalized];
  return autoSearchOrder({ braveSearchApiKey, searxEndpoint });
}

function searchWithProvider(id, { settings, query, signal }) {
  switch (id) {
    case 'brave':
      return searchBrave({ endpoint: settings.braveSearchEndpoint, apiKey: settings.braveSearchApiKey, query, signal });
    case 'searxng':
      return searchSearx({ endpoint: settings.searxEndpoint, query, signal });
    case 'duckduckgo':
      return searchDuckDuckGo({ query, signal });
    case 'wikipedia':
      return searchWikipedia({ endpoint: settings.wikipediaEndpoint, query, signal });
    default: {
      const error = new Error(`Buscador desconocido: ${id}`);
      error.status = 400;
      throw error;
    }
  }
}

// Ejecuta la cadena con failover: si un proveedor falla, se prueba el
// siguiente. Sólo propaga el último error si todos fallan.
export async function runWebSearch({ settings, query, signal }) {
  const chain = resolveSearchChain({
    provider: settings.webSearchProvider,
    braveSearchApiKey: settings.braveSearchApiKey,
    searxEndpoint: settings.searxEndpoint
  });
  const failures = [];
  for (const provider of chain) {
    try {
      const result = await searchWithProvider(provider, { settings, query, signal });
      return { provider, ...result };
    } catch (error) {
      // Un fallo de rate limit no se reintentará contra el mismo proveedor,
      // pero sí se prueba el siguiente de la cadena.
      failures.push({ provider, status: error.status || 502, message: error.message });
    }
  }
  const last = failures.at(-1);
  const error = new Error(failures.length > 1
    ? `Ningún buscador pudo completar la búsqueda. Último error: ${last.message}`
    : last.message);
  error.status = last.status === 429 ? 429 : 502;
  error.failures = failures;
  throw error;
}