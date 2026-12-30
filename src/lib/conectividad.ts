// Cumplimiento por asesor a partir del CSV "Seguimiento y Control - Cartera -
// Conectividad". Lógica pura (sin Firebase): lectura del CSV y los mismos
// cálculos del tablero de Conectividad (conectividad-dashboard):
//   % Alo            = llamadas contestadas / mínimo de "Alo"
//   % Conversaciones = conversaciones cerradas / mínimo de conversaciones
// con las mismas reglas de novedades y la misma comparación contra el mes
// anterior. Si esas reglas cambian allá, hay que cambiarlas aquí.
import { NameCandidate, matchAuthor } from './bitacoraParse';

// Una fila = un asesor en un día. Los textos van como índices de `s` para que
// guardar un mes completo ocupe poco.
// [día, asesor, sucursal, cartera, supervisor, novedad, llamadas, contestadas, conversaciones, minAlo, minConversaciones]
export type CompactRow = [number, number, number, number, number, number, number, number, number, number, number];
export type MonthData = { v: 1; s: string[]; r: CompactRow[] };

export type Row = {
  fecha: string; // YYYY-MM-DD
  asesor: string;
  sucursal: string;
  cartera: string;
  supervisor: string;
  novedad: string;
  llamadas: number;
  contestadas: number;
  conversaciones: number;
  minAlo: number; // ya ajustado por la novedad
  minConversaciones: number; // ya ajustado por la novedad
};

export const SIN_NOVEDADES = 'Sin novedades';

export function normalizeText(value: string): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const clean = (v: string | undefined) => {
  const t = (v ?? '').replace(/\s+/g, ' ').trim();
  return t === '#N/A' ? '' : t;
};

