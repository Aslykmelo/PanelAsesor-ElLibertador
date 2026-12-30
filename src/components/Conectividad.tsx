import { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarCheck, TrendingUp, UploadCloud, Loader2, ChevronDown, AlertTriangle, CheckCircle } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { logError } from '../logger';
import { User, Advisor } from '../types';
import { supervisorTeamKey } from '@/constants';
import {
  Row,
  SIN_NOVEDADES,
  aggregateByAsesor,
  applyPanelSupervisors,
  AsesorTotal,
  computeKpis,
  expandMonth,
  fechaEquivalenteMesAnterior,
  monthsBetween,
  normalizeText,
  parseConectividadCsv,
  pctMeta,
  previousMonthKey,
  relativeChange,
  shiftMonthBack,
} from '@/lib/conectividad';
import { ConectividadMeta, MonthPlan, loadMeta, loadMonth, planUpload, publishMonths } from '@/lib/conectividadStore';

const PAGE_SIZE = 50;
const num = (n: number) => Math.round(n).toLocaleString('es-CO');
const todayBogota = () => new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
const dateLabel = (f: string) => new Date(`${f}T12:00:00`).toLocaleDateString('es-CO', { day: 'numeric', month: 'short', year: 'numeric' });
const monthLabel = (m: string) => new Date(`${m}-15T12:00:00`).toLocaleDateString('es-CO', { month: 'long', year: 'numeric' });

// verde >=100%, amarillo 90-99%, rojo <90% (igual que el tablero de Conectividad)
const pctClass = (v: number) =>
  v >= 100
    ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
    : v >= 90
      ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400'
      : 'bg-red-500/10 text-red-700 dark:text-red-400';

