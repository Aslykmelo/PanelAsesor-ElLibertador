import { collection, doc, getDoc, getDocs, query, serverTimestamp, where, writeBatch } from 'firebase/firestore';
import { db } from '@/firebase';
import { MonthData, ParsedCsv } from '@/lib/conectividad';

// El CSV NUNCA pasa por Vercel: se lee en el navegador del administrador y
// solo se guardan en Firestore las pocas columnas que usa la pantalla,
// agrupadas por mes (unos 100 KB por mes). Así el archivo puede crecer sin
// chocar con los límites de Vercel, y ver un mes cuesta unas 3 lecturas.
//
//   conectividad/meta        -> qué meses hay, cuántas filas y en cuántas partes
//   conectividad/m_AAAA-MM_N -> filas del mes (JSON), partidas si pasan de tamaño
const COL = 'conectividad';
// Margen de sobra bajo el límite de 1 MB por documento de Firestore.
const MAX_CHARS = 300_000;

export type MonthInfo = { parts: number; rows: number; hash: string; last: string };
export type ConectividadMeta = {
  months: Record<string, MonthInfo>;
  fileName?: string;
  updatedAt?: string;
  uploadedByEmail?: string;
};

export async function loadMeta(): Promise<ConectividadMeta | null> {
  const snap = await getDoc(doc(db, COL, 'meta'));
  return snap.exists() ? (snap.data() as ConectividadMeta) : null;
}

// Meses ya leídos en esta sesión (mientras no cambien, no se vuelven a pedir).
const cache = new Map<string, MonthData>();

export async function loadMonth(month: string, info: MonthInfo): Promise<MonthData> {
  const key = `${month}:${info.hash}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const snap = await getDocs(query(collection(db, COL), where('month', '==', month)));
  const parts = snap.docs
    .map((d) => d.data() as { part: number; json: string })
    .filter((p) => p.part < info.parts)
    .sort((a, b) => a.part - b.part);
  if (parts.length !== info.parts) throw new Error(`Los datos de ${month} están incompletos. Pide al administrador volver a subir el CSV.`);
  const out: MonthData = { v: 1, s: [], r: [] };
  for (const p of parts) {
    const data = JSON.parse(p.json) as MonthData;
    const offset = out.s.length;
    out.s.push(...data.s);
    for (const r of data.r) {
      const row = [...r] as MonthData['r'][number];
      for (let i = 1; i <= 5; i++) row[i] += offset;
      out.r.push(row);
    }
  }
  cache.set(key, out);
  return out;
}

function hashOf(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(16)}-${text.length}`;
}

// Parte un mes en trozos que quepan en un documento.
function splitMonth(data: MonthData): string[] {
  const whole = JSON.stringify(data);
  if (whole.length <= MAX_CHARS) return [whole];
  const pieces = Math.ceil(whole.length / (MAX_CHARS * 0.8));
  const size = Math.ceil(data.r.length / pieces);
  const out: string[] = [];
  for (let i = 0; i < data.r.length; i += size) out.push(JSON.stringify({ v: 1, s: data.s, r: data.r.slice(i, i + size) }));
  return out;
}

export type MonthPlan = {
  month: string;
  rows: number;
  previousRows: number | null;
  status: 'nuevo' | 'cambia' | 'igual';
  parts: string[];
  info: MonthInfo;
};

// Compara lo leído del CSV con lo guardado: solo se escriben los meses que cambiaron.
export function planUpload(parsed: ParsedCsv, meta: ConectividadMeta | null): MonthPlan[] {
  return [...parsed.months].map(([month, data]) => {
    const parts = splitMonth(data);
    const hash = hashOf(parts.join('|'));
    let last = 0;
    for (const r of data.r) if (r[0] > last) last = r[0];
    const previous = meta?.months?.[month];
    return {
      month,
      rows: data.r.length,
      previousRows: previous?.rows ?? null,
      status: !previous ? 'nuevo' : previous.hash === hash ? 'igual' : 'cambia',
      parts,
      info: { parts: parts.length, rows: data.r.length, hash, last: `${month}-${String(last).padStart(2, '0')}` },
    };
  });
}

// Los meses guardados que no vengan en el CSV se conservan: se puede subir
// solo un corte reciente sin perder el historial.
export async function publishMonths(plan: MonthPlan[], meta: ConectividadMeta | null, fileName: string, email: string): Promise<number> {
  const changed = plan.filter((p) => p.status !== 'igual');
  if (!changed.length) return 0;
  const months: Record<string, MonthInfo> = { ...(meta?.months ?? {}) };
  for (const p of changed) {
    const batch = writeBatch(db);
    p.parts.forEach((json, part) => batch.set(doc(db, COL, `m_${p.month}_${part}`), { month: p.month, part, json }));
    const oldParts = meta?.months?.[p.month]?.parts ?? 0;
    for (let part = p.parts.length; part < oldParts; part++) batch.delete(doc(db, COL, `m_${p.month}_${part}`));
    await batch.commit();
    months[p.month] = p.info;
  }
  const last = writeBatch(db);
  last.set(doc(db, COL, 'meta'), { months, fileName, uploadedByEmail: email, updatedAt: new Date().toISOString(), savedAt: serverTimestamp() });
  await last.commit();
  return changed.length;
}
