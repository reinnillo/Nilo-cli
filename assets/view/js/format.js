// Textos, estados e iconos de la vista (I1, 18.1.0). Cada estado tiene tono, icono y palabra.

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ESCAPES[char]);

const ICONS = {
  home: '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 13l9 5 9-5"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><circle cx="17.5" cy="9" r="2.5"/><path d="M17 14c2.6.2 4.5 2.2 4.5 5"/>',
  pulse: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  scale: '<path d="M12 3v18"/><path d="M5 7h14"/><path d="M5 7l-3 7a3 3 0 006 0z"/><path d="M19 7l-3 7a3 3 0 006 0z"/>',
  folder: '<path d="M3 6.5A1.5 1.5 0 014.5 5H9l2 2h8.5A1.5 1.5 0 0121 8.5v9a1.5 1.5 0 01-1.5 1.5h-15A1.5 1.5 0 013 17.5z"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  play: '<circle cx="12" cy="12" r="8.5"/><path d="M10 8.5l5 3.5-5 3.5z"/>',
  circle: '<circle cx="12" cy="12" r="8"/>',
  block: '<circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/>',
  minus: '<circle cx="12" cy="12" r="8.5"/><path d="M8 12h8"/>',
  alert: '<path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5"/><path d="M12 17.5v.5"/>',
  question: '<circle cx="12" cy="12" r="8.5"/><path d="M9.5 9.5a2.5 2.5 0 114 2c-1 .7-1.5 1.2-1.5 2.5"/><path d="M12 17v.5"/>',
  rocket: '<path d="M12 15l-3-3c1.5-4.5 4.5-7.5 10-8-.5 5.5-3.5 8.5-7 11z"/><path d="M9 12l-3.5.5L4 15l4 1"/><path d="M12 15l-.5 3.5L9 20l-1-4"/>',
  shield: '<path d="M12 3l7.5 3v6c0 4.5-3.3 7.8-7.5 9-4.2-1.2-7.5-4.5-7.5-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
  bug: '<rect x="7" y="8" width="10" height="12" rx="5"/><path d="M12 8V5"/><path d="M4 13h3M17 13h3M5 8l2.5 2M19 8l-2.5 2M5 19l2.5-2M19 19l-2.5-2"/>',
  map: '<path d="M9 4L3 6.5v13.5L9 17.5l6 2.5 6-2.5V4L15 6.5z"/><path d="M9 4v13.5M15 6.5V20"/>',
  send: '<path d="M4 12l16-8-6 16-3-6.5z"/>',
  brain: '<path d="M9 4a3 3 0 00-3 3 3 3 0 00-2 5 3 3 0 002 5 3 3 0 006 0V4.5A1 1 0 0011 4z"/><path d="M15 4a3 3 0 013 3 3 3 0 012 5 3 3 0 01-2 5 3 3 0 01-6 0"/>',
  compass: '<circle cx="12" cy="12" r="8.5"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>',
  file: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5.5A1.5 1.5 0 0014.5 4h-9A1.5 1.5 0 004 5.5v9A1.5 1.5 0 005.5 16H8"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
  moon: '<path d="M20 14.5A8 8 0 019.5 4a8 8 0 1010.5 10.5z"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  chevron: '<path d="M9 6l6 6-6 6"/>',
  star: '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8-4.3-4.1 5.9-.9z"/>',
  refresh: '<path d="M20 11a8 8 0 00-14.5-4.5L4 8"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0014.5 4.5L20 16"/><path d="M20 20v-4h-4"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>',
  chart: '<path d="M4 20V4"/><path d="M4 20h16"/><path d="M8 16v-5M12 16V8M16 16v-3M20 16V6"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
};
const icon = (name, extra = "") => `<svg class="icon ${extra}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ICONS.circle}</svg>`;

