import { db } from '@/firebase';
import { doc, getDoc, setDoc, serverTimestamp, Timestamp, DocumentSnapshot } from 'firebase/firestore';

// ITBX pidió explícitamente evitar consultas frecuentes/repetitivas a su
// API. En vez de que cada uno de los asesores dispare su propia consulta
// (el reporte ya trae TODAS las extensiones en una sola llamada), el
// primero que lo necesite en el día trae el dato y lo deja en esta caché
// compartida en Firestore; el resto simplemente la lee mientras siga
// fresca — así, sin importar cuántos asesores entren, el consumo real
// contra ITBX queda acotado a unas pocas veces por franja de tiempo.
// Ventana de "dato fresco" para el día de hoy — coincide con el
// enfriamiento del botón único de actualizar (ver useItbxCalls.ts), así que
// sin importar cuántos asesores lo pulsen, ITBX recibe como máximo una
// consulta real cada 5 minutos.
export const CACHE_FRESH_MS = 5 * 60 * 1000;

// daysAgo=0 -> hoy, 1 -> ayer, etc. (hora de Bogotá).
export function dateKeyDaysAgo(daysAgo: number): string {
  const bogota = new Date(Date.now() - 5 * 60 * 60 * 1000 - daysAgo * 24 * 60 * 60 * 1000);
  const y = bogota.getUTCFullYear();
  const m = String(bogota.getUTCMonth() + 1).padStart(2, '0');
  const d = String(bogota.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function todayKey(): string {
  return dateKeyDaysAgo(0);
}

// Últimos `count` días (incluyendo hoy), más recientes primero — para
// poblar el selector de día del panel del asesor.
export function recentDateOptions(count: number = 7): { key: string; label: string }[] {
  const labels = ['Hoy', 'Ayer'];
  return Array.from({ length: count }, (_, i) => {
    const key = dateKeyDaysAgo(i);
    const label = labels[i] ?? new Date(key + 'T00:00:00').toLocaleDateString('es-CO', { day: 'numeric', month: 'short' });
    return { key, label };
  });
}

export type ExtensionCallStats = {
  totals: Record<string, number>;
  answered: Record<string, number>;
  // true: ITBX no respondió y estos números vienen de una caché ya vencida.
  stale?: boolean;
};

// Instante (ms) en que terminó el día `dateKey` en hora de Bogotá (UTC-5).
function endOfDayMs(dateKey: string): number {
  const [y, m, d] = dateKey.split('-').map(Number);
  return Date.UTC(y, m - 1, d + 1, 5, 0, 0);
}

// Se deja elegir el día a consultar (ver selector en Profile.tsx /
// DashboardAdvisor.tsx), no solo "hoy". Un día que ya pasó no vuelve a
// cambiar, así que su caché no vence nunca — siempre que se haya guardado
// después de que el día terminó (si se guardó a media jornada, está
// incompleta y se vuelve a pedir). Solo el día de hoy usa CACHE_FRESH_MS.
// Documentos viejos sin el campo `answered` se ignoran.
// Firestore no admite nombres de campo vacíos ni con . / ~ * [ ] ` — se
// descartan esas claves antes de guardar la caché (la respuesta de ITBX puede
// traer extensiones en blanco).
function cleanKeys(map: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(map)) {
    if (k.trim() && !/[./~*\[\]`]/.test(k)) out[k] = v;
  }
  return out;
}

export async function getExtensionCallTotalsForDate(
  dateKey: string,
  maxAgeMs: number = CACHE_FRESH_MS
): Promise<ExtensionCallStats> {
  const ref = doc(db, 'itbx_cache', dateKey);
  const isToday = dateKey === todayKey();

  // La caché en Firestore es solo una ayuda para no repetir consultas. Si
  // Firestore falla (cuota agotada, sin permisos, sin conexión) o tarda
  // demasiado, NO se debe dejar al asesor sin llamadas: se sigue y se consulta
  // ITBX directamente. Antes esta lectura iba sin protección y cualquier fallo
  // de Firestore impedía que se llamara a la API.
  let snap: DocumentSnapshot | null = null;
  try {
    snap = await Promise.race([
      getDoc(ref),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout leyendo la caché de ITBX')), 6000)),
    ]);
  } catch (e) {
    console.warn('Caché de ITBX no disponible, se consulta ITBX directamente:', e);
  }

  if (snap && snap.exists() && snap.data().answered) {
    const cached = snap.data();
    const fetchedAtMs = (cached.fetchedAt as Timestamp | undefined)?.toMillis();
    const usable = isToday
      ? fetchedAtMs !== undefined && Date.now() - fetchedAtMs < maxAgeMs
      : fetchedAtMs !== undefined && fetchedAtMs >= endOfDayMs(dateKey);
    if (usable) {
      return {
        totals: (cached.data as Record<string, number>) ?? {},
        answered: (cached.answered as Record<string, number>) ?? {},
      };
    }
  }

  let json: any;
  try {
    const res = await fetch(`/api/itbx/traffic-today?date=${encodeURIComponent(dateKey)}`);
    json = await res.json();
    if (!res.ok) throw new Error(json?.error || 'No fue posible consultar ITBX');
  } catch (e) {
    // Si ITBX falla pero hay un dato de hoy en la caché (aunque ya esté
    // vencido), es mejor mostrarlo que dejar al asesor sin nada. Se marca
    // como `stale` para que quien lo use sepa que debe reintentar.
    if (isToday && snap && snap.exists() && snap.data().answered) {
      const cached = snap.data();
      return {
        totals: (cached.data as Record<string, number>) ?? {},
        answered: (cached.answered as Record<string, number>) ?? {},
        stale: true,
      };
    }
    throw e;
  }

  const totals = cleanKeys(json.data ?? {});
  const answered = cleanKeys(json.answered ?? {});
  // setDoc valida los datos de forma síncrona y puede lanzar antes de devolver
  // la promesa, así que un .catch no basta: va en try/catch. Si falla el
  // guardado de la caché no es grave — el dato ya se obtuvo, simplemente el
  // próximo asesor no se beneficia de la caché esta vez.
  try {
    await setDoc(ref, { data: totals, answered, fetchedAt: serverTimestamp() });
  } catch (e) {
    console.warn('No se pudo guardar la caché de ITBX:', e);
  }
  return { totals, answered };
}
