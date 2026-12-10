// Herramientas de lectura de documentos para el chat.
//
// El objetivo es dar al modelo acceso bajo demanda al contenido de un archivo
// sin dos riesgos: ejecutar nada del archivo (no hay shell, no hay fórmulas) y
// volcar 120.000 caracteres en cada petición. El documento se guarda en memoria
// al extraerlo y el modelo lo consulta por secciones, con límites duros.
//
// Todo lo que devuelve esta capa es texto ya sanitizado de caracteres de
// control; nunca rutas del servidor, ni contenido de otros usuarios.

import crypto from 'node:crypto';

import { DOCUMENT_MAX_CHARS } from './document-extractor.js';

export const DOCUMENT_TOOL_TTL_MS = 6 * 60 * 60 * 1000;
export const DOCUMENT_TOOL_MAX_DOCS = 64;
export const DOCUMENT_TOOL_MAX_RESULT_CHARS = 14_000;
export const DOCUMENT_TOOL_MAX_ROWS = 120;
export const DOCUMENT_TOOL_MAX_SEARCH_HITS = 20;
export const DOCUMENT_TOOL_MAX_SECTION_CHARS = 4_000;
// Hoja de estadísticas: cuántas columnas y cuántos valores de muestra se resumen.
export const DOCUMENT_TOOL_MAX_STATS_COLUMNS = 24;

const DOC_ID_PATTERN = /^[0-9a-f]{32}$/;

export class DocumentToolStore {
  constructor({ ttlMs = DOCUMENT_TOOL_TTL_MS, maxDocs = DOCUMENT_TOOL_MAX_DOCS } = {}) {
    this.ttlMs = ttlMs;
    this.maxDocs = maxDocs;
    this.docs = new Map();
  }

  put({ name, kind, text, sheets, keyId }) {
    this.prune();
    const id = crypto.randomBytes(16).toString('hex');
    this.docs.set(id, {
      id,
      keyId: String(keyId || ''),
      name: String(name || 'documento').slice(0, 160),
      kind: String(kind || 'txt').slice(0, 8),
      text: String(text || '').slice(0, DOCUMENT_MAX_CHARS),
      sheets: Array.isArray(sheets) ? sheets.slice(0, 24).map((sheet) => ({
        name: String(sheet?.name || '').slice(0, 120),
        rows: Number(sheet?.rows) || 0,
        columns: Number(sheet?.columns) || 0,
        firstRow: Number(sheet?.firstRow) || 0,
        lastRow: Number(sheet?.lastRow) || 0,
        hidden: Boolean(sheet?.hidden),
        truncated: Boolean(sheet?.truncated),
        columnsTruncated: Boolean(sheet?.columnsTruncated),
        ...(sheet?.error ? { error: String(sheet.error).slice(0, 200) } : {})
      })) : [],
      expiresAt: Date.now() + this.ttlMs
    });
    while (this.docs.size > this.maxDocs) this.docs.delete(this.docs.keys().next().value);
    return this.docs.get(id);
  }

  prune(now = Date.now()) {
    for (const [id, doc] of this.docs) if (doc.expiresAt <= now) this.docs.delete(id);
  }

  // Un ID de documento sólo lo resuelve la clave que lo subió: así un ID
  // adivinado o filtrado no expone el archivo de otro usuario.
  find(docId, keyId) {
    this.prune();
    const doc = DOC_ID_PATTERN.test(String(docId || '')) ? this.docs.get(String(docId)) : null;
    if (!doc || doc.expiresAt <= Date.now()) return null;
    if (keyId !== undefined && doc.keyId !== String(keyId || '')) return null;
    return doc;
  }
}

// ---------------------------------------------------------------------------
// Relectura de los bloques de hoja que produjo spreadsheet-extractor.js.
//
// El texto extraído ya tiene este formato, así que no hace falta conservar el
// libro en memoria: se vuelven a separar las filas, guardando el número REAL de
// fila que aparece en la primera columna. Es importante: si la hoja tiene filas
// 1, 7 y 400, el modelo debe poder pedir "la fila 7", no "la segunda fila".
// ---------------------------------------------------------------------------

const SHEET_HEADER = /^--- Hoja "(.+)" · (.+) ---$/;
// Sólo los libros de cálculo reales tienen bloques de hoja. Sin esta comprobación
// un TXT/CSV/PDF cuyo contenido imite la cabecera (`--- Hoja "X" · … ---`) se
// interpretaría como tabla, y el contenido del documento no es de fiar.
const SPREADSHEET_KINDS = new Set(['xlsx', 'xlsm', 'xlsb']);

