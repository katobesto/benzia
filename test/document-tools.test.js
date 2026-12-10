import assert from 'node:assert/strict';
import test from 'node:test';

import { DocumentToolStore, queryDocument } from '../src/document-tools.js';

// Formato que produce src/spreadsheet-extractor.js: cabecera por hoja, línea de
// etiquetas de columna y una fila por línea con su número REAL al principio.
const sheetText = [
  '--- Hoja "Ventas" · filas 1-12 (3 leídas) · columnas A-B (2) ---',
  '#\tA\tB',
  '1\tProducto\tVentas',
  '2\tCafé\t1250',
  '12\tOficina\t430',
  '',
  '--- Hoja "Gastos" · filas 1-1 (1 leída) · columnas A-B (2) ---',
  '#\tA\tB',
  '1\tTotal\t99'
].join('\n');

const store = new DocumentToolStore();
const doc = store.put({ name: 'ventas.xlsx', kind: 'xlsx', text: sheetText, sheets: [
  { name: 'Ventas', rows: 3, columns: 2, firstRow: 1, lastRow: 12 },
  { name: 'Gastos', rows: 1, columns: 2, firstRow: 1, lastRow: 1 }
], keyId: 'key-1' });

test('outline describe las hojas sin volcar su contenido', () => {
  const outline = queryDocument({ doc, action: 'outline' });
  assert.match(outline, /ventas\.xlsx/);
  assert.match(outline, /"Ventas" · filas 1-12 \(3 con contenido\) · 2 columnas/);
  assert.match(outline, /"Gastos" · fila 1 · 2 columnas/);
  assert.doesNotMatch(outline, /Café/);
});

test('rows dirige por número de fila real, no por posición', () => {
  // La fila 12 es la TERCERA leída: offset=12 debe devolverla a ella.
  const rows = queryDocument({ doc, action: 'rows', sheet: 'Ventas', offset: 12, limit: 5 });
  assert.match(rows, /Hoja "Ventas" · filas 12-12 de 1-12/);
  assert.match(rows, /^12\tOficina\t430$/m);
  assert.doesNotMatch(rows, /Café/);

  const fromSecond = queryDocument({ doc, action: 'rows', sheet: 'Ventas', offset: 2, limit: 2 });
  assert.match(fromSecond, /filas 2-12 de 1-12/);
  assert.match(fromSecond, /2\tCafé\t1250/);
  assert.match(fromSecond, /12\tOficina\t430/);

  const other = queryDocument({ doc, action: 'rows', sheet: 'Gastos' });
  assert.match(other, /Total\t99/);
  assert.doesNotMatch(other, /Café/);
  // También se llega por número de hoja.
  assert.match(queryDocument({ doc, action: 'rows', sheet: '2' }), /Total\t99/);
  // Y se indica dónde continuar cuando quedan filas con contenido.
  assert.match(queryDocument({ doc, action: 'rows', sheet: 'Ventas', offset: 1, limit: 1 }), /offset=2/);
  // Pedir más allá del contenido no devuelve basura.
  assert.match(queryDocument({ doc, action: 'rows', sheet: 'Ventas', offset: 999 }), /termina en la fila 12/i);
});

test('una hoja inexistente lista las disponibles', () => {
  const result = queryDocument({ doc, action: 'rows', sheet: 'Nope' });
  assert.match(result, /No existe la hoja "Nope"/);
  assert.match(result, /"Ventas", "Gastos"/);
});

test('stats calcula totales en el servidor a partir de los valores de la hoja', () => {
  const stats = queryDocument({ doc, action: 'stats', sheet: 'Ventas' });
  assert.match(stats, /Estadísticas de la hoja "Ventas" · 3 filas con contenido \(1-12\)/);
  // Columna B: 1250 + 430 = 1680, media 840, mín 430, máx 1250.
  assert.match(stats, /B: .*suma 1680.*media 840.*mín 430.*máx 1250/);
  // Columna A es texto: no se inventa una suma.
  assert.match(stats, /A: 0 valores numéricos, 3 de texto/);
  assert.doesNotMatch(stats, /A: .*suma/);
  assert.match(queryDocument({ doc, action: 'stats', sheet: 'Nope' }), /No existe la hoja/);
});

test('search localiza por celda, sin acentos ni mayúsculas, y text acota el fragmento', () => {
  const found = queryDocument({ doc, action: 'search', query: 'cafe' });
  assert.match(found, /Hoja "Ventas" celda A2: Café/);
  assert.match(queryDocument({ doc, action: 'search', query: 'CAFÉ' }), /celda A2/);
  assert.match(queryDocument({ doc, action: 'search', query: '430' }), /celda B12: 430/);
  assert.match(queryDocument({ doc, action: 'search', query: 'inexistente' }), /Sin coincidencias/);
  const fragment = queryDocument({ doc, action: 'text', offset: 0, limit: 20 });
  assert.equal(fragment.split('\n').slice(1).join('\n').length, 20);
  assert.match(fragment, /sigue en offset=20/);
});

test('la búsqueda en un documento de texto sigue respondiendo por línea', () => {
  const plainStore = new DocumentToolStore();
  const plain = plainStore.put({ name: 'nota.txt', kind: 'txt', text: 'Primera línea\nSegunda línea con café', keyId: 'k' });
  assert.match(queryDocument({ doc: plain, action: 'search', query: 'CAFÉ' }), /línea 2: Segunda línea con café/);
  assert.match(queryDocument({ doc: plain, action: 'outline' }), /Acciones: "text".*"search"/);
});

test('los límites se aplican aunque el modelo pida de más', () => {
  const rows = queryDocument({ doc, action: 'rows', sheet: 'Ventas', offset: -50, limit: 999_999 });
  assert.match(rows, /filas 1-12 de 1-12/);
  const unknown = queryDocument({ doc, action: 'ejecutar_comando' });
  assert.match(unknown, /Acción no admitida/);
  // El tope de caracteres por sección se respeta con hojas anchas.
  const wide = store.put({ name: 'ancha.xlsx', kind: 'xlsx', keyId: 'key-1', sheets: [{ name: 'W', rows: 3, columns: 2, firstRow: 1, lastRow: 3 }], text: [
    '--- Hoja "W" · filas 1-3 (3 leídas) · columnas A-B (2) ---',
    '#\tA\tB',
    `1\t${'x'.repeat(3000)}\ty`,
    `2\t${'y'.repeat(3000)}\tz`,
    '3\tfin\t1'
  ].join('\n') });
  const bounded = queryDocument({ doc: wide, action: 'rows', sheet: 'W', offset: 1, limit: 50 });
  assert.ok(bounded.length < 5000, `longitud inesperada: ${bounded.length}`);
  assert.match(bounded, /continúa con offset=/);
});

test('una hoja declarada pero sin texto guardado se explica, no se confunde con inexistente', () => {
  const big = new DocumentToolStore();
  const stored = big.put({
    name: 'enorme.xlsx', kind: 'xlsx', keyId: 'k',
    // El texto se cortó por el límite: la segunda hoja no llegó a guardarse.
    text: '--- Hoja "Primera" · filas 1-1 (1 leída) · 1 columna ---\n1\tx',
    sheets: [{ name: 'Primera', rows: 1, columns: 1, firstRow: 1, lastRow: 1 }, { name: 'Segunda', rows: 900, columns: 4, firstRow: 1, lastRow: 900 }]
  });
  const result = queryDocument({ doc: stored, action: 'rows', sheet: 'Segunda' });
  assert.match(result, /existe, pero su contenido no se guardó/);
  assert.match(result, /"Primera"/);
});

test('un TXT que imita la cabecera de hoja no se interpreta como tabla', () => {
  // El contenido del documento no es de fiar: la rama de hoja se decide por el
  // tipo detectado al extraer, no por lo que haya dentro del texto.
  const fake = new DocumentToolStore();
  const stored = fake.put({
    name: 'nota.txt', kind: 'txt', keyId: 'k', sheets: [],
    text: '--- Hoja "Falsa" · filas 1-2 (2 leídas) · 1 columna ---\n1\tfalso\n2\texto'
  });
  assert.match(queryDocument({ doc: stored, action: 'rows' }), /no es una hoja de cálculo/);
  assert.match(queryDocument({ doc: stored, action: 'stats' }), /no es una hoja de cálculo/);
  assert.match(queryDocument({ doc: stored, action: 'search', query: 'falso' }), /línea 2: 1\tfalso/);
});

test('un nombre de hoja con comillas no rompe la relectura de bloques', () => {
  const quoted = new DocumentToolStore();
  const stored = quoted.put({ name: 'r.xlsx', kind: 'xlsx', keyId: 'k', sheets: [{ name: 'Rara', rows: 1, columns: 1 }], text: [
    '--- Hoja "R\\"ara" · filas 1-1 (1 leída) · 1 columna ---',
    '1\tvalor'
  ].join('\n') });
  assert.match(queryDocument({ doc: stored, action: 'rows', sheet: 'R"ara' }), /1\tvalor/);
});

test('un documento sólo lo lee la clave que lo subió y caduca', () => {
  assert.equal(store.find(doc.id, 'key-2'), null);
  assert.equal(store.find(doc.id, 'key-1')?.id, doc.id);
  assert.equal(store.find(doc.id.toUpperCase(), 'key-1'), null);
  const expired = new DocumentToolStore({ ttlMs: -1 });
  const old = expired.put({ name: 'viejo.txt', kind: 'txt', text: 'hola', keyId: 'key-1' });
  assert.equal(expired.find(old.id, 'key-1'), null);
  assert.match(queryDocument({ doc: null, action: 'outline' }), /ya no está disponible/);
});
