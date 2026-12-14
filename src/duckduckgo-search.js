import {
  MAX_SOURCES,
  MAX_SNIPPET_CHARS,
  MAX_CONTEXT_CHARS,
  decodeEntities,
  stripTags,
  searchError,
  validateSearchQuery,
  fetchSearchPage
} from './search-common.js';

const DDG_ENDPOINT = 'https://html.duckduckgo.com/html/';
const DDG_LITE_ENDPOINT = 'https://lite.duckduckgo.com/lite/';

// DuckDuckGo envuelve cada destino en //duckduckgo.com/l/?uddg=<urlencoded>&rut=...
function resolveResultUrl(href) {
  const raw = decodeEntities(String(href || '')).trim();
  if (!raw || raw.startsWith('javascript:')) return null;
  const candidate = raw.startsWith('//') ? `https:${raw}` : raw;
  try {
    const url = new URL(candidate);
    if (url.hostname.endsWith('duckduckgo.com') && url.pathname === '/l/') {
      const target = url.searchParams.get('uddg');
      if (!target) return null;
      return new URL(target);
    }
    return url;
  } catch {
    return null;
  }
}

export function parseDuckDuckGoResults(html) {
  const document = String(html || '');
  const sources = [];
  const seen = new Set();
  const blocks = document.split(/<div[^>]+class="[^"]*result__body[^"]*"/i).slice(1);
  const candidates = blocks.length
    ? blocks
    : document.split(/(?=<a[^>]+class="[^"]*result__a")/i).slice(1);
  for (const block of candidates) {
    const link = block.match(/<a[^>]+class="[^"]*result__a"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!link) continue;
    const url = resolveResultUrl(link[1]);
    if (!url || !['http:', 'https:'].includes(url.protocol) || seen.has(url.toString())) continue;
    seen.add(url.toString());
    const snippet = (block.match(/<a[^>]+class="[^"]*result__snippet"[^>]*>([\s\S]*?)<\/a>/i)?.[1]
      || block.match(/<td[^>]+class="[^"]*result-snippet"[^>]*>([\s\S]*?)<\/td>/i)?.[1]
      || '').trim();
    sources.push({
      title: stripTags(link[2]) || url.hostname,
      url: url.toString(),
      hostname: url.hostname,
      snippets: snippet ? [stripTags(snippet).slice(0, MAX_SNIPPET_CHARS)] : []
    });
    if (sources.length >= MAX_SOURCES) break;
  }
  return sources;
}

// El endpoint lite de DuckDuckGo usa una tabla sencilla:
// una fila <a class="result-link"> y otra <td class="result-snippet">.
export function parseDuckDuckGoLiteResults(html) {
  const document = String(html || '');
  const sources = [];
  const seen = new Set();
  const blocks = document.split(/(?=<a[^>]+class="result-link")/i).slice(1);
  for (const block of blocks) {
    const link = block.match(/<a[^>]+class="result-link"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!link) continue;
    const url = resolveResultUrl(link[1]);
    if (!url || !['http:', 'https:'].includes(url.protocol) || seen.has(url.toString())) continue;
    seen.add(url.toString());
    const snippet = (block.match(/<td[^>]+class="result-snippet"[^>]*>([\s\S]*?)<\/td>/i)?.[1] || '').trim();
    sources.push({
      title: stripTags(link[2]) || url.hostname,
      url: url.toString(),
      hostname: url.hostname,
      snippets: snippet ? [stripTags(snippet).slice(0, MAX_SNIPPET_CHARS)] : []
    });
    if (sources.length >= MAX_SOURCES) break;
  }
  return sources;
}

export function formatDuckDuckGoContext(sources) {
  let remaining = MAX_CONTEXT_CHARS;
  const evidence = sources.map((source) => {
    const excerpt = String(source.snippets?.[0] || '').slice(0, Math.min(MAX_SNIPPET_CHARS, remaining));
    remaining -= excerpt.length;
    return { title: source.title, url: source.url, hostname: source.hostname, snippets: excerpt ? [excerpt] : [] };
  });
  const context = evidence.map((source, index) => {
    const excerpt = source.snippets?.[0] || '(DuckDuckGo no devolvió extracto para esta fuente.)';
    return `[${index + 1}] ${source.title}\nURL: ${source.url}\nExtracto: ${excerpt}`;
  }).join('\n\n');
  return {
    sources: evidence.map(({ title, url, hostname }) => ({ title, url, hostname })),
    evidence,
    context
  };
}

export async function searchDuckDuckGo({ query, signal, endpoint = DDG_ENDPOINT }) {
  const normalizedQuery = validateSearchQuery(query);
  const buildUrl = (base) => {
    const url = new URL(base);
    url.searchParams.set('q', normalizedQuery);
    url.searchParams.set('kl', 'es-es');
    return url.toString();
  };

  const request = async (base, parse) => {
    const html = await fetchSearchPage({ url: buildUrl(base), signal });
    return parse(html);
  };

  // El endpoint html puede devolver un captcha (202 con anomaly.js): en ese
  // caso se reintenta en el endpoint lite, que suele pasar el filtro.
  let sources;
  try {
    sources = await request(endpoint, parseDuckDuckGoResults);
  } catch (error) {
    if (error.status === 503 && endpoint !== DDG_LITE_ENDPOINT) {
      sources = await request(DDG_LITE_ENDPOINT, parseDuckDuckGoLiteResults);
    } else {
      throw error;
    }
  }

  const result = formatDuckDuckGoContext(sources);
  return { query: normalizedQuery, ...result };
}