import {
  MAX_SOURCES,
  MAX_SNIPPET_CHARS,
  MAX_CONTEXT_CHARS,
  safeSource,
  searchError,
  validateSearchQuery
} from './search-common.js';

// Búsqueda enciclopédica gratuita sin clave: API de acción de MediaWiki con
// generator=search, que devuelve título, extracto y URL en una sola llamada.
const DEFAULT_WIKI_ENDPOINT = 'https://es.wikipedia.org/w/api.php';

export { DEFAULT_WIKI_ENDPOINT };

export function normalizeWikiEndpoint(value) {
  const url = new URL(String(value || DEFAULT_WIKI_ENDPOINT));
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('El endpoint de Wikipedia debe ser http o https.');
  return url.toString().replace(/\/+$/, '');
}

export function parseWikiResults(payload) {
  const pages = Object.values(payload?.query?.pages || {});
  const sources = [];
  const seen = new Set();
  let remaining = MAX_CONTEXT_CHARS;
  for (const page of pages) {
    if (!page?.title || page.ns !== undefined && page.ns !== 0) continue;
    const full = page.fullurl || (page.title ? `https://es.wikipedia.org/wiki/${encodeURIComponent(page.title)}` : '');
    const source = safeSource({ url: full, title: page.title, snippets: [page.extract || page.description || ''] });
    if (!source || seen.has(source.url) || sources.length >= MAX_SOURCES || remaining <= 0) continue;
    seen.add(source.url);
    const snippet = source.snippets.join('\n').slice(0, Math.min(MAX_SNIPPET_CHARS, remaining));
    remaining -= snippet.length;
    sources.push({ title: source.title, url: source.url, hostname: source.hostname, snippets: snippet });
  }
  const context = sources.map((source, index) => {
    const excerpt = source.snippets || '(Wikipedia no devolvió extracto para esta fuente.)';
    return `[${index + 1}] ${source.title}\nURL: ${source.url}\nExtracto: ${excerpt}`;
  }).join('\n\n');
  return {
    sources: sources.map(({ title, url, hostname }) => ({ title, url, hostname })),
    evidence: sources,
    context
  };
}

export async function searchWikipedia({ endpoint, query, signal, language = 'es' }) {
  const normalizedQuery = validateSearchQuery(query);
  const url = new URL(normalizeWikiEndpoint(endpoint));
  url.searchParams.set('action', 'query');
  url.searchParams.set('format', 'json');
  url.searchParams.set('generator', 'search');
  url.searchParams.set('gsrsearch', normalizedQuery);
  url.searchParams.set('gsrlimit', String(MAX_SOURCES));
  url.searchParams.set('gsrnamespace', '0');
  url.searchParams.set('prop', 'extracts|info|description');
  url.searchParams.set('exintro', '1');
  url.searchParams.set('explaintext', '1');
  url.searchParams.set('inprop', 'url');
  url.searchParams.set('redirects', '1');
  let response;
  try {
    response = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'benzIA-gateway/1.0 (búsqueda de referencia)' },
      signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])])
    });
  } catch (cause) {
    throw searchError('No se pudo conectar con Wikipedia.', 502, cause);
  }
  if (!response.ok) throw searchError('Wikipedia no pudo completar la búsqueda.', 502);
  const payload = await response.json().catch(() => null);
  if (!payload) throw searchError('Wikipedia devolvió una respuesta no JSON.', 502);
  const result = parseWikiResults(payload);
  return { query: normalizedQuery, ...result };
}