import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import test from 'node:test';

// El chat no es un módulo importable: se prueba extrayendo del fichero servido
// las funciones que se ejecutan en el navegador. Cubre la referencia `<documento>`
// que recibe el modelo, no el DOM.
const chatSource = readFileSync(new URL('../chat-public/chat.js', import.meta.url), 'utf8');

function extract(needle) {
  const start = chatSource.indexOf(needle);
  assert.notEqual(start, -1, `No aparece en chat.js: ${needle}`);
  let depth = 0;
  let index = chatSource.indexOf('{', start);
  for (; index < chatSource.length; index += 1) {
    if (chatSource[index] === '{') depth += 1;
    else if (chatSource[index] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return chatSource.slice(start, index + 1);
}

const sheetNote = new Function(`${extract('const sheetNote = (attachment) => {')}; return sheetNote;`)();
const sheetSummary = new Function(`${extract('function sheetSummary(attachment) {')}; return sheetSummary;`)();

const xlsx = {
  kind: 'document', name: 'ventas.xlsx', documentKind: 'xlsx', doc: 'id-1', totalChars: 1200, text: 'x',
  sheets: [{ name: 'Ventas', rows: 3, columns: 5, firstRow: 1, lastRow: 400 }]
};

test('la referencia del documento describe las hojas sin depender del argumento', () => {
  // Se llamó antes como sheetNote() sin pasar el adjunto: `attachment` quedaba
  // undefined y al leer .sheets se caía todo el turno ("Uncaught (in promise)").
  assert.match(sheetNote(xlsx), /"Ventas" \(filas 1-400 × 5 col\)/);
  assert.match(chatSource, /sheetNote\(attachment\)/, 'sheetNote debe recibir el adjunto');
  assert.doesNotMatch(chatSource, /sheetNote\(\)/, 'no se debe llamar sin argumento');
});

test('un adjunto sin hojas, con sheets ausente o vacío no lanza', () => {
  assert.equal(sheetNote({ kind: 'document', name: 'a.txt', sheets: [] }), '');
  assert.equal(sheetNote({ kind: 'document', name: 'b.txt' }), '');
  assert.equal(sheetNote(undefined), '');
  assert.equal(sheetSummary(undefined), '');
  assert.equal(sheetSummary({}), '');
});

test('la tarjeta del adjunto usa el plural correcto', () => {
  assert.equal(sheetSummary(xlsx), ' · 1 hoja (1-400 filas × 5 col)');
  const single = sheetNote({ kind: 'document', name: 'c.xlsx', sheets: [{ name: 'H', rows: 1, columns: 1 }] });
  assert.match(single, /1 fila × 1 col/);
  assert.doesNotMatch(single, /1 filas/);
  const two = sheetNote({ kind: 'document', name: 'd.xlsx', sheets: [
    { name: 'Uno', rows: 2, columns: 2, firstRow: 1, lastRow: 5 },
    { name: 'Dos', rows: 9, columns: 4 }
  ] });
  assert.match(two, /"Uno" \(filas 1-5 × 2 col\)/);
  assert.match(two, /"Dos" \(9 filas × 4 col\)/);
});

test('un nombre de hoja raro no rompe el formato ni inyecta comillas', () => {
  const note = sheetNote({ kind: 'document', name: 'e.xlsx', sheets: [{ name: 'a"b<c>d', rows: 2, columns: 3 }] });
  assert.doesNotMatch(note, /[<>]/);
  assert.match(note, /"ab>cd"|abcd/);
});