// Estado de una unit o de un nodo del árbol.
const UNIT_STATUS = {
  READY: { label: t("Lista"), tone: "ready", icon: "circle" },
  ACTIVE: { label: t("En curso"), tone: "active", icon: "play" },
  IN_PROGRESS: { label: t("En curso"), tone: "active", icon: "play" },
  AWAITING_AUDIT: { label: t("Espera auditoría"), tone: "waiting", icon: "clock" },
  AWAITING_SECURITY_RETEST: { label: t("Espera retest"), tone: "waiting", icon: "clock" },
  BLOCKED: { label: t("Bloqueada"), tone: "blocked", icon: "block" },
  DONE: { label: t("Hecha"), tone: "done", icon: "check" },
  REMOVED: { label: t("Retirada"), tone: "muted", icon: "minus" },
};
// Estado del ciclo de código de una unit.
const RUN_STATE = {
  PENDING: { label: t("Sin empezar"), tone: "ready", icon: "circle" },
  DEVELOPING: { label: t("Desarrollando"), tone: "active", icon: "play" },
  AUDITING: { label: t("Auditando"), tone: "waiting", icon: "shield" },
  ESCALATED: { label: t("Escalada"), tone: "blocked", icon: "alert" },
  DEBUGGING: { label: t("Depurando"), tone: "active", icon: "bug" },
  COMPLETED: { label: t("Completada"), tone: "done", icon: "check" },
  FAILED: { label: t("Por decidir"), tone: "blocked", icon: "block" },
};
const DELEGATION_STATUS = {
  PREPARED: { label: t("Preparada"), tone: "muted", icon: "clock" },
  DISPATCHED: { label: t("En curso"), tone: "active", icon: "play" },
  COMPLETED: { label: t("Terminada"), tone: "done", icon: "check" },
  BLOCKED: { label: t("Bloqueada"), tone: "blocked", icon: "block" },
  FAILED: { label: t("Fallida"), tone: "blocked", icon: "alert" },
};
const EXTERNAL_RUN_STATUS = {
  RUNNING: { label: t("Corriendo"), tone: "active", icon: "play" },
  COMPLETED: { label: t("Completado"), tone: "done", icon: "check" },
  EMPTY: { label: t("Sin producir"), tone: "waiting", icon: "alert" },
  EXHAUSTED: { label: t("Sin cupo"), tone: "waiting", icon: "clock" },
  AUTH: { label: t("Sin sesión"), tone: "blocked", icon: "alert" },
  UNAVAILABLE: { label: t("Servicio caído"), tone: "waiting", icon: "alert" },
  TIMED_OUT: { label: t("Sin tiempo"), tone: "waiting", icon: "clock" },
  INTERRUPTED: { label: t("Cortado"), tone: "blocked", icon: "block" },
  FAILED: { label: t("Falló"), tone: "blocked", icon: "block" },
};
const VERDICT = {
  PASS: { label: "PASS", tone: "done", icon: "check" },
  FAIL: { label: "FAIL", tone: "blocked", icon: "block" },
  BLOCKED: { label: t("Sin juicio"), tone: "waiting", icon: "alert" },
};
const PHASE_KIND = {
  exploracion: { label: t("Exploración"), icon: "compass" },
  planeacion: { label: t("Planeación"), icon: "map" },
  diseno: { label: t("Diseño"), icon: "star" },
  desarrollo: { label: t("Desarrollo"), icon: "layers" },
  verificacion: { label: t("Verificación"), icon: "shield" },
  entrega: { label: t("Entrega"), icon: "rocket" },
};
const ROLE = {
  orchestrator: { label: t("orquestador"), icon: "users" },
  developer: { label: "developer", icon: "layers" },
  "ui-ux": { label: "ui-ux", icon: "star" },
  explorer: { label: "explorer", icon: "map" },
  auditor: { label: "auditor", icon: "shield" },
  debugger: { label: "debugger", icon: "bug" },
  hack: { label: "hack", icon: "alert" },
};
const SEVERITY = { critica: t("Crítica"), alta: t("Alta"), media: t("Media"), baja: t("Baja") };
// Tipo de evento de la actividad: icono y nombre del filtro.
const ACTIVITY_ICON = { plan: "map", run: "layers", delegation: "send", audit: "shield", diagnosis: "bug", deploy: "rocket", live: "check", question: "question", answer: "check", exploration: "compass" };
const ACTIVITY_LABEL = { plan: t("Plan"), run: t("Código"), delegation: t("Delegaciones"), audit: t("Auditorías"), diagnosis: t("Diagnósticos"), deploy: t("Despliegues"), live: t("Pruebas reales"), question: t("Preguntas"), answer: t("Respuestas"), exploration: t("Exploración") };

const meta = (table, key) => table[key] ?? { label: String(key ?? "—"), tone: "muted", icon: "circle" };
/** Un chip de estado; con `stateKey` (M3, 22.3.0), rebota cuando ese mismo chip cambia de estado. */
const chip = (table, key, { spin = false, stateKey = null } = {}) => {
  const entry = meta(table, key);
  const state = stateKey ? ` data-state-key="${esc(stateKey)}" data-state="${esc(key ?? "")}"` : "";
  return `<span class="chip tone-${entry.tone}"${state}>${icon(entry.icon, spin && entry.tone === "active" ? "spin" : "")}${esc(entry.label)}</span>`;
};
const roleLabel = (role) => meta(ROLE, role).label;
const kindLabel = (kind) => (kind ? meta(PHASE_KIND, kind).label : t("Sin tipo"));
const toneOfUnit = (status) => meta(UNIT_STATUS, status).tone;