// "7,5" es siete y medio (así vienen algunos mínimos); "#N/A" o vacío = 0.
function toNumber(value: string | undefined): number {
  let v = (value ?? '').trim();
  if (!v) return 0;
  if (/^-?\d+,\d+$/.test(v)) v = v.replace(',', '.');
  const n = Number(v.replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

// ---------- Supervisor según el panel ----------

export type PanelAdvisor = { name: string; email: string; nombreBitacoras?: string; supervisor?: string; supervisorEmail?: string };

// El supervisor de cada asesor lo manda "Gestión Asesores": el CSV trae la
// columna vacía muchos días o con el equipo anterior. Se cruza por nombre; quien
// no esté en el panel conserva lo que diga el CSV.
export function applyPanelSupervisors(rows: Row[], advisors: PanelAdvisor[]): Row[] {
  if (!advisors.length) return rows;
  // Un nombre por supervisor (el más corto), por si aparece escrito de dos formas.
  const names = new Map<string, string>();
  for (const a of advisors) {
    const email = (a.supervisorEmail || '').toLowerCase();
    if (!email || !a.supervisor) continue;
    const prev = names.get(email);
    if (!prev || a.supervisor.length < prev.length) names.set(email, a.supervisor);
  }
  const candidates: NameCandidate[] = [];
  const teamByEmail = new Map<string, string>();
  for (const a of advisors) {
    const team = names.get((a.supervisorEmail || '').toLowerCase());
    const email = (a.email || '').toLowerCase();
    if (!team || !email) continue;
    teamByEmail.set(email, team);
    candidates.push({ name: a.name, email });
    if (a.nombreBitacoras) candidates.push({ name: a.nombreBitacoras, email });
  }
  const found = new Map<string, string | null>();
  return rows.map((r) => {
    let team = found.get(r.asesor);
    if (team === undefined) {
      const m = matchAuthor(r.asesor, candidates);
      team = m.kind === 'match' ? (teamByEmail.get(m.email) ?? null) : null;
      found.set(r.asesor, team);
    }
    return team && team !== r.supervisor ? { ...r, supervisor: team } : r;
  });
}

// ---------- Lectura del CSV ----------

// Recorre un CSV (comillas y saltos de línea dentro de celdas incluidos) y
// entrega una fila a la vez, para no armar en memoria las 90 columnas de todas
// las filas. Salta de separador en separador (con una expresión regular) en
// lugar de mirar letra por letra, que con ~40 MB es varias veces más lento.
function eachCsvRow(text: string, delimiter: string, onRow: (cells: string[]) => void) {
  const special = new RegExp(`["\\r\\n${delimiter}]`, 'g');
  const n = text.length;
  let cells: string[] = [];
  let cell = '';
  let pos = 0;
  while (pos < n) {
    if (text[pos] === '"') {
      // Celda entre comillas: "" es una comilla literal.
      let from = pos + 1;
      for (;;) {
        const end = text.indexOf('"', from);
        if (end < 0) {
          cell += text.slice(from);
          pos = n;
          break;
        }
        if (text[end + 1] === '"') {
          cell += text.slice(from, end + 1);
          from = end + 2;
          continue;
        }
        cell += text.slice(from, end);
        pos = end + 1;
        break;
      }
      continue;
    }
    special.lastIndex = pos;
    const hit = special.exec(text);
    const at = hit ? hit.index : n;
    cell += text.slice(pos, at);
    if (!hit) break;
    pos = at + 1;
    const c = hit[0];
    if (c === delimiter) {
      cells.push(cell);
      cell = '';
    } else if (c === '"') {
      pos = at; // empieza un tramo entre comillas a mitad de celda
    } else {
      cells.push(cell);
      cell = '';
      if (c === '\r' && text[pos] === '\n') pos++;
      onRow(cells);
      cells = [];
    }
  }
  if (cell || cells.length) {
    cells.push(cell);
    onRow(cells);
  }
}

const COLUMNS = {
  fecha: 'fecha',
  asesor: 'asesor de cobranza',
  supervisor: 'supervisor',
  novedades: 'novedades',
  sucursal: 'sucursal asignada',
  cartera: 'cartera',
  llamadas: 'total llamadas- realizadas salientes',
  contestadas: 'total contestadas- realizadas salientes',
  conversaciones: 'conversaciones cerradas',
  minAlo: 'minimo de "alo" de llamadas contestadas',
  minConversaciones: 'minimo de conversaciones',
} as const;

export type ParsedCsv = {
  months: Map<string, MonthData>;
  rows: number;
  skipped: number;
  lastDate: string;
};

export function parseConectividadCsv(text: string): ParsedCsv {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const firstLine = body.slice(0, 2000);
  const delimiter = firstLine.split(';').length > firstLine.split(',').length ? ';' : ',';

  let col: Record<keyof typeof COLUMNS, number> | null = null;
  const builders = new Map<string, { data: MonthData; dict: Map<string, number> }>();
  let rows = 0;
  let skipped = 0;
  let lastDate = '';

  eachCsvRow(body, delimiter, (cells) => {
    if (!col) {
      const headers = cells.map(normalizeText);
      const found = {} as Record<keyof typeof COLUMNS, number>;
      const missing: string[] = [];
      (Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]).forEach((k) => {
        found[k] = headers.indexOf(COLUMNS[k]);
        if (found[k] < 0) missing.push(COLUMNS[k]);
      });
      if (missing.length) {
        throw new Error(`El archivo no tiene las columnas: ${missing.join(', ')}. ¿Es el reporte de Seguimiento y Control de Conectividad?`);
      }
      col = found;
      return;
    }
    const asesor = clean(cells[col.asesor]);
    const m = (cells[col.fecha] ?? '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!asesor || !m) {
      if (cells.some((c) => c.trim() !== '')) skipped++;
      return;
    }
    const day = Number(m[1]);
    const month = `${m[3]}-${m[2].padStart(2, '0')}`;
    const fecha = `${month}-${m[1].padStart(2, '0')}`;

    let b = builders.get(month);
    if (!b) {
      b = { data: { v: 1, s: [], r: [] }, dict: new Map() };
      builders.set(month, b);
    }
    const { data, dict } = b;
    const id = (value: string) => {
      let i = dict.get(value);
      if (i === undefined) {
        i = data.s.length;
        data.s.push(value);
        dict.set(value, i);
      }
      return i;
    };

    data.r.push([
      day,
      id(asesor),
      id(clean(cells[col.sucursal])),
      id(clean(cells[col.cartera])),
      id(clean(cells[col.supervisor])),
      id(clean(cells[col.novedades]) || SIN_NOVEDADES),
      toNumber(cells[col.llamadas]),
      toNumber(cells[col.contestadas]),
      toNumber(cells[col.conversaciones]),
      toNumber(cells[col.minAlo]),
      toNumber(cells[col.minConversaciones]),
    ]);
    rows++;
    if (fecha > lastDate) lastDate = fecha;
  });

  if (!rows) throw new Error('No se encontraron filas con asesor y fecha en el archivo.');
  const months = new Map<string, MonthData>();
  [...builders.keys()].sort().forEach((k) => months.set(k, builders.get(k)!.data));
  return { months, rows, skipped, lastDate };
}

// ---------- Novedades ----------

// Novedades que dan la meta por cumplida (no exigen Alo ni conversaciones).
const CUMPLE_META = new Set(
  [
    'Incapacidad',
    'Vacaciones',
    'Calamidad',
    'Día Familiar',
    'Renuncia',
    'Vacío laboral',
    'Ausencia justificada',
    'Sanción',
    'Permiso 2h',
    'Actividades Rh',
    'Cita',
    'Licencia de maternidad',
    'Llevando o recogiendo pc TSB',
    'Urgencias',
  ].map(normalizeText)
);

function factores(novedad: string): { alo: number; conv: number } {
  const n = normalizeText(novedad);
  if (CUMPLE_META.has(n)) return { alo: 0, conv: 0 };
  if (n === 'trabaja solo infobip') return { alo: 0, conv: 1 };
  if (n === 'permiso 4h') return { alo: 0.5, conv: 0.5 };
  return { alo: 1, conv: 1 };
}

export function expandMonth(month: string, data: MonthData): Row[] {
  return data.r.map((c) => {
    const novedad = data.s[c[5]];
    const f = factores(novedad);
    return {
      fecha: `${month}-${String(c[0]).padStart(2, '0')}`,
      asesor: data.s[c[1]],
      sucursal: data.s[c[2]],
      cartera: data.s[c[3]],
      supervisor: data.s[c[4]],
      novedad,
      llamadas: c[6],
      contestadas: c[7],
      conversaciones: c[8],
      minAlo: c[9] * f.alo,
      minConversaciones: c[10] * f.conv,
    };
  });
}

// ---------- Calendario (Colombia) ----------

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (y: number, m: number, d: number) => {
  const dt = new Date(y, m - 1, d);
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
};
const dow = (fecha: string) => {
  const [y, m, d] = fecha.split('-').map(Number);
  return new Date(y, m - 1, d).getDay();
};

// Festivos: fijos, los que se corren al lunes (Ley Emiliani) y los de Pascua.
const holidayCache = new Map<number, Set<string>>();
function festivos(year: number): Set<string> {
  const hit = holidayCache.get(year);
  if (hit) return hit;
  const toMonday = (y: number, m: number, d: number) => {
    const w = new Date(y, m - 1, d).getDay();
    return w === 1 ? ymd(y, m, d) : ymd(y, m, d + ((8 - w) % 7));
  };
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const mm = Math.floor((a + 11 * h + 22 * l) / 451);
  const pm = Math.floor((h + l - 7 * mm + 114) / 31);
  const pd = ((h + l - 7 * mm + 114) % 31) + 1;

  const out = new Set<string>();
  for (const [m, d] of [[1, 1], [5, 1], [7, 20], [8, 7], [12, 8], [12, 25]]) out.add(ymd(year, m, d));
  for (const [m, d] of [[1, 6], [3, 19], [6, 29], [8, 15], [10, 12], [11, 1], [11, 11]]) out.add(toMonday(year, m, d));
  out.add(ymd(year, pm, pd - 3));
  out.add(ymd(year, pm, pd - 2));
  for (const offset of [39, 60, 68]) {
    const dt = new Date(year, pm - 1, pd + offset);
    out.add(toMonday(dt.getFullYear(), dt.getMonth() + 1, dt.getDate()));
  }
  holidayCache.set(year, out);
  return out;
}

export function previousMonthKey(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return ymd(y, m - 1, 1).slice(0, 7);
}

function diasLaborables(month: string): { habiles: string[]; sabados: string[] } {
  const [y, m] = month.split('-').map(Number);
  const total = new Date(y, m, 0).getDate();
  const habiles: string[] = [];
  const sabados: string[] = [];
  for (let d = 1; d <= total; d++) {
    const f = ymd(y, m, d);
    const w = dow(f);
    if (w === 0 || festivos(y).has(f)) continue;
    (w === 6 ? sabados : habiles).push(f);
  }
  return { habiles, sabados };
}

// Día del mes anterior con el que se compara `fecha`: sábado con sábado y día
// hábil con día hábil, por posición dentro del mes. null en domingo o festivo.
export function fechaEquivalenteMesAnterior(fecha: string): string | null {
  const w = dow(fecha);
  if (w === 0 || festivos(Number(fecha.slice(0, 4))).has(fecha)) return null;
  const month = fecha.slice(0, 7);
  const actual = diasLaborables(month);
  const anterior = diasLaborables(previousMonthKey(month));
  const lista = w === 6 ? actual.sabados : actual.habiles;
  const listaAnterior = w === 6 ? anterior.sabados : anterior.habiles;
  const i = lista.indexOf(fecha);
  if (i < 0) return null;
  return listaAnterior[i] ?? listaAnterior[listaAnterior.length - 1] ?? null;
}

// El mismo día un mes atrás (31 de marzo -> 28 de febrero).
export function shiftMonthBack(fecha: string): string {
  const [y, m, d] = fecha.split('-').map(Number);
  const last = new Date(y, m - 1, 0).getDate();
  return ymd(y, m - 1, Math.min(d, last));
}

export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = from.split('-').map(Number);
  const end = to.slice(0, 7);
  for (let guard = 0; guard < 240; guard++) {
    const key = `${y}-${pad(m)}`;
    if (key > end) break;
    out.push(key);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

// ---------- Cálculos ----------

// Sin meta exigible (todo el periodo exento) se considera cumplida.
export const pctMeta = (value: number, min: number) => (min > 0 ? (value / min) * 100 : 100);

export function computeKpis(rows: Row[]) {
  let llamadas = 0;
  let contestadas = 0;
  let conversaciones = 0;
  for (const r of rows) {
    llamadas += r.llamadas;
    contestadas += r.contestadas;
    conversaciones += r.conversaciones;
  }
  const n = rows.length || 1;
  return {
    llamadas,
    promedioLlamadas: llamadas / n,
    contestadas,
    promedioContestadas: contestadas / n,
    conversaciones,
    promedioConversaciones: conversaciones / n,
    contactabilidad: llamadas > 0 ? (contestadas / llamadas) * 100 : 0,
  };
}

export type AsesorTotal = {
  asesor: string;
  sucursal: string;
  cartera: string;
  contestadas: number;
  conversaciones: number;
  llamadas: number;
  minAlo: number;
  minConversaciones: number;
  pctAlo: number;
  pctConversaciones: number;
};

export function aggregateByAsesor(rows: Row[]): Map<string, AsesorTotal> {
  const map = new Map<string, AsesorTotal & { last: string }>();
  for (const r of rows) {
    let a = map.get(r.asesor);
    if (!a) {
      a = { asesor: r.asesor, sucursal: r.sucursal, cartera: r.cartera, contestadas: 0, conversaciones: 0, llamadas: 0, minAlo: 0, minConversaciones: 0, pctAlo: 0, pctConversaciones: 0, last: '' };
      map.set(r.asesor, a);
    }
    a.contestadas += r.contestadas;
    a.conversaciones += r.conversaciones;
    a.llamadas += r.llamadas;
    a.minAlo += r.minAlo;
    a.minConversaciones += r.minConversaciones;
    // Sucursal y cartera: las del día más reciente que las traiga.
    if (r.fecha >= a.last) {
      a.last = r.fecha;
      a.sucursal = r.sucursal || a.sucursal;
      a.cartera = r.cartera || a.cartera;
    }
  }
  map.forEach((a) => {
    a.pctAlo = pctMeta(a.contestadas, a.minAlo);
    a.pctConversaciones = pctMeta(a.conversaciones, a.minConversaciones);
  });
  return map;
}

// Variación porcentual frente al periodo anterior (null si no hay contra qué).
export const relativeChange = (current: number, previous: number) => (previous === 0 ? null : ((current - previous) / previous) * 100);