function unescapeSheetLabel(value) {
  return String(value || '').replace(/\\(["\\])/g, '$1');
}

function sheetBlocksFor(doc) {
  if (!SPREADSHEET_KINDS.has(String(doc.kind || '').toLowerCase())) return [];
  return parseSheetBlocks(doc.text);
}

function parseSheetBlocks(text) {
  const lines = String(text || '').split('\n');
  const blocks = [];
  let current = null;
  for (const line of lines) {
    const header = SHEET_HEADER.exec(line);
    if (header) {
      const label = unescapeSheetLabel(header[1]);
      current = { name: label, columnLabels: [], rows: [], note: '' };
      blocks.push(current);
      continue;
    }
    if (!current) continue;
    if (/^#\t/.test(line)) {
      current.columnLabels = line.split('\t').slice(1);
      continue;
    }
    const row = /^(\d+)(\t.*)?$/.exec(line);
    if (row) {
      current.rows.push({ number: Number(row[1]), cells: row[2] ? row[2].slice(1).split('\t') : [] });
      continue;
    }
    const trimmed = line.trim();
    // `(sin contenido)` y avisos de hoja no legible van a `note`.
    if (trimmed && !current.rows.length) current.note = (current.note ? `${current.note} ${trimmed}` : trimmed);
  }
  return blocks;
}

function findBlock(blocks, requested) {
  const needle = String(requested || '').trim().toLowerCase();
  if (!needle) return { block: blocks[0] };
  const exact = blocks.find((entry) => entry.name.toLowerCase() === needle);
  if (exact) return { block: exact };
  // También se acepta el número de hoja ("1", "hoja 2"): Excel los muestra así.
  const byIndex = blocks.find((entry, index) => needle === String(index + 1) || needle === `hoja ${index + 1}`);
  if (byIndex) return { block: byIndex };
  const partial = blocks.filter((entry) => entry.name.toLowerCase().includes(needle));
  if (partial.length === 1) return { block: partial[0] };
  if (partial.length > 1) return { ambiguous: partial.map((entry) => `"${entry.name}"`).join(', ') };
  return {};
}

function clampInteger(value, { min, max, fallback }) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.round(number)));
}

