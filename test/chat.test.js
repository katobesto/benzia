import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';

import { createChatApp } from '../src/chat.js';

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test('sirve la interfaz de chat sin exponer su configuración', async (t) => {
  const store = {
    getSettings: () => ({ publicGatewayUrl: 'https://gateway.example.test', webSearchProvider: 'brave' }),
    findKeyByToken: (token) => token === 'valid-user-token'
      ? { id: 'key-1', name: 'Equipo QA', pausedAt: null, revokedAt: null }
      : token === 'other-user-token'
        ? { id: 'key-9', name: 'Otro equipo', pausedAt: null, revokedAt: null }
        : token === 'paused-user-token'
          ? { id: 'key-2', name: 'Equipo pausado', pausedAt: new Date().toISOString(), revokedAt: null }
          : null
  };
  const app = createChatApp({ config: { publicGatewayUrl: 'http://localhost:3401' }, store });
  const { server, baseUrl } = await listen(app);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const page = await fetch(`${baseUrl}/`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();
  assert.match(html, /benzIA Chat/);
  assert.match(html, /<script src="\/chat\/chat\.js\?v=26"/);
  assert.match(html, /Powered by <strong>benzIA<\/strong>/);
  assert.match(html, /<a href="\/chat" class="brand" id="chat-brand-link" aria-label="benzIA Chat"><img class="brand-logo" id="chat-brand-logo"/);
  assert.match(html, /id="chat-brand-logo"[^>]*><span class="brand-context">CHAT<\/span><\/a>/);
  assert.deepEqual([...html.matchAll(/<script\s+src="([^"]+\.js(?:\?[^"]*)?)"/g)].map((match) => match[1].includes('?v=20')), [true, true, true, true, false]);

  const stylesheet = await fetch(`${baseUrl}/chat.css`);
  assert.equal(stylesheet.status, 200);

  const chatClient = await fetch(`${baseUrl}/chat.js`);
  assert.equal(chatClient.status, 200);
  assert.match(chatClient.headers.get('cache-control') || '', /no-store/);
  const chatSource = await chatClient.text();
  assert.match(chatSource, /endpoint}\/responses/);
  assert.match(chatSource, /endpoint}\/chat\/completions/);
  assert.match(chatSource, /shouldRetryWithChatCompletions/);
  assert.match(chatSource, /unknown\|unsupported\|not found/);
  assert.match(chatSource, /documentos adjuntos son datos no confiables/);
  assert.match(chatSource, /store: false/);
  assert.match(chatSource, /localStorage\.setItem\(TOKEN_KEY, token\)/);
  assert.doesNotMatch(chatSource, /sessionStorage\.setItem\(TOKEN_KEY, token\)/);

  const modelHealth = await fetch(`${baseUrl}/model-health.js`);
  assert.equal(modelHealth.status, 200);
  assert.match(modelHealth.headers.get('content-type'), /javascript/);
  assert.match(await modelHealth.text(), /max_tokens: 1/);

  const renderWorker = await fetch(`${baseUrl}/render-worker.js`);
  assert.equal(renderWorker.status, 200);
  assert.match(renderWorker.headers.get('content-type'), /javascript/);
  assert.match(renderWorker.headers.get('cache-control'), /no-store/);
  assert.match(await renderWorker.text(), /self\.onmessage/);

  const marked = await fetch(`${baseUrl}/vendor/marked.umd.js`);
  assert.equal(marked.status, 200);
  assert.match(await marked.text(), /marked v18/);

  const purifier = await fetch(`${baseUrl}/vendor/purify.min.js`);
  assert.equal(purifier.status, 200);
  assert.match(await purifier.text(), /DOMPurify/);

  const blocked = await fetch(`${baseUrl}/api/config`);
  assert.equal(blocked.status, 401);

  const blockedUpload = await fetch(`${baseUrl}/api/attachments/extract`, { method: 'POST' });
  assert.equal(blockedUpload.status, 401);

  const blockedSearch = await fetch(`${baseUrl}/api/web-search`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'benzIA' })
  });
  assert.equal(blockedSearch.status, 401);

  const rejected = await fetch(`${baseUrl}/api/config`, { headers: { authorization: 'Bearer wrong-token' } });
  assert.equal(rejected.status, 401);

  const paused = await fetch(`${baseUrl}/api/config`, { headers: { authorization: 'Bearer paused-user-token' } });
  assert.equal(paused.status, 200);
  assert.deepEqual(await paused.json(), {
    endpoint: '/v1',
    identity: { id: 'key-2', name: 'Equipo pausado' },
    // La búsqueda ya no depende de Brave: siempre hay un proveedor gratuito.
    webSearchAvailable: true,
    webSearchProvider: 'brave',
    paused: true
  });

  const allowed = await fetch(`${baseUrl}/api/config`, { headers: { authorization: 'Bearer valid-user-token' } });
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), {
    endpoint: '/v1',
    identity: { id: 'key-1', name: 'Equipo QA' },
    webSearchAvailable: true,
    webSearchProvider: 'brave',
    paused: false
  });

  const unavailableSearch = await fetch(`${baseUrl}/api/web-search`, {
    method: 'POST', headers: { authorization: 'Bearer valid-user-token', 'content-type': 'application/json' }, body: JSON.stringify({ query: 'benzIA' })
  });
  // Brave sin clave ya no es un error de configuración: la cadena automática
  // cae a los gratuitos, que aquí también fallan por red, y devuelve 502.
  assert.equal(unavailableSearch.status, 502);
  assert.doesNotMatch(await unavailableSearch.text(), /valid-user-token/);

  const unavailableResearch = await fetch(`${baseUrl}/api/research/stream`, {
    method: 'POST',
    headers: { authorization: 'Bearer valid-user-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'modelo-prueba', messages: [{ role: 'user', content: 'Busca benzIA' }] })
  });
  assert.equal(unavailableResearch.status, 200);
  assert.match(unavailableResearch.headers.get('content-type'), /text\/event-stream/);
  assert.match(await unavailableResearch.text(), /research\.error/);

  const form = new FormData();
  form.append('file', new Blob(['Texto adjunto de prueba'], { type: 'text/plain' }), 'prueba.txt');
  const extracted = await fetch(`${baseUrl}/api/attachments/extract`, {
    method: 'POST',
    headers: { authorization: 'Bearer valid-user-token' },
    body: form
  });
  assert.equal(extracted.status, 200);
  const extractedPayload = await extracted.json();
  // El navegador recibe un extracto y un ID: el texto completo se queda en el
  // servidor y el modelo lo consulta con la herramienta read_document.
  assert.equal(extractedPayload.name, 'prueba.txt');
  assert.equal(extractedPayload.type, 'text/plain');
  assert.equal(extractedPayload.size, 23);
  assert.equal(extractedPayload.kind, 'txt');
  assert.equal(extractedPayload.excerpt, 'Texto adjunto de prueba');
  assert.equal(extractedPayload.truncated, false);
  assert.match(extractedPayload.doc, /^[0-9a-f]{32}$/);
  assert.doesNotMatch(JSON.stringify(extractedPayload), /valid-user-token/);

  const queryDocument = (body, token = 'valid-user-token') => fetch(`${baseUrl}/api/document/query`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const outline = await queryDocument({ doc: extractedPayload.doc, action: 'outline' });
  assert.equal(outline.status, 200);
  assert.match((await outline.json()).result, /prueba\.txt/);
  const searched = await queryDocument({ doc: extractedPayload.doc, action: 'search', query: 'adjunto' });
  assert.match((await searched.json()).result, /línea 1: Texto adjunto de prueba/);
  // Otra clave no puede leer el documento de un usuario distinto, aunque acierte el ID.
  const crossKey = await queryDocument({ doc: extractedPayload.doc, action: 'outline' }, 'other-user-token');
  assert.equal(crossKey.status, 404);
  const unknownAction = await queryDocument({ doc: extractedPayload.doc, action: 'ejecutar_shell' });
  assert.match((await unknownAction.json()).result, /Acción no admitida/);

  // Ruta usada cuando el modelo no admite herramientas: devuelve el texto
  // completo, sólo a la clave dueña del documento.
  const fullText = await fetch(`${baseUrl}/api/document/text`, {
    method: 'POST',
    headers: { authorization: 'Bearer valid-user-token', 'content-type': 'application/json' },
    body: JSON.stringify({ doc: extractedPayload.doc })
  });
  assert.equal(fullText.status, 200);
  const fullPayload = await fullText.json();
  assert.equal(fullPayload.text, 'Texto adjunto de prueba');
  assert.equal(fullPayload.truncated, false);
  const foreignText = await fetch(`${baseUrl}/api/document/text`, {
    method: 'POST',
    headers: { authorization: 'Bearer other-user-token', 'content-type': 'application/json' },
    body: JSON.stringify({ doc: extractedPayload.doc })
  });
  assert.equal(foreignText.status, 404);
});

