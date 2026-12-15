import { readdirSync, readFileSync, openSync, writeSync, closeSync } from 'node:fs';

// Raw-text scanner flattener: no JSON.parse, no intermediate row objects.
// The rules bound the input form: every number is already written exactly
// as JSON.stringify writes it, and an array's text less inter-token
// whitespace is its JSON.stringify text. So numbers and arrays are copied
// as raw slices, strings are decoded only when they carry escapes, and
// keys are interned in a path trie by their raw form (decoded once per
// distinct raw key). Cells are stored per row until every column is
// known, then emitted in default-sort column order.
const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const name = readdirSync(inDir)[0];
const text = readFileSync(inDir + '/' + name, 'utf8');
const len = text.length;

const colIndex = Object.create(null);
const colNames = [];
const rowCells = [];
const cellCache = Object.create(null);
const root = { children: Object.create(null), path: '', idx: -1 };
let i = 0;

function quote(s) {
  if (s.indexOf(',') < 0 && s.indexOf('"') < 0 && s.indexOf('\n') < 0 && s.indexOf('\r') < 0) return s;
  return '"' + (s.indexOf('"') < 0 ? s : s.replaceAll('"', '""')) + '"';
}

const ESC = { 34: '"', 92: '\\', 47: '/', 98: '\b', 102: '\f', 110: '\n', 114: '\r', 116: '\t' };
function decodeRaw(s) {
  // s is string content holding at least one backslash escape.
  let out = '', j = 0;
  for (;;) {
    const b = s.indexOf('\\', j);
    if (b < 0) return out + s.slice(j);
    out += s.slice(j, b);
    const e = s.charCodeAt(b + 1);
    if (e === 117) {
      let v = 0;
      for (let k = b + 2; k < b + 6; k++) {
        const h = s.charCodeAt(k);
        v = (v << 4) | (h <= 57 ? h - 48 : (h | 32) - 87);
      }
      out += String.fromCharCode(v);
      j = b + 6;
    } else {
      out += ESC[e];
      j = b + 2;
    }
  }
}

function ws() {
  let c;
  while (i < len && ((c = text.charCodeAt(i)) === 32 || c === 10 || c === 13 || c === 9)) i++;
}

// At an opening quote: return the raw content slice and move past the
// closing quote. If the content holds an escaped quote, the slice stops
// at that quote instead; callers detect that by odd trailing backslashes
// and rescan.
function rawStr() {
  const start = i + 1;
  const end = text.indexOf('"', start);
  i = end + 1;
  return text.slice(start, end);
}

function rescan(start) {
  let j = start;
  for (;;) {
    const c = text.charCodeAt(j);
    if (c === 92) { j += 2; continue; }
    if (c === 34) break;
    j++;
  }
  i = j + 1;
  return text.slice(start, j);
}

function strCell() {
  const start = i + 1;
  const raw = rawStr();
  if (raw.indexOf('\\') < 0) {
    // No escapes: raw content cannot hold a quote, LF or CR, so only a
    // comma can force CSV quoting.
    return raw.indexOf(',') < 0 ? raw : '"' + raw + '"';
  }
  let tb = 0;
  while (raw.charCodeAt(raw.length - 1 - tb) === 92) tb++;
  const full = tb % 2 === 1 ? rescan(start) : raw;
  if (full.length <= 40) {
    let cell = cellCache[full];
    if (cell === undefined) {
      cell = quote(decodeRaw(full));
      cellCache[full] = cell;
    }
    return cell;
  }
  return quote(decodeRaw(full));
}

function arrCell() {
  const start = i;
  let depth = 0, j = i, sawWs = false;
  for (;;) {
    const c = text.charCodeAt(j);
    if (c === 34) {
      const e = text.indexOf('"', j + 1);
      if (text.slice(j + 1, e).indexOf('\\') < 0) { j = e + 1; continue; }
      let k = j + 1;
      for (;;) {
        const cc = text.charCodeAt(k);
        if (cc === 92) { k += 2; continue; }
        if (cc === 34) break;
        k++;
      }
      j = k + 1;
      continue;
    }
    if (c === 32 || c === 10 || c === 13 || c === 9) sawWs = true;
    else if (c === 91 || c === 123) depth++;
    else if (c === 93 || c === 125) {
      depth--;
      if (depth === 0) { j++; break; }
    }
    j++;
  }
  i = j;
  let compact = text.slice(start, j);
  if (sawWs) {
    // Strip whitespace between tokens; string contents stay verbatim.
    let out = '', k = start, seg = start;
    while (k < j) {
      const c = text.charCodeAt(k);
      if (c === 34) {
        k++;
        while (k < j) {
          const cc = text.charCodeAt(k);
          if (cc === 92) { k += 2; continue; }
          if (cc === 34) { k++; break; }
          k++;
        }
      } else if (c === 32 || c === 10 || c === 13 || c === 9) {
        out += text.slice(seg, k);
        k++;
        while (k < j) {
          const cc = text.charCodeAt(k);
          if (cc === 32 || cc === 10 || cc === 13 || cc === 9) k++;
          else break;
        }
        seg = k;
      } else k++;
    }
    compact = out + text.slice(seg, j);
  }
  // The rules bound array contents to JSON.stringify form, but guard
  // anyway: a \u escape stringify would not write (it only escapes
  // control characters, lowercase) or a \/ falls back to parse+stringify.
  if ((compact.indexOf('\\u') >= 0 &&
      /\\u(?!000[0-7]|000b|000e|000f|001[0-9a-f])/.test(compact)) ||
      compact.indexOf('\\/') >= 0) {
    compact = JSON.stringify(JSON.parse(compact));
  }
  // Array JSON text holds no raw LF/CR; quotes are needed only for a
  // comma or a quote inside it.
  return compact.indexOf(',') < 0 && compact.indexOf('"') < 0
    ? compact
    : '"' + (compact.indexOf('"') < 0 ? compact : compact.replaceAll('"', '""')) + '"';
}

function leaf(node, cells, cell) {
  if (node.idx < 0) {
    let idx = colIndex[node.path];
    if (idx === undefined) {
      idx = colNames.length;
      colIndex[node.path] = idx;
      colNames.push(node.path);
    }
    node.idx = idx;
  }
  cells.push(node.idx, cell);
}

function obj(node, cells) {
  i++; // '{'
  ws();
  if (text.charCodeAt(i) === 125) { i++; return; }
  for (;;) {
    ws();
    const kstart = i + 1;
    let rawKey = rawStr();
    let tb = 0;
    while (rawKey.charCodeAt(rawKey.length - 1 - tb) === 92) tb++;
    if (tb % 2 === 1) rawKey = rescan(kstart);
    let child = node.children[rawKey];
    if (child === undefined) {
      const key = rawKey.indexOf('\\') < 0 ? rawKey : decodeRaw(rawKey);
      child = {
        children: Object.create(null),
        path: node.path ? node.path + '.' + key : key,
        idx: -1,
      };
      node.children[rawKey] = child;
    }
    ws(); i++; // ':'
    ws();
    const c = text.charCodeAt(i);
    if (c === 123) obj(child, cells);
    else if (c === 34) leaf(child, cells, strCell());
    else if (c === 91) leaf(child, cells, arrCell());
    else if (c === 110) { i += 4; leaf(child, cells, ''); }
    else if (c === 116) { i += 4; leaf(child, cells, 'true'); }
    else if (c === 102) { i += 5; leaf(child, cells, 'false'); }
    else {
      const start = i;
      while (i < len) {
        const cc = text.charCodeAt(i);
        if (cc === 44 || cc === 125 || cc === 93 || cc === 32 || cc === 10 || cc === 13 || cc === 9) break;
        i++;
      }
      leaf(child, cells, text.slice(start, i));
    }
    ws();
    const d = text.charCodeAt(i);
    i++;
    if (d === 125) break;
  }
}

ws(); i++; // '['
ws();
if (text.charCodeAt(i) !== 93) {
  for (;;) {
    ws();
    const cells = [];
    obj(root, cells);
    rowCells.push(cells);
    ws();
    const d = text.charCodeAt(i);
    i++;
    if (d === 93) break;
  }
}

const order = colNames.slice().sort();
const pos = new Array(colNames.length);
for (let k = 0; k < order.length; k++) pos[colIndex[order[k]]] = k;

const n = order.length;
const fd = openSync(outDir + '/' + name.slice(0, -3) + '.out', 'w');
let out = order.map(quote).join(',') + '\n';
const blank = new Array(n).fill('');
const commas = ','.repeat(n);
const sparse = n > 160;
for (let r = 0; r < rowCells.length; r++) {
  const cells = rowCells[r];
  if (sparse && cells.length < n) {
    const pairs = [];
    for (let k = 0; k < cells.length; k += 2) pairs.push(pos[cells[k]], cells[k + 1]);
    for (let k = 2; k < pairs.length; k += 2) {
      const p = pairs[k];
      const v = pairs[k + 1];
      let j = k - 2;
      while (j >= 0 && pairs[j] > p) {
        pairs[j + 2] = pairs[j];
        pairs[j + 3] = pairs[j + 1];
        j -= 2;
      }
      pairs[j + 2] = p;
      pairs[j + 3] = v;
    }
    let prev = -1;
    let line = '';
    for (let k = 0; k < pairs.length; k += 2) {
      const p = pairs[k];
      line += commas.slice(0, p - prev - 1) + (prev < 0 ? '' : ',') + pairs[k + 1];
      prev = p;
    }
    line += commas.slice(0, prev < 0 ? n - 1 : n - 1 - prev);
    out += line + '\n';
  } else {
    const line = blank.slice();
    for (let k = 0; k < cells.length; k += 2) line[pos[cells[k]]] = cells[k + 1];
    out += line.join(',') + '\n';
  }
  if (out.length > 16384) {
    writeSync(fd, out);
    out = '';
  }
}
if (out) writeSync(fd, out);
closeSync(fd);