function outlineOf(doc) {
  const lines = [];
  lines.push(`Documento: ${doc.name} · tipo ${doc.kind} · ${doc.text.length} caracteres`);
  if (doc.sheets.length) {
    lines.push('Hojas:');
    for (const sheet of doc.sheets) {
      // El recuento "N con contenido" sólo aporta algo cuando hay huecos: una
      // hoja de 1 a 12 con 3 filas tiene 9 filas vacías y el modelo debe saberlo.
      const gap = sheet.lastRow >= sheet.firstRow ? sheet.lastRow - sheet.firstRow + 1 : 0;
      const range = !sheet.lastRow
        ? `${sheet.rows} fila${sheet.rows === 1 ? '' : 's'}`
        : `${sheet.firstRow === sheet.lastRow ? `fila ${sheet.firstRow}` : `filas ${sheet.firstRow}-${sheet.lastRow}`}${gap > sheet.rows ? ` (${sheet.rows} con contenido)` : ''}`;
      const columns = `${sheet.columns} columna${sheet.columns === 1 ? '' : 's'}`;
      const flags = [
        sheet.hidden ? 'oculta' : '',
        sheet.truncated ? 'recortada (hay más filas de las leídas)' : '',
        sheet.columnsTruncated ? 'recortada (hay más columnas de las leídas)' : '',
        sheet.error ? `no legible: ${sheet.error}` : ''
      ].filter(Boolean).join(' · ');
      lines.push(`- "${sheet.name}" · ${range} · ${columns}${flags ? ` · ${flags}` : ''}`);
    }
    lines.push('Acciones: "rows" (rango de filas de una hoja, offset = número de fila real), "stats" (recuento y suma por columna), "search" (buscar un término) y "text" (volcado parcial).');
    return lines.join('\n');
  }
  const headings = doc.text.split('\n').filter((line) => /^#{1,4}\s|^\d+[.)]\s/.test(line)).slice(0, 20);
  if (headings.length) lines.push('Encabezados detectados:', ...headings.map((heading) => `- ${heading.slice(0, 160)}`));
  lines.push('Acciones: "text" (fragmento con offset) y "search" (buscar un término).');
  return lines.join('\n');
}

function sheetUnavailable(doc) {
  return 'Este documento no es una hoja de cálculo. Usa action "text" o "search".';
}

function rowsAction(doc, args) {
  const blocks = sheetBlocksFor(doc);
  if (!blocks.length) return sheetUnavailable(doc);
  const located = findBlock(blocks, args.sheet);
  if (located.ambiguous) {
    return `Hay varias hojas que coinciden con "${String(args.sheet || '').slice(0, 120)}": ${located.ambiguous}. Indica el nombre exacto.`;
  }
  const block = located.block;
  if (!block) {
    const declared = doc.sheets.map((entry) => `"${entry.name}"`).join(', ');
    const stored = blocks.map((entry) => `"${entry.name}"`).join(', ');
    // El texto del documento tiene un tope de tamaño: una hoja puede estar
    // declarada en `outline` y no haber entrado en el texto guardado.
    if (doc.sheets.some((entry) => entry.name === (args.sheet || '').trim())) {
      return `La hoja "${String(args.sheet || '').slice(0, 120)}" existe, pero su contenido no se guardó (el documento superó el límite de texto). Hojas con contenido disponible: ${stored || 'ninguna'}.`;
    }
    return `No existe la hoja "${String(args.sheet || '').slice(0, 120)}". Hojas disponibles: ${stored || `ninguna (declaradas: ${declared || 'ninguna'})`}.`;
  }
  if (!block.rows.length) return `La hoja "${block.name}" no tiene filas legibles.${block.note ? ` ${block.note}` : ''}`;

  const firstReal = block.rows[0].number;
  const lastReal = block.rows[block.rows.length - 1].number;
  // `offset` es el número de fila de Excel que aparece en la primera columna.
  const requested = Number(args.offset ?? firstReal);
  if (Number.isFinite(requested) && requested > lastReal) {
    return `La hoja "${block.name}" termina en la fila ${lastReal}; no hay nada desde la ${Math.round(requested)}. Rango con contenido: ${firstReal}-${lastReal}.`;
  }
  const startRow = clampInteger(args.offset ?? firstReal, { min: 1, max: lastReal, fallback: firstReal });
  const limit = clampInteger(args.limit ?? 40, { min: 1, max: DOCUMENT_TOOL_MAX_ROWS, fallback: 40 });

  const selected = block.rows.filter((row) => row.number >= startRow).slice(0, limit);
  if (!selected.length) {
    return `La hoja "${block.name}" no tiene filas desde la ${startRow}. Rango con contenido: ${firstReal}-${lastReal}.`;
  }

  // Con 120 filas anchas se supera el tope de la respuesta: se recorta por
  // caracteres y se dice dónde continuar, para que el modelo no vuelva a pedir
  // lo mismo y pierda la consulta.
  const columnLine = block.columnLabels.length ? `columnas: ${block.columnLabels.join(' ')}\n` : '';
  let body = '';
  let used = 0;
  let emitted = 0;
  for (const row of selected) {
    const line = `${row.number}\t${row.cells.join('\t')}`;
    if (used + line.length + 1 > DOCUMENT_TOOL_MAX_SECTION_CHARS) break;
    body += `${body ? '\n' : ''}${line}`;
    used += line.length + 1;
    emitted += 1;
  }
  const endRow = selected[emitted - 1].number;
  const header = `Hoja "${block.name}" · filas ${selected[0].number}-${endRow} de ${firstReal}-${lastReal}\n${columnLine}`;
  const moreRows = block.rows.some((row) => row.number > endRow);
  const stopped = emitted < selected.length
    ? `\n(se cortó por tamaño; continúa con offset=${endRow + 1})`
    : (moreRows ? `\n(quedan filas con contenido después de la ${endRow}: usa offset=${endRow + 1})` : '');
  return `${header}${body}${stopped}`;
}

// Sumas y recuentos hechos en el servidor, con los valores que realmente hay en
// la hoja. Sin esto el modelo intenta sumar mirando filas y suele equivocarse,
// o gasta varias consultas en leer columnas completas.
function statsAction(doc, args) {
  const blocks = sheetBlocksFor(doc);
  if (!blocks.length) return sheetUnavailable(doc);
  const located = findBlock(blocks, args.sheet);
  if (located.ambiguous) return `Hay varias hojas que coinciden: ${located.ambiguous}. Indica el nombre exacto.`;
  const block = located.block;
  if (!block) return `No existe la hoja "${String(args.sheet || '').slice(0, 120)}". Hojas disponibles: ${blocks.map((entry) => `"${entry.name}"`).join(', ')}.`;
  if (!block.rows.length) return `La hoja "${block.name}" no tiene filas legibles.`;

  const width = block.rows.reduce((widest, row) => Math.max(widest, row.cells.length), 0);
  const limit = clampInteger(args.limit ?? DOCUMENT_TOOL_MAX_STATS_COLUMNS, { min: 1, max: DOCUMENT_TOOL_MAX_STATS_COLUMNS, fallback: DOCUMENT_TOOL_MAX_STATS_COLUMNS });
  const lines = [`Estadísticas de la hoja "${block.name}" · ${block.rows.length} filas con contenido (${block.rows[0].number}-${block.rows[block.rows.length - 1].number})`];
  for (let column = 0; column < Math.min(width, limit); column += 1) {
    const label = block.columnLabels[column] || String.fromCharCode(65 + column);
    let numeric = 0;
    let textValues = 0;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    let sample = '';
    for (const row of block.rows) {
      const raw = String(row.cells[column] ?? '').trim();
      if (!raw) continue;
      // El extractor emite el número tal cual (punto decimal, sin separadores de
      // miles), así que sólo se suman esas formas: "1.250,00" es texto y una
      // suma a medias sería peor que no dar cifra.
      const number = /^[+-]?(?:\d+|\d*\.\d+)$/.test(raw) ? Number(raw) : Number.NaN;
      if (Number.isFinite(number) && raw.length <= 40) {
        numeric += 1;
        sum += number;
        min = Math.min(min, number);
        max = Math.max(max, number);
        continue;
      }
      textValues += 1;
      if (!sample) sample = raw.slice(0, 60);
    }
    const parts = [`${numeric} valor${numeric === 1 ? '' : 'es'} numérico${numeric === 1 ? '' : 's'}, ${textValues} de texto`];
    if (numeric) {
      parts.push(`suma ${round(sum)}`, `media ${round(sum / numeric)}`, `mín ${round(min)}`, `máx ${round(max)}`);
    }
    if (sample) parts.push(`ejemplo de texto "${sample}"`);
    lines.push(`- ${label}: ${parts.join(' · ')}`);
  }
  if (width > limit) lines.push(`(sólo las ${limit} primeras columnas de ${width})`);
  lines.push('Estas cifras vienen de los valores de la hoja; úsalas en lugar de estimarlas.');
  return lines.join('\n');
}

function round(value) {
  if (!Number.isFinite(value)) return String(value);
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1e6) / 1e6);
}

function textAction(doc, args) {
  const start = clampInteger(args.offset ?? 0, { min: 0, max: doc.text.length, fallback: 0 });
  const limit = clampInteger(args.limit ?? DOCUMENT_TOOL_MAX_SECTION_CHARS, { min: 1, max: DOCUMENT_TOOL_MAX_SECTION_CHARS, fallback: DOCUMENT_TOOL_MAX_SECTION_CHARS });
  const slice = doc.text.slice(start, start + limit);
  if (!slice) return `No hay contenido a partir del carácter ${start} (el documento tiene ${doc.text.length}).`;
  // El aviso de continuación va en la cabecera: el cuerpo es exactamente el
  // fragmento pedido, sin texto añadido que descoloque al modelo al reanudar.
  const more = start + slice.length < doc.text.length ? ` · sigue en offset=${start + slice.length}` : '';
  return `Fragmento ${start}-${start + slice.length} de ${doc.text.length} caracteres${more}:\n${slice}`;
}

// Búsqueda insensible a mayúsculas Y a acentos: "linea" debe encontrar "Línea".
function foldText(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function searchAction(doc, args) {
  const term = String(args.query || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, 120);
  if (!term) return 'Indica un término de búsqueda.';
  const needle = foldText(term);

  // En una hoja se busca por celda y se responde con hoja + fila + columna, que
  // es lo que el modelo necesita para pedir después el rango concreto.
  const blocks = sheetBlocksFor(doc);
  if (blocks.length) {
    const hits = [];
    for (const block of blocks) {
      for (const row of block.rows) {
        for (let column = 0; column < row.cells.length; column += 1) {
          const cell = row.cells[column];
          if (!cell || !foldText(cell).includes(needle)) continue;
          const label = block.columnLabels[column] || String.fromCharCode(65 + column);
          hits.push(`Hoja "${block.name}" celda ${label}${row.number}: ${cell.slice(0, 300)}`);
          if (hits.length >= DOCUMENT_TOOL_MAX_SEARCH_HITS) break;
        }
        if (hits.length >= DOCUMENT_TOOL_MAX_SEARCH_HITS) break;
      }
      if (hits.length >= DOCUMENT_TOOL_MAX_SEARCH_HITS) break;
    }
    if (!hits.length) return `Sin coincidencias para "${term}" en las hojas leídas. Prueba con action "stats" o "rows" para revisar el contenido directamente.`;
    return `${hits.length} coincidencia${hits.length === 1 ? '' : 's'} para "${term}":\n${hits.join('\n')}${hits.length >= DOCUMENT_TOOL_MAX_SEARCH_HITS ? '\n(más coincidencias: acota el término)' : ''}`;
  }

  const lines = doc.text.split('\n');
  const hits = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!foldText(lines[index]).includes(needle)) continue;
    hits.push(`línea ${index + 1}: ${lines[index].slice(0, 400)}`);
    if (hits.length >= DOCUMENT_TOOL_MAX_SEARCH_HITS) break;
  }
  if (!hits.length) return `Sin coincidencias para "${term}".`;
  return `${hits.length} coincidencia${hits.length === 1 ? '' : 's'} para "${term}":\n${hits.join('\n')}`;
}