// Tiempo
const toDate = (iso) => (iso ? new Date(iso) : null);
function ago(iso, now = Date.now()) {
  const date = toDate(iso);
  if (!date || Number.isNaN(date.getTime())) return "—";
  const seconds = Math.round((now - date.getTime()) / 1000);
  if (seconds < 45) return t("ahora mismo");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t`hace ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t`hace ${hours} h`;
  const days = Math.round(hours / 24);
  if (days < 30) return t`hace ${days} ${either(days === 1, "día", "días")}`;
  return date.toLocaleDateString(pageLocale);
}
const fullDate = (iso) => (iso ? new Date(iso).toLocaleString(pageLocale) : "");
const timeTag = (iso) => (iso ? `<time datetime="${esc(iso)}" title="${esc(fullDate(iso))}">${esc(ago(iso))}</time>` : "—");
function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))} s`;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min`;
}
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const percent = (part, total) => (total ? Math.round((part / total) * 100) : 0);
function compact(number) {
  if (!Number.isFinite(number)) return "—";
  if (number >= 1e6) return `${(number / 1e6).toFixed(1)} M`;
  if (number >= 1e3) return `${(number / 1e3).toFixed(1)} k`;
  return String(number);
}
const tokenTotal = (tokens) => Object.values(tokens ?? {}).reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0);

/** Un registro antiguo sin revisar puede guardar agentes vivos: la lista no se da por completa (C3, 21.0.0). */
function pendingReview(paths = []) {
  if (!paths.length) return "";
  const subject = paths.length === 1 ? t("Un registro antiguo de subagentes está") : t`${paths.length} registros antiguos de subagentes están`;
  return t(p`<div class="empty">${t`${icon("alert")} ${subject} sin revisar: esta lista puede estar incompleta.`} `,
    "Ejecuta <code>nilo upgrade --apply</code> y revisa los que no puedan verificarse.</div>");
}

const DEPLOY_STATUS = { DEPLOYED: { label: t("Publicado"), tone: "done", icon: "rocket" }, FAILED: { label: t("Falló el último"), tone: "blocked", icon: "rocket" }, PENDING: { label: t("Por publicar"), tone: "waiting", icon: "rocket" },
  UNVERIFIED: { label: t("Publicado, sin probar"), tone: "waiting", icon: "rocket" }, LIVE_FAILED: { label: t("Publicado, y su prueba falló"), tone: "blocked", icon: "rocket" } };
// Cambios de estado que trae cada aviso en vivo (E1, 22.2.0): qué entidad, de qué estado a cuál y adónde lleva.
const CHANGE_ENTITY = {
  initiative: { label: "Initiative", route: "trabajo", table: UNIT_STATUS },
  phase: { label: t("Fase"), route: "trabajo", table: UNIT_STATUS },
  block: { label: t("Bloque"), route: "trabajo", table: UNIT_STATUS },
  unit: { label: "Unit", route: "trabajo", table: UNIT_STATUS },
  code_run: { label: t("Ciclo"), route: "trabajo", table: RUN_STATE },
  delegation: { label: t("Delegación"), route: "agentes", table: DELEGATION_STATUS },
  external_run: { label: t("Run externo"), route: "agentes", table: EXTERNAL_RUN_STATUS },
  question: { label: t("Pregunta"), route: "decisiones", table: { OPEN: { label: t("Abierta"), tone: "waiting", icon: "question" } } },
  subagent: { label: t("Subagente"), route: "agentes", table: { LIVE: { label: t("Vivo"), tone: "active", icon: "play" }, STALE: { label: t("Caído"), tone: "muted", icon: "minus" } } },
  deploy: { label: t("Despliegue"), route: "ahora", table: DEPLOY_STATUS },
};
// Lo que significa que una entidad aparezca o deje de estar.
const CHANGE_GONE = { question: t("Respondida"), subagent: t("Terminó"), delegation: t("Retirada"), external_run: t("Fuera de la lista") };

/** Una palabra para el valor de un campo cambiado: el estado de su tabla, la ronda o el veredicto. */
function changeValue(change, value) {
  if (value === null || value === undefined) return change.from === null ? "—" : CHANGE_GONE[change.entity] ?? t("Retirada");
  if (change.field === "round") return t`ronda ${value}`;
  if (change.field === "audit") return meta(VERDICT, value).label;
  return meta(CHANGE_ENTITY[change.entity]?.table ?? {}, value).label;
}

/** El cambio en una línea: «Unit U-1 · En curso → Hecha»; si aparece, sólo su estado. */
function changeText(change) {
  const entity = CHANGE_ENTITY[change.entity]?.label ?? change.entity;
  const field = change.field === "audit" ? t(" · auditoría") : "";
  const states = change.from === null ? changeValue(change, change.to) : `${changeValue(change, change.from)} → ${changeValue(change, change.to)}`;
  return `${entity} ${change.label ?? change.id}${field} · ${states}`;
}

/** Adónde lleva un cambio: la unit en el árbol, o la vista de su entidad. */
function changeHref(change) {
  if (change.entity === "unit" || change.entity === "code_run") return `#/trabajo?unit=${encodeURIComponent(change.id)}`;
  return `#/${CHANGE_ENTITY[change.entity]?.route ?? "ahora"}`;
}