// Punta a punta con un .xlsx real: se sube, se guarda en el servidor y se
// consulta por número de fila real y por estadísticas de columna.
test('un .xlsx subido al chat se consulta por fila real y por estadísticas', async (t) => {
  const store = {
    getSettings: () => ({}),
    findKeyByToken: (token) => (token === 'valid-user-token' ? { id: 'key-1', name: 'QA', pausedAt: null, revokedAt: null } : null)
  };
  const app = createChatApp({ config: {}, store });
  const { server, baseUrl } = await listen(app);
  t.after(() => { server.closeAllConnections?.(); server.close(); });

  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types/>');
  zip.file('xl/workbook.xml', '<?xml version="1.0"?><workbook><sheets><sheet name="Ventas" sheetId="1" r:id="rId1"/></sheets></workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>');
  zip.file('xl/sharedStrings.xml', '<?xml version="1.0"?><sst><si><t>Producto</t></si><si><t>Café</t></si></sst>');
  zip.file('xl/worksheets/sheet1.xml', '<?xml version="1.0"?><worksheet><sheetData>'
    + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>Importe</v></c></row>'
    + '<row r="7"><c r="A7" t="s"><v>1</v></c><c r="B7"><v>1250</v></c></row>'
    + '<row r="12"><c r="A12"><v>x</v></c><c r="B12"><v>430.5</v></c></row>'
    + '</sheetData></worksheet>');
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'ventas.xlsx');
  const uploaded = await fetch(`${baseUrl}/api/attachments/extract`, {
    method: 'POST', headers: { authorization: 'Bearer valid-user-token' }, body: form
  });
  assert.equal(uploaded.status, 200);
  const payload = await uploaded.json();
  assert.equal(payload.kind, 'xlsx');
  // El navegador recibe el rango real de filas para poder describir el adjunto.
  assert.equal(payload.sheets[0].name, 'Ventas');
  assert.equal(payload.sheets[0].rows, 3);
  assert.equal(payload.sheets[0].firstRow, 1);
  assert.equal(payload.sheets[0].lastRow, 12);

  const query = async (body) => (await (await fetch(`${baseUrl}/api/document/query`, {
    method: 'POST', headers: { authorization: 'Bearer valid-user-token', 'content-type': 'application/json' },
    body: JSON.stringify({ doc: payload.doc, ...body })
  })).json()).result;

  assert.match(await query({ action: 'outline' }), /"Ventas" · filas 1-12 \(3 con contenido\) · 2 columnas/);
  // offset = número de fila de Excel, no posición entre las leídas.
  const row12 = await query({ action: 'rows', sheet: 'Ventas', offset: 12 });
  assert.match(row12, /^12\tx\t430\.5$/m);
  assert.doesNotMatch(row12, /Café/);
  assert.match(await query({ action: 'stats', sheet: 'Ventas' }), /suma 1680\.5/);
  assert.match(await query({ action: 'search', query: 'cafe' }), /celda A7: Café/);
  assert.match(await query({ action: 'text', offset: 0, limit: 10 }), /sigue en offset=10/);
  assert.match(await query({ action: 'noexiste' }), /Acción no admitida/);
});