function Pct({ value, delta }: { value: number; delta: number | null }) {
  return (
    <div className="flex items-center gap-2">
      <span className={cn('rounded-full px-2.5 py-0.5 font-black tabular-nums', pctClass(value))}>{Math.round(value)}%</span>
      {delta === null ? (
        <span className="text-xs text-muted-foreground">-</span>
      ) : (
        <span className={cn('text-xs font-bold tabular-nums', delta >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400')}>
          {delta.toFixed(1).replace('.', ',')} % {delta >= 0 ? '▲' : '▼'}
        </span>
      )}
    </div>
  );
}

// ---------- Filtros ----------

type Filters = { sucursal: string[]; asesor: string[]; supervisor: string[]; cartera: string[] };
type FilterKey = keyof Filters;
const FILTER_LABELS: Record<FilterKey, string> = { sucursal: 'Sucursal', asesor: 'Asesor de cobranza', supervisor: 'Supervisor', cartera: 'Cartera' };

function MultiSelect({ label, options, selected, onChange }: { key?: string; label: string; options: string[]; selected: string[]; onChange: (v: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const visible = options.filter((o) => normalizeText(o).includes(normalizeText(search)));

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={cn('h-9 rounded-full border px-4 text-xs font-bold flex items-center gap-1.5 bg-card', selected.length ? 'border-primary text-primary' : 'border-border text-secondary')}
      >
        {label}
        {selected.length > 0 && <span className="rounded-full bg-primary text-white px-1.5 text-[10px]">{selected.length}</span>}
        <ChevronDown className="w-3.5 h-3.5" />
      </button>
      {open && (
        <div className="absolute z-30 mt-2 w-72 rounded-2xl border border-border bg-card shadow-xl p-3 space-y-2">
          <input
            autoFocus
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar..."
            className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs"
          />
          <div className="max-h-60 overflow-y-auto space-y-0.5">
            {visible.map((o) => (
              <label key={o} className="flex items-center gap-2 rounded-lg px-2 py-1 text-xs hover:bg-muted/40 cursor-pointer">
                <input
                  type="checkbox"
                  checked={selected.includes(o)}
                  onChange={() => onChange(selected.includes(o) ? selected.filter((x) => x !== o) : [...selected, o])}
                />
                <span className="truncate">{o}</span>
              </label>
            ))}
            {visible.length === 0 && <p className="text-xs text-muted-foreground px-2">Sin opciones</p>}
          </div>
          {selected.length > 0 && (
            <button type="button" className="text-xs font-bold text-primary underline" onClick={() => onChange([])}>
              Quitar selección
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function applyFilters(rows: Row[], filters: Filters, except?: FilterKey): Row[] {
  const active = (Object.keys(filters) as FilterKey[]).filter((k) => k !== except && filters[k].length > 0);
  if (!active.length) return rows;
  return rows.filter((r) => active.every((k) => filters[k].includes(r[k])));
}

// ---------- Carga del CSV (solo administrador) ----------

function UploadCard({ meta, email, onPublished }: { meta: ConectividadMeta | null; email: string; onPublished: () => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [working, setWorking] = useState<'' | 'leyendo' | 'publicando'>('');
  const [preview, setPreview] = useState<{ plan: MonthPlan[]; fileName: string; rows: number; skipped: number; lastDate: string } | null>(null);

  const handleFile = async (file: File) => {
    setWorking('leyendo');
    setPreview(null);
    try {
      // Deja que la pantalla pinte el indicador antes de procesar el archivo.
      await new Promise((r) => setTimeout(r, 50));
      const buffer = await file.arrayBuffer();
      let text = new TextDecoder('utf-8').decode(buffer);
      // Si se exportó con la codificación de Excel/Windows, las tildes salen rotas.
      if (text.slice(0, 5000).includes('\uFFFD')) text = new TextDecoder('windows-1252').decode(buffer);
      const parsed = parseConectividadCsv(text);
      setPreview({ plan: planUpload(parsed, meta), fileName: file.name, rows: parsed.rows, skipped: parsed.skipped, lastDate: parsed.lastDate });
    } catch (e: any) {
      logError(e, 'Conectividad/parse');
      toast.error(e.message || 'No fue posible leer el archivo');
    } finally {
      setWorking('');
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const publish = async () => {
    if (!preview) return;
    setWorking('publicando');
    try {
      const n = await publishMonths(preview.plan, meta, preview.fileName, email);
      toast.success(n ? `Datos publicados (${n} mes(es) actualizados)` : 'El archivo no trae cambios');
      setPreview(null);
      onPublished();
    } catch (e: any) {
      logError(e, 'Conectividad/publish');
      toast.error(e.message || 'No fue posible publicar los datos');
    } finally {
      setWorking('');
    }
  };

  const changed = preview?.plan.filter((p) => p.status !== 'igual') ?? [];
  const shrinking = changed.filter((p) => p.previousRows !== null && p.rows < p.previousRows);

  return (
    <section className="bg-card rounded-2xl card-shadow p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-black text-secondary">Cargar CSV de Conectividad</h3>
          <p className="text-[11px] text-muted-foreground font-medium">
            "Seguimiento y Control - Cartera - Conectividad" (.csv). El archivo se procesa en tu computador; solo se guardan las columnas que usa esta pantalla.
            {meta?.updatedAt && ` Última carga: ${new Date(meta.updatedAt).toLocaleString('es-CO', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`}
          </p>
        </div>
        <input
          ref={fileRef}
          type="file"
          accept=".csv,text/csv"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) handleFile(f);
          }}
        />
        <Button type="button" onClick={() => fileRef.current?.click()} disabled={!!working} className="rounded-xl font-black text-white">
          {working === 'leyendo' ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <UploadCloud className="w-4 h-4 mr-2" />}
          {working === 'leyendo' ? 'Leyendo archivo…' : 'Seleccionar CSV'}
        </Button>
      </div>

      {preview && (
        <div className="rounded-2xl border border-border/50 bg-muted/20 p-4 space-y-2 text-xs">
          <p className="font-bold text-secondary break-all">{preview.fileName}</p>
          <p className="text-muted-foreground">
            {num(preview.rows)} filas · {preview.plan.length} meses · datos hasta {dateLabel(preview.lastDate)}
            {preview.skipped > 0 && ` · ${preview.skipped} filas sin asesor o fecha (no se cuentan)`}
          </p>
          <p className="font-bold text-secondary">
            {changed.length === 0
              ? 'No hay cambios frente a lo que ya está publicado.'
              : `Se actualizarán ${changed.length} mes(es): ${changed.slice(-6).map((p) => `${monthLabel(p.month)} (${num(p.rows)} filas)`).join(', ')}${changed.length > 6 ? '…' : ''}`}
          </p>
          {shrinking.length > 0 && (
            <p className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-2 font-bold text-amber-700 dark:text-amber-400">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              Ojo: estos meses traen MENOS filas que lo publicado y se reemplazarían: {shrinking.map((p) => `${monthLabel(p.month)} (${num(p.previousRows!)} → ${num(p.rows)})`).join(', ')}.
            </p>
          )}
          <div className="flex gap-2 pt-1">
            <Button type="button" onClick={publish} disabled={!!working || changed.length === 0} className="rounded-xl font-black text-white">
              {working === 'publicando' ? <Loader2 className="w-4 h-4 animate-spin" /> : <><CheckCircle className="w-4 h-4 mr-2" />Confirmar y publicar</>}
            </Button>
            <Button type="button" variant="outline" onClick={() => setPreview(null)} disabled={!!working} className="rounded-xl">
              Cancelar
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

// ---------- Pantalla ----------

export function Conectividad({ user, role, advisors }: { user: User; role: 'admin' | 'supervisor'; advisors: Advisor[] }) {
  const [meta, setMeta] = useState<ConectividadMeta | null>(null);
  const [metaLoaded, setMetaLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [desde, setDesde] = useState('');
  const [hasta, setHasta] = useState('');
  const [csvRows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [filters, setFilters] = useState<Filters>({ sucursal: [], asesor: [], supervisor: [], cartera: [] });
  const [tab, setTab] = useState<'dias' | 'delta'>('dias');
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 }>({ key: 'fecha', dir: -1 });
  const [page, setPage] = useState(0);
  const teamApplied = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    loadMeta()
      .then((m) => {
        if (cancelled) return;
        setMeta(m);
        setMetaLoaded(true);
        // Por defecto: del 1 del mes del último día cerrado hasta ese día
        // (el día de hoy está incompleto).
        const lasts = Object.values(m?.months ?? {}).map((x) => x.last).sort();
        const newest = lasts[lasts.length - 1];
        if (!newest) return;
        const today = todayBogota();
        let end = newest;
        if (newest >= today) {
          const d = new Date(`${today}T12:00:00Z`);
          d.setUTCDate(d.getUTCDate() - 1);
          end = d.toISOString().slice(0, 10);
        }
        setDesde((prev) => prev || `${end.slice(0, 7)}-01`);
        setHasta((prev) => prev || end);
      })
      .catch((e) => {
        logError(e, 'Conectividad/meta');
        if (!cancelled) {
          setError('No se pudieron cargar los datos. Intenta de nuevo en unos minutos.');
          setMetaLoaded(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [reload]);

  // Meses necesarios: los del periodo y el anterior (para comparar).
  useEffect(() => {
    if (!meta || !desde || !hasta || desde > hasta) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    const months = monthsBetween(previousMonthKey(desde.slice(0, 7)), hasta).filter((m) => meta.months[m]);
    Promise.all(months.map(async (m) => expandMonth(m, await loadMonth(m, meta.months[m]))))
      .then((list) => {
        if (!cancelled) setRows(list.flat());
      })
      .catch((e) => {
        logError(e, 'Conectividad/months');
        if (!cancelled) setError(e.message || 'No se pudieron cargar los datos.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [meta, desde, hasta]);

  // El supervisor de cada asesor es el de Gestión Asesores, no el del CSV.
  const rows: Row[] = useMemo(() => applyPanelSupervisors(csvRows, advisors), [csvRows, advisors]);

  // Un supervisor entra viendo su equipo; puede quitar el filtro si quiere.
  useEffect(() => {
    if (teamApplied.current || role !== 'supervisor' || rows.length === 0 || advisors.length === 0) return;
    const email = supervisorTeamKey(user.email);
    const myNames = advisors.filter((a) => supervisorTeamKey(a.supervisorEmail) === email).map((a) => normalizeText(a.supervisor || ''));
    const firsts = new Set(myNames.map((n) => n.split(' ')[0]).filter(Boolean));
    const mine = Array.from<string>(new Set<string>(rows.map((r: Row) => r.supervisor))).filter((s) => s && firsts.has(normalizeText(s).split(' ')[0]));
    teamApplied.current = true;
    if (mine.length) setFilters((f) => ({ ...f, supervisor: mine }));
  }, [rows, advisors, role, user.email]);

  const inPeriod: Row[] = useMemo(() => rows.filter((r) => r.fecha >= desde && r.fecha <= hasta), [rows, desde, hasta]);
  const current: Row[] = useMemo(() => applyFilters(inPeriod, filters), [inPeriod, filters]);
  const kpis = useMemo(() => computeKpis(current), [current]);

  // Opciones de cada filtro según lo que dejan los demás.
  const options = useMemo(() => {
    const unique = (k: FilterKey) => {
      const set = new Set<string>(applyFilters(inPeriod, filters, k).map((r) => r[k]).filter(Boolean));
      filters[k].forEach((v) => set.add(v));
      return Array.from<string>(set).sort((a, b) => a.localeCompare(b, 'es'));
    };
    return { sucursal: unique('sucursal'), asesor: unique('asesor'), supervisor: unique('supervisor'), cartera: unique('cartera') };
  }, [inPeriod, filters]);

  // Cumplimiento por día, con la variación contra el día equivalente del mes anterior.
  const dayRows = useMemo(() => {
    const index = new Map<string, Row>(rows.map((r: Row) => [`${r.asesor}|${r.fecha}`, r]));
    return current.map((r) => {
      const equivalent = fechaEquivalenteMesAnterior(r.fecha);
      const prev = equivalent ? index.get(`${r.asesor}|${equivalent}`) : undefined;
      const pctAlo = pctMeta(r.contestadas, r.minAlo);
      const pctConv = pctMeta(r.conversaciones, r.minConversaciones);
      return {
        ...r,
        pctAlo,
        pctConversaciones: pctConv,
        deltaAlo: prev ? pctAlo - pctMeta(prev.contestadas, prev.minAlo) : null,
        deltaConv: prev ? pctConv - pctMeta(prev.conversaciones, prev.minConversaciones) : null,
      };
    });
  }, [current, rows]);

  // Delta por asesor: el periodo contra el mismo rango del mes anterior.
  const delta = useMemo(() => {
    if (!desde || !hasta) return { rows: [], totalAlo: 100, totalConv: 100 };
    const from = shiftMonthBack(desde);
    const to = shiftMonthBack(hasta);
    const previous = aggregateByAsesor(applyFilters(rows.filter((r) => r.fecha >= from && r.fecha <= to), filters));
    const list = Array.from<AsesorTotal>(aggregateByAsesor(current).values()).map((a) => {
      const p = previous.get(a.asesor);
      return {
        ...a,
        deltaAlo: p ? relativeChange(a.pctAlo, p.pctAlo) : null,
        deltaConv: p ? relativeChange(a.pctConversaciones, p.pctConversaciones) : null,
      };
    });
    const sum = (k: 'contestadas' | 'conversaciones' | 'minAlo' | 'minConversaciones') => list.reduce((s, a) => s + a[k], 0);
    return { rows: list, totalAlo: pctMeta(sum('contestadas'), sum('minAlo')), totalConv: pctMeta(sum('conversaciones'), sum('minConversaciones')) };
  }, [current, rows, filters, desde, hasta]);

  const table = useMemo(() => {
    const list: any[] = tab === 'dias' ? [...dayRows] : [...delta.rows];
    list.sort((a, b) => {
      const x = a[sort.key];
      const y = b[sort.key];
      const cmp = typeof x === 'number' ? x - y : String(x ?? '').localeCompare(String(y ?? ''), 'es');
      return cmp * sort.dir || String(a.asesor).localeCompare(String(b.asesor), 'es');
    });
    return list;
  }, [tab, dayRows, delta, sort]);

  useEffect(() => setPage(0), [tab, filters, desde, hasta, sort]);

  const pages = Math.max(1, Math.ceil(table.length / PAGE_SIZE));
  const visible = table.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  const changeTab = (t: 'dias' | 'delta') => {
    setTab(t);
    setSort(t === 'dias' ? { key: 'fecha', dir: -1 } : { key: 'llamadas', dir: -1 });
  };

  const header = (key: string, label: string) => (
    <th className="px-3 py-2.5 font-bold whitespace-nowrap">
      <button type="button" className="flex items-center gap-1" onClick={() => setSort((s) => ({ key, dir: s.key === key ? (s.dir === 1 ? -1 : 1) : 1 }))}>
        {label}
        {sort.key === key && <span>{sort.dir === 1 ? '▲' : '▼'}</span>}
      </button>
    </th>
  );

  const cards = [
    { label: 'Total marcaciones', value: num(kpis.llamadas) },
    { label: 'Promedio marcaciones', value: num(kpis.promedioLlamadas) },
    { label: 'Total Alo', value: num(kpis.contestadas) },
    { label: 'Promedio de Alo', value: num(kpis.promedioContestadas) },
    { label: 'Total conversaciones', value: num(kpis.conversaciones) },
    { label: 'Promedio de WhatsApps', value: num(kpis.promedioConversaciones) },
    { label: 'Contactabilidad', value: `${Math.round(kpis.contactabilidad)}%` },
  ];

  const hasData = !!meta && Object.keys(meta.months).length > 0;

  return (
    <div className="max-w-7xl mx-auto space-y-5 animate-in fade-in duration-500">
      <div>
        <h2 className="text-2xl font-black text-secondary">Cumplimiento por Asesor</h2>
        <p className="text-xs text-muted-foreground font-medium mt-1">Alo y conversaciones contra la meta, según el CSV de Conectividad.</p>
      </div>

      {role === 'admin' && <UploadCard meta={meta} email={(user.email || '').toLowerCase()} onPublished={() => setReload((v) => v + 1)} />}

      {error && (
        <div className="flex items-center gap-2 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs font-bold text-amber-700 dark:text-amber-400">
          <AlertTriangle className="w-4 h-4 shrink-0" /> {error}
        </div>
      )}

      {!metaLoaded ? (
        <p className="text-sm text-muted-foreground font-medium">Cargando…</p>
      ) : !hasData ? (
        !error && (
          <div className="bg-card rounded-2xl card-shadow p-8 text-center text-sm text-muted-foreground font-medium">
            Todavía no hay datos publicados. {role === 'admin' ? 'Sube el CSV de Conectividad arriba.' : 'Pide al administrador que suba el CSV.'}
          </div>
        )
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {(['sucursal', 'asesor', 'supervisor'] as FilterKey[]).map((k) => (
              <MultiSelect key={k} label={FILTER_LABELS[k]} options={options[k]} selected={filters[k]} onChange={(v) => setFilters((f) => ({ ...f, [k]: v }))} />
            ))}
            <span className="text-xs font-bold text-muted-foreground ml-1">Periodo</span>
            <input type="date" value={desde} max={hasta} onChange={(e) => setDesde(e.target.value)} className="h-9 rounded-full border border-border bg-card px-3 text-xs font-bold" />
            <span className="text-xs text-muted-foreground">a</span>
            <input type="date" value={hasta} min={desde} onChange={(e) => setHasta(e.target.value)} className="h-9 rounded-full border border-border bg-card px-3 text-xs font-bold" />
            <MultiSelect label={FILTER_LABELS.cartera} options={options.cartera} selected={filters.cartera} onChange={(v) => setFilters((f) => ({ ...f, cartera: v }))} />
            {loading && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-7 gap-px rounded-2xl overflow-hidden bg-white/20">
            {cards.map((c) => (
              <div key={c.label} className="bg-primary text-white p-3">
                <p className="text-[10px] font-bold uppercase tracking-wide opacity-80">{c.label}</p>
                <p className="text-xl font-black mt-1 tabular-nums">{c.value}</p>
              </div>
            ))}
          </div>

          <div className="flex gap-2">
            <Button type="button" size="sm" variant={tab === 'dias' ? 'default' : 'outline'} onClick={() => changeTab('dias')} className={cn('rounded-full font-bold gap-1.5', tab === 'dias' && 'text-white')}>
              <CalendarCheck className="w-4 h-4" /> Cumplimiento Asesor
            </Button>
            <Button type="button" size="sm" variant={tab === 'delta' ? 'default' : 'outline'} onClick={() => changeTab('delta')} className={cn('rounded-full font-bold gap-1.5', tab === 'delta' && 'text-white')}>
              <TrendingUp className="w-4 h-4" /> Delta asesor
            </Button>
          </div>

          <section className="bg-card rounded-2xl card-shadow overflow-hidden">
            <p className="px-4 py-3 text-[11px] text-muted-foreground font-medium border-b border-border/50">
              {tab === 'dias'
                ? 'Una fila por asesor y por día, ya descontando la novedad. La variación son puntos frente al día equivalente del mes anterior.'
                : 'Compara el periodo filtrado contra el mismo rango del mes anterior (variación porcentual).'}
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="bg-secondary text-white text-[10px] uppercase tracking-wide">
                    {tab === 'dias' && header('fecha', 'Fecha')}
                    {header('sucursal', 'Sucursal asignada')}
                    {tab === 'dias' ? header('cartera', 'Cartera') : header('asesor', 'Asesor de cobranza')}
                    {tab === 'dias' ? header('asesor', 'Asesor de cobranza') : header('cartera', 'Cartera')}
                    {tab === 'dias' && header('novedad', 'Novedades')}
                    {header('pctAlo', '% Cumplimiento de "Alo"')}
                    {header('pctConversaciones', '% Cumplimiento de conversaciones')}
                  </tr>
                </thead>
                <tbody>
                  {visible.map((r) => (
                    <tr key={`${r.asesor}|${r.fecha ?? ''}`} className="border-t border-border/40 hover:bg-muted/20">
                      {tab === 'dias' && <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">{dateLabel(r.fecha)}</td>}
                      <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">{r.sucursal || '—'}</td>
                      <td className={cn('px-3 py-2 whitespace-nowrap', tab === 'dias' ? 'text-muted-foreground' : 'font-bold text-secondary')}>{tab === 'dias' ? r.cartera || '—' : r.asesor}</td>
                      <td className={cn('px-3 py-2 whitespace-nowrap', tab === 'dias' ? 'font-bold text-secondary' : 'text-muted-foreground')}>{tab === 'dias' ? r.asesor : r.cartera || '—'}</td>
                      {tab === 'dias' && <td className={cn('px-3 py-2 whitespace-nowrap', r.novedad === SIN_NOVEDADES ? 'text-muted-foreground' : 'font-bold text-secondary')}>{r.novedad}</td>}
                      <td className="px-3 py-2 whitespace-nowrap">
                        <Pct value={r.pctAlo} delta={r.deltaAlo} />
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <Pct value={r.pctConversaciones} delta={r.deltaConv} />
                      </td>
                    </tr>
                  ))}
                  {visible.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-3 py-8 text-center text-muted-foreground font-medium">
                        {loading ? 'Cargando…' : 'Sin datos para los filtros seleccionados.'}
                      </td>
                    </tr>
                  )}
                </tbody>
                {tab === 'delta' && visible.length > 0 && (
                  <tfoot>
                    <tr className="border-t-2 border-border bg-muted/30 font-black">
                      <td className="px-3 py-2" colSpan={3}>Total</td>
                      <td className="px-3 py-2">{Math.round(delta.totalAlo)}%</td>
                      <td className="px-3 py-2">{Math.round(delta.totalConv)}%</td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
            <div className="flex items-center justify-between px-4 py-3 border-t border-border/50 text-xs text-muted-foreground font-medium">
              <span>{num(table.length)} resultados</span>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" className="rounded-full" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
                  Anterior
                </Button>
                <span>Página {page + 1} de {pages}</span>
                <Button type="button" variant="outline" size="sm" className="rounded-full" disabled={page + 1 >= pages} onClick={() => setPage((p) => p + 1)}>
                  Siguiente
                </Button>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
