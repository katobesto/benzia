import {
  MAX_SOURCES,
  MAX_SNIPPET_CHARS,
  MAX_CONTEXT_CHARS,
  safeSource,
  searchError,
  validateSearchQuery
} from './search-common.js';

// Metabuscador SearXNG self-hosted: se consulta con format=json y cada
// instancia devuelve un catálogo { results: [...] } compatible.
export function normalizeSearxEndpoint(value) {
  const url = new URL(String(value || ''));
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('El endpoint de SearXNG debe ser http o https.');
  return url.toString().replace(/\/+$/, '');
}

export function parseSearxResults(payload) {
  const entries = Array.isArray(payload?.results) ? payload.results : [];
  const sources = [];
  const seen = new Set();
  let remaining = MAX_CONTEXT_CHARS;
  for (const entry of entries) {
    const source = safeSource({ ...entry, snippets: [entry.content || entry.snippet || ''] });
    if (!source || seen.has(source.url) || sources.length >= MAX_SOURCES || remaining <= 0) continue;
    seen.add(source.url);
    const snippet = source.snippets.join('\n').slice(0, Math.min(MAX_SNIPPET_CHARS, remaining));
    remaining -= snippet.length;
    sources.push({ title: source.title, url: source.url, hostname: source.hostname, snippets: snippet });
  }
  const context = sources.map((source, index) => {
    const excerpt = source.snippets || '(SearXNG no devolvió extracto para esta fuente.)';
    return `[${index + 1}] ${source.title}\nURL: ${source.url}\nExtracto: ${excerpt}`;
  }).join('\n\n');
  return {
    sources: sources.map(({ title, url, hostname }) => ({ title, url, hostname })),
    evidence: sources,
    context
  };
}

export async function searchSearx({ endpoint, query, signal, language = 'es' }) {
  const normalizedQuery = validateSearchQuery(query);
  const url = new URL(normalizeSearxEndpoint(endpoint));
  url.searchParams.set('q', normalizedQuery);
  url.searchParams.set('format', 'json');
  url.searchParams.set('language', language);
  url.searchParams.set('safesearch', '1');
  let response;
  try {
    response = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) benzIA-gateway/1.0' },
      signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])])
    });
  } catch (cause) {
    throw searchError('No se pudo conectar con el servidor SearXNG.', 502, cause);
  }
  if (!response.ok) {
    throw searchError(
      response.status === 403
        ? 'La instancia SearXNG no permite el formato JSON. Actívalo en su settings.yml (search.formats).'
        : response.status === 429
          ? 'La instancia SearXNG ha aplicado un límite temporal de consultas.'
          : 'La instancia SearXNG no pudo completar la búsqueda.',
      response.status === 429 ? 429 : 502
    );
  }
  const payload = await response.json().catch(() => null);
  if (!payload) throw searchError('La instancia SearXNG devolvió una respuesta no JSON.', 502);
  const result = parseSearxResults(payload);
  return { query: normalizedQuery, ...result };
}