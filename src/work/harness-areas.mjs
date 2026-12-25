import { isDerivedView } from "#core/paths";
import { SCM_STORE } from "#core/snapshot";
import { p, t } from "#core/texts";
import { isOwnerAuthorityPath } from "#governance/owner-profile";
import { isDeliveryPath } from "#execution/delivery-input";
import { runtimeArea } from "#work/runtime-areas";
import { WORK_STORE_DRAFTS, isStorePath, isWorkStorePath } from "#work/store-journal";

/**
 * Quién escribe cada área de `.Nilo/` (I1, 21.1.0, #95): una sola tabla.
 *
 * Hasta 21.0.0 el gate de escritura trataba todo `.Nilo/` como «estado del
 * harness» y lo permitía, salvo el almacén de trabajo, las vistas derivadas y el
 * perfil del propietario, que eran excepciones sueltas. Un agente podía
 * reescribir con Edit una instantánea de `scm`, un claim o un hook, y nada lo
 * distinguía de lo que escribió la CLI. Cada fila dice si el área la redacta un
 * agente (`writer: "agent"`: lo que una guía, un prompt o un comando le manda
 * escribir) o sólo la cambia la CLI (`writer: "cli"`, con el comando que lo hace).
 * El gate la consulta; lo que no está declarado bajo `.Nilo/` se deniega, así que
 * un área nueva tiene que entrar aquí. La primera fila que casa decide.
 *
 * El gate sólo ve Edit, Write y NotebookEdit: lo que llega por Bash u otro
 * proceso lo detecta la lectura (el diario de cada almacén), no esta tabla.
 */
const under = (...prefixes) => (path) => prefixes.some((prefix) => (prefix.endsWith("/") ? path.startsWith(prefix) || `${path}/` === prefix : path === prefix));

/** De `runtime/`, sólo lo que declara su tabla (RT1, 1.8.0): lo demás es de nadie. */
const isRuntimeArea = (path) => { const [, name] = /^\.Nilo\/runtime(?:\/([^/]+))?/.exec(path) ?? [null, null]; return path === ".Nilo/runtime" || Boolean(name && runtimeArea(name)); };

const DRAFTS_HINT = t`Lo que redactas para un comando (--from) va en ${WORK_STORE_DRAFTS}.`;
const cli = (label, commands) => (path) => t`${path} es ${label}: sólo cambia con ${commands}. ${DRAFTS_HINT}`;

export const HARNESS_AREAS = Object.freeze([
  // Lo que redacta un agente.
  { id: "drafts", writer: "agent", match: under(WORK_STORE_DRAFTS), label: t("borradores que lee un comando (--from, --answers)") },
  { id: "human-gate-answers", writer: "agent", match: under(".Nilo/runtime/human-gate-answers.json"), label: t("respuestas del propietario para human-gate:answer") },
  // El fichero que entrega el rol, en la ruta que le da su encargo. El run y el registro que lo rodean son de la CLI.
  { id: "deliveries", writer: "agent", match: isDeliveryPath, label: t("el fichero que entregas con code:run:develop, code:run:debug, code:block:audit o code:block:diagnose") },
  { id: "evidence", writer: "agent", match: under(".Nilo/runtime/evidence/"), label: t("evidencia que citan los findings (--evidence)") },
  { id: "exploration-drafts", writer: "agent", match: under(".Nilo/exploration/drafts/"), label: t("hallazgos que registra explore:finding --from") },
  { id: "docs", writer: "agent", match: under(".Nilo/docs/"), label: t("la documentación del proyecto") },
  // Lo que produce un agente de otro proveedor en su run (E2, 21.2.0): su directorio de trabajo. El resto del run es de la CLI.
  { id: "external-output", writer: "agent", match: (path) => /^\.Nilo\/runtime\/external\/[^/]+\/out\//.test(path), label: t("lo que produjo un agente externo en su run") },
  // Lo que sólo cambia la CLI.
  { id: "owner", writer: "cli", match: (path, root) => isOwnerAuthorityPath(path, root),
    reason: (path) => t`${path} es el perfil del propietario (o su confirmación): sólo cambia con \`nilo owner:set\`.` },
  // Las vistas derivadas se regeneran desde el árbol y las units: editarlas a mano no cambia el plan y sí lo desincroniza.
  { id: "derived-views", writer: "cli", match: isDerivedView,
    reason: (path) => t`${path} es una vista derivada: se regenera desde .Nilo/work/queue y no es autoridad editable. Cambia el plan con nilo work:add, nilo work:update o nilo work:plan:write.` },
  // Units, árboles y su diario sólo cambian con sus comandos (I2, 10.0.0): editarlos a mano es lo que `WORK-STORE-OUT-OF-BAND` detecta después.
  { id: "work-store", writer: "cli", match: isWorkStorePath,
    reason: (path) => t(p`${path} es del almacén de trabajo: una unit o un árbol sólo cambian con nilo work:add, nilo work:update, nilo work:remove o nilo work:plan:write, `,
      p`y su estado con su run, sus claims y su historia. Redacta el fichero --from en ${WORK_STORE_DRAFTS}.`) },
  { id: "work", writer: "cli", match: under(".Nilo/work/"), reason: cli(t("el plan"), t("los comandos work:* y human-gate:*")) },
  { id: "scm", writer: "cli", match: (path) => isStorePath(path, SCM_STORE), reason: cli(t("el almacén de instantáneas (scm)"), t("nilo scm:commit o nilo scm:use")) },
  { id: "hooks", writer: "cli", match: under(".Nilo/hooks/"), reason: cli(t("un hook que genera Nilo"), "nilo agents:hooks:sync") },
  { id: "claims", writer: "cli", match: under(".Nilo/runtime/claims/", ".Nilo/runtime/reservations/"), reason: cli(t("un claim o una reserva"), t("nilo claim y los comandos code:run:*")) },
  { id: "code-runs", writer: "cli", match: under(".Nilo/runtime/code-runs/"), reason: cli(t("el run de una unit"), t("los comandos code:run:* y code:block:*")) },
  // El estado de cada proveedor externo (K3, 21.3.0): su pausa la escriben external:run y external:list, nadie a mano.
  { id: "external-providers", writer: "cli", match: under(".Nilo/runtime/external/providers/"), reason: cli(t("el estado de un proveedor externo (su pausa)"), t("nilo external:run o nilo external:list")) },
  { id: "unattended-sessions", writer: "cli", match: under(".Nilo/runtime/unattended/"), reason: cli(t("el registro de una sesión desatendida"), t("nilo wake y su supervisor")) },
  { id: "external-runs", writer: "cli", match: under(".Nilo/runtime/external/"), reason: cli(t("el registro de un run de agente externo"), "nilo external:run") },
  { id: "findings", writer: "cli", match: under(".Nilo/runtime/findings/", ".Nilo/runtime/finding-evidence/"),
    reason: cli(t("un finding o la evidencia que fija"), t("nilo finding:add, finding:resolve, finding:verify o finding:accept-limitation")) },
  // Lo que reprobó un bloque (RF1, 1.6.1), con lo que se prueba una comprobación nueva.
  { id: "failed-candidates", writer: "cli", match: under(".Nilo/runtime/failures/"), reason: cli(t("lo que reprobó un bloque o su revisión"), t("code:block:audit, failures:dismiss o failures:check")) },
  { id: "exploration", writer: "cli", match: under(".Nilo/exploration/"), reason: cli(t("la exploración"), t("los comandos explore:*")) },
  // La memoria (MEM1, 1.4.0): un agente la escribe por su comando, que rechaza secretos y repetidos y la deja buscable; el propietario puede editarla a mano.
  { id: "memory", writer: "cli", match: under(".Nilo/memory/"),
    reason: (path) => t`${path} es la memoria del proyecto: un agente la escribe con nilo memory:add (y la borra con nilo memory:remove), que comprueba secretos, fuentes y repetidos y la deja buscable con nilo memory:search.` },
  // Las notas (NT1, 1.4.0): lo que queda para después, por su comando, que rechaza secretos y les da número y estado.
  { id: "notes", writer: "cli", match: under(".Nilo/notes/"),
    reason: (path) => t`${path} es una nota del proyecto: un agente la escribe con nilo note:add (o --to N-NNN para ampliarla) y la cierra con nilo note:close, que rechazan secretos y la dejan buscable con nilo note:search.` },
  // El contrato de arquitectura (A1, 22.8.0): lo elige el propietario y ningún agente lo escribe.
  { id: "architecture", writer: "cli", match: under(".Nilo/architecture/"),
    reason: (path) => t(p`${path} es el contrato de arquitectura que eligió el propietario: sólo cambia con su respuesta del Human-Gate y nilo architecture:apply. `,
      "Si la tarea lo contradice, escálala: no se resuelve rompiéndolo.") },
  { id: "config", writer: "cli", match: under(".Nilo/config.json"),
    reason: cli(t("la configuración"), t("nilo scm:use, ui:paths, deploy:config, agents:autonomy, quality:validation:* o upgrade")) },
  { id: "installation", writer: "cli", match: under(".Nilo/manifest.json", ".Nilo/prompts/", ".Nilo/guides/", ".Nilo/roles/", ".Nilo/schema/", ".Nilo/upgrades/", ".Nilo/.gitignore"),
    reason: cli(t("parte de la instalación"), t("nilo upgrade --apply o nilo agents:integration --apply")) },
  { id: "current", writer: "cli", match: under(".Nilo/CURRENT.json", ".Nilo/HANDOFF.md", ".Nilo/context.lock.json"), reason: cli(t("el estado actual"), "nilo generate") },
  { id: "runtime", writer: "cli", match: (path) => under(".Nilo/sessions/")(path) || isRuntimeArea(path), reason: cli(t("estado que registran los comandos y los hooks de Nilo"), t("el comando que lo registra")) },
]);

const UNDECLARED = Object.freeze({ id: "undeclared", writer: "cli",
  reason: (path) => t(p`${path} no es un área declarada de .Nilo/: lo que escribe un agente va en ${WORK_STORE_DRAFTS}, .Nilo/runtime/evidence/UNIT/, `,
    ".Nilo/exploration/drafts/ o .Nilo/docs/; la memoria, con nilo memory:add; lo que queda para después, con nilo note:add; lo demás lo escribe la CLI.") });

/**
 * El área de `.Nilo/` de una ruta relativa al proyecto (o absoluta, para el
 * perfil global del propietario), o null si no es de `.Nilo/`. Bajo `.Nilo/`,
 * lo que ninguna fila declara es `undeclared`, que se deniega.
 */
export function harnessArea(projectPath, root = null) {
  const path = String(projectPath).replaceAll("\\", "/");
  const row = HARNESS_AREAS.find((area) => area.match(path, root));
  if (row) return row;
  return path === ".Nilo" || path.startsWith(".Nilo/") ? UNDECLARED : null;
}

/** El veredicto del gate para un área: lo redactable se permite, lo de la CLI se deniega con su comando. */
export function areaDecision(area, path) {
  if (area.writer === "agent") return { decision: "allow", area: area.id, reason: t`${path} es ${area.label}: lo redacta un agente` };
  return { decision: "deny", area: area.id, reason: area.reason(path) };
}