export function queryDocument(params) {
  const { doc, action } = params;
  if (!doc) return 'El documento ya no está disponible en el servidor. Vuelve a adjuntarlo.';
  const normalized = String(action || 'outline').trim().toLowerCase();
  if (normalized === 'outline') return outlineOf(doc);
  if (normalized === 'rows') return rowsAction(doc, params);
  if (normalized === 'stats') return statsAction(doc, params);
  if (normalized === 'text') return textAction(doc, params);
  if (normalized === 'search') return searchAction(doc, params);
  return `Acción no admitida "${normalized}". Usa outline, rows, stats, text o search.`;
}

export const DOCUMENT_TOOL_SCHEMA = {
  type: 'function',
  function: {
    name: 'read_document',
    description: 'Lee un documento adjuntado por el usuario (hoja de cálculo, PDF, Word o texto) de forma acotada. No ejecuta nada del archivo. Empieza con action "outline" para ver su estructura. En hojas de cálculo usa "rows" (offset = número de fila real), "stats" (suma/media/mín/máx por columna, calculado en el servidor) y "search"; en documentos de texto, "text" y "search".',
    parameters: {
      type: 'object',
      properties: {
        doc: { type: 'string', description: 'ID del documento que aparece en el mensaje del usuario.' },
        action: { type: 'string', enum: ['outline', 'rows', 'stats', 'search', 'text'], description: 'Qué hacer: estructura, filas de una hoja, estadísticas por columna, búsqueda o fragmento de texto.' },
        sheet: { type: 'string', description: 'Nombre o número de la hoja (para "rows" y "stats").' },
        offset: { type: 'integer', description: 'rows: número de fila real de la hoja. text: carácter inicial (desde 0).' },
        limit: { type: 'integer', description: 'Cuántas filas, columnas o caracteres devolver como máximo.' },
        query: { type: 'string', description: 'Término a buscar (para action "search").' }
      },
      required: ['doc', 'action']
    }
  }
};

// Resumen que reemplaza al volcado completo cuando el modelo puede consultar el
// documento bajo demanda.
export function summarizeAttachment(doc) {
  const sheetNote = doc.sheets.length
    ? ` Hojas: ${doc.sheets.map((sheet) => {
      const range = sheet.lastRow ? `filas ${sheet.firstRow}-${sheet.lastRow}` : `${sheet.rows} filas`;
      return `"${sheet.name}" (${range} × ${sheet.columns} col)`;
    }).join(', ')}.`
    : '';
  return `Documento adjunto id="${doc.id}" nombre="${doc.name.replace(/["<>]/g, '')}" tipo=${doc.kind} longitud=${doc.text.length} caracteres.${sheetNote} Su contenido NO está incluido: consúltalo con la herramienta read_document (action "outline" primero; en hojas usa "stats" para totales y "rows" para filas concretas).`;
}
