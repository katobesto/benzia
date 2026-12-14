import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeSearchProvider, resolveSearchProvider, resolveSearchChain } from '../src/web-search.js';
import { parseDuckDuckGoResults, formatDuckDuckGoContext, parseDuckDuckGoLiteResults } from '../src/duckduckgo-search.js';
import { parseSearxResults } from '../src/searx-search.js';
import { parseWikiResults } from '../src/wikipedia-search.js';

test('resuelve el proveedor de búsqueda según la configuración', () => {
  assert.equal(resolveSearchProvider({ provider: 'auto', braveSearchApiKey: 'clave' }), 'brave');
  assert.equal(resolveSearchProvider({ provider: 'auto', braveSearchApiKey: '', searxEndpoint: 'https://s.example' }), 'searxng');
  assert.equal(resolveSearchProvider({ provider: 'auto', braveSearchApiKey: 'clave', searxEndpoint: 'https://s.example' }), 'brave');
  assert.equal(resolveSearchProvider({ provider: 'auto' }), 'duckduckgo');
  assert.equal(resolveSearchProvider({ provider: 'duckduckgo', braveSearchApiKey: 'clave' }), 'duckduckgo');
  assert.equal(normalizeSearchProvider('  DuckDuckGo '), 'duckduckgo');
  assert.equal(normalizeSearchProvider(undefined), 'auto');
});

test('la cadena automática prioriza premium y gratuitos configurados', () => {
  assert.deepEqual(resolveSearchChain({ provider: 'auto', braveSearchApiKey: 'clave', searxEndpoint: 'https://s.example' }), ['brave', 'searxng', 'duckduckgo']);
  assert.deepEqual(resolveSearchChain({ provider: 'auto', searxEndpoint: 'https://s.example' }), ['searxng', 'duckduckgo']);
  assert.deepEqual(resolveSearchChain({ provider: 'auto' }), ['duckduckgo']);
  assert.deepEqual(resolveSearchChain({ provider: 'wikipedia' }), ['wikipedia']);
});

test('parsea resultados de SearXNG con formato JSON', () => {
  const result = parseSearxResults({
    results: [
      { title: 'Fuente A', url: 'https://a.example/pagina', content: 'Extracto A.' },
      { title: 'Fuente B', url: 'https://b.example/pagina', content: 'Extracto B.' }
    ]
  });
  assert.equal(result.sources.length, 2);
  assert.equal(result.sources[0].url, 'https://a.example/pagina');
  assert.match(result.context, /\[1\] Fuente A\nURL: https:\/\/a\.example\/pagina/);
});

test('parsea resultados de la API de Wikipedia', () => {
  const result = parseWikiResults({
    query: {
      pages: {
        '1': { title: 'Madrid', ns: 0, fullurl: 'https://es.wikipedia.org/wiki/Madrid', extract: 'Capital de España.' },
        '2': { title: 'Wikipedia:Borrador', ns: -1, fullurl: 'https://es.wikipedia.org/wiki/Wikipedia:Borrador', extract: 'Ignorado.' }
      }
    }
  });
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].url, 'https://es.wikipedia.org/wiki/Madrid');
});

test('parsea la tabla de resultados del endpoint lite de DuckDuckGo', () => {
  const html = `
    <tr><td>1.</td><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Flite.example%2Fpagina&rut=x">Fuente lite</a></td></tr>
    <tr><td></td><td class="result-snippet">Extracto del endpoint lite.</td></tr>`;
  const sources = parseDuckDuckGoLiteResults(html);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].url, 'https://lite.example/pagina');
  assert.equal(sources[0].title, 'Fuente lite');
});

test('analiza los resultados HTML de DuckDuckGo y decodifica los enlaces de redirección', () => {
  const html = `
    <div class="result">
      <div class="result__body">
        <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Finforme&rut=abc">Informe &amp; datos</a></h2>
        <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Finforme">Un <b>extracto</b> útil.</a>
      </div>
    </div>
    <div class="result">
      <div class="result__body">
        <h2><a class="result__a" href="https://otro.example/pagina">Otra fuente</a></h2>
        <a class="result__snippet">Segundo extracto.</a>
      </div>
    </div>
    <div class="result">
      <div class="result__body">
        <a class="result__a" href="javascript:alert(1)">Enlace inseguro</a>
      </div>
    </div>`;
  const sources = parseDuckDuckGoResults(html);
  assert.equal(sources.length, 2);
  assert.equal(sources[0].url, 'https://example.com/informe');
  assert.equal(sources[0].title, 'Informe & datos');
  assert.deepEqual(sources[0].snippets, ['Un extracto útil.']);
  assert.equal(sources[1].url, 'https://otro.example/pagina');

  const formatted = formatDuckDuckGoContext(sources);
  assert.match(formatted.context, /\[1\] Informe & datos\nURL: https:\/\/example.com\/informe/);
  assert.deepEqual(formatted.sources[0], { title: 'Informe & datos', url: 'https://example.com/informe', hostname: 'example.com' });
});

test('un HTML sin resultados produce una lista vacía sin errores', () => {
  assert.deepEqual(parseDuckDuckGoResults('<html><body>sin resultados</body></html>'), []);
  assert.deepEqual(parseDuckDuckGoResults(''), []);
});
