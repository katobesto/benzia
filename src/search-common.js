// Utilidades comunes a todos los buscadores: validación de consulta,
// límites de fuentes y extracción segura de resultados.
export const MAX_QUERY_CHARS = 400;
export const MAX_QUERY_WORDS = 50;
export const MAX_SOURCES = 6;
export const MAX_SNIPPET_CHARS = 1_600;
export const MAX_CONTEXT_CHARS = 18_000;

export function validateSearchQuery(value) {
  const query = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!query) throw new Error('Escribe una consulta para buscar en Internet.');
  if (query.length > MAX_QUERY_CHARS || query.split(' ').length > MAX_QUERY_WORDS) {
    throw new Error('La consulta admite hasta 400 caracteres y 50 palabras.');
  }
  return query;
}

// Convierte cualquier entrada cruda en una fuente segura: sólo URL http(s),
// título saneado y extractos en texto plano.
export function safeSource(entry) {
  if (!entry || typeof entry.url !== 'string') return null;
  let url;
  try {
    url = new URL(entry.url);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
  } catch {
    return null;
  }
  const title = String(entry.title || url.hostname).replace(/\s+/g, ' ').trim().slice(0, 220);
  const snippets = Array.isArray(entry.snippets)
    ? entry.snippets.map((snippet) => String(snippet || '').replace(/\s+/g, ' ').trim()).filter(Boolean)
    : [];
  return { url: url.toString(), title: title || url.hostname, hostname: url.hostname, snippets };
}

export function decodeEntities(value) {
  return String(value || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/gi, '&');
}

export function stripTags(value) {
  return decodeEntities(String(value || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

// Marca de error con estado HTTP que devuelven los buscadores.
export function searchError(message, status) {
  const error = new Error(message);
  error.status = status || 502;
  return error;
}

// Extrae el HTML del cuerpo de un fetch y avisa si el servidor devolvió
// una página de verificación/captcha (típico del scraping de DuckDuckGo).
export async function fetchSearchPage({ url, signal, headers = {}, timeoutMs = 15_000 }) {
  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        accept: 'text/html',
        'accept-language': 'es',
        'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) benzIA-gateway/1.0',
        ...headers
      },
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
    });
  } catch (cause) {
    throw searchError('No se pudo conectar con el buscador.', 502, cause);
  }
  if (response.status === 429 || response.status === 403) {
    throw searchError('El buscador ha limitado temporalmente las consultas. Reintenta en un momento.', 429);
  }
  if (!response.ok) {
    throw searchError('El buscador no pudo completar la búsqueda.', 502);
  }
  const html = await response.text();
  if (/\b(anomaly|captcha|challenge)\b/i.test(html) && !/\bresult\b/i.test(html)) {
    throw searchError('El buscador pidió una verificación anti-bots en esta consulta.', 503);
  }
  return html;
}