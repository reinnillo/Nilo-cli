import { access, readFile, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { exists } from "#core/paths";
import { p, t } from "#core/texts";
import { insideWall } from "#core/wall";

/**
 * Por qué no arranca el sandbox de una CLI externa y cómo se arregla (#98, 21.4.0).
 *
 * Desde 21.2.1 Nilo observa *que* el sandbox no arranca (`confinementCheck`);
 * aquí vive el *porqué*, con hechos de la máquina y nunca con el texto del error,
 * que cambia con cada versión de bubblewrap y repite «Operation not permitted»
 * por causas distintas. Un vocabulario cerrado de causas, cada una con su
 * arreglo; un caso que no encaja deja la causa en null y no inventa receta.
 * Nilo prepara el arreglo y lo entrega: no ejecuta nada con privilegios.
 */

/** Donde el administrador instala el perfil de AppArmor del ayudante: el patrón de `/etc/apparmor.d/code` en Ubuntu. */
export const APPARMOR_PROFILE_TARGET = "/etc/apparmor.d/bwrap";

/** El límite de lo que Nilo lanza desde un turno de chat: el encierro en el que ya está (CH2, 1.7.5). */
export const CHAT_WALL = "chat-wall";

const SYSCTL = Object.freeze({
  restrict: "/proc/sys/kernel/apparmor_restrict_unprivileged_userns",
  clone: "/proc/sys/kernel/unprivileged_userns_clone",
  max: "/proc/sys/user/max_user_namespaces",
});

/**
 * La máquina real. `run` es el que arranca procesos (`runCli`): se inyecta para
 * no importar el catálogo, que a su vez importa este módulo.
 */
export function systemHost({ run }) {
  return Object.freeze({
    platform: process.platform,
    walled: insideWall,
    read: async (file) => ((await exists(file)) ? readFile(file, "utf8") : null),
    exists,
    /** El ejecutable en el PATH, con su ruta real: un enlace simbólico se resuelve, que es a lo que se ata un perfil. */
    resolve: async (command, env = process.env) => {
      for (const directory of String(env.PATH ?? "").split(delimiter).filter(Boolean)) {
        const candidate = join(directory, command);
        if (!(await exists(candidate))) continue;
        const executable = await access(candidate, constants.X_OK).then(() => true, () => false);
        if (executable) return realpath(candidate);
      }
      return null;
    },
    probe: async (helper, args, { env = process.env, timeoutMs = 20_000 } = {}) => (await run(helper, args, { env, timeoutMs })).code,
  });
}

/** Un ajuste de `/proc/sys` como texto sin espacios, o null si el kernel no lo tiene. */
const sysctl = async (host, file) => {
  const value = await host.read(file);
  return value === null ? null : String(value).trim();
};

const RISK_UNCONFINED = t("Trabajar sin aislamiento deja al agente con todos los permisos de tu usuario en esta máquina.");

/**
 * La causa de que el sandbox no arranque, o null si la comprobación no falló, la
 * CLI no declara qué usa por debajo en esta plataforma o los hechos no dicen una
 * causa conocida. La prueba directa del ayudante separa su bloqueo del de la
 * CLI: si el ayudante crea su espacio aislado, el fallo es otro.
 */
export async function diagnoseConfinement(agent, check, host, { env = process.env, timeoutMs = 20_000 } = {}) {
  if (check?.status !== "unavailable") return null;
  const helper = agent.confinementCheck?.helper?.[host.platform];
  if (!helper) return null;
  const path = await host.resolve(helper.command, env);
  if (!path) return null;
  if (await host.probe(path, helper.probe.args, { env, timeoutMs }) === 0) return null;
  // Primero lo que ningún perfil arregla: los espacios de usuario cerrados para todos.
  const settings = [
    ...(await sysctl(host, SYSCTL.clone) === "0" ? ["kernel.unprivileged_userns_clone=1"] : []),
    ...(await sysctl(host, SYSCTL.max) === "0" ? ["user.max_user_namespaces=15000"] : []),
  ];
  if (settings.length) {
    return { cause: "userns-disabled", helper: path, settings,
      why: t`esta máquina no deja a los programas sin privilegios crear espacios de usuario (${settings.map((setting) => setting.split("=")[0]).join(", ")}), y ${helper.command} los necesita para aislar` };
  }
  if (await sysctl(host, SYSCTL.restrict) === "1") {
    return { cause: "apparmor-userns-restricted", helper: path,
      why: t`AppArmor (kernel.apparmor_restrict_unprivileged_userns=1, lo normal desde Ubuntu 23.10) sólo deja crear espacios de usuario a los programas con un perfil que lo permita, y ${path} no lo tiene`,
      profile: { installs_to: APPARMOR_PROFILE_TARGET, text: apparmorProfile(path) },
      target_present: await host.exists(APPARMOR_PROFILE_TARGET) };
  }
  return null;
}

/** El perfil que el reportero de #98 verificó en Ubuntu 24.04: sólo amplía al ayudante; la restricción sigue para todo lo demás. */
function apparmorProfile(path) {
  return [
    t("# Preparado por Nilo: deja a bubblewrap crear sus espacios de usuario para aislar."),
    t("# La restricción de AppArmor sigue para el resto de programas."),
    "abi <abi/4.0>,",
    "include <tunables/global>",
    "",
    `profile bwrap ${path} flags=(unconfined) {`,
    "  userns,",
    "",
    "  include if exists <local/bwrap>",
    "}",
    "",
  ].join("\n");
}

/**
 * Qué pasa con un proveedor cuyo aislamiento no arranca y al que el propietario
 * no autorizó correr sin él: espera al arreglo de la máquina, y la siguiente
 * detección lo ve. La misma frase en `external:run` y en `next`.
 */
export const awaitingFix = (profileFile = null) => t(p`espera al arreglo de la máquina${profileFile ? t` que Nilo dejó preparado en ${profileFile}` : ""}: `,
  "cuando quien administra la máquina lo aplique, nilo external:list lo vuelve a observar y se usa aislado");

/**
 * Lo que el administrador hace con un diagnóstico: los pasos (texto, no se
 * ejecutan), cómo deshacerlo y el riesgo de cada salida en palabras corrientes.
 * `profileFile` es dónde Nilo dejó el perfil (absoluta) y `shown`, cómo se
 * nombra en el resultado (relativa al proyecto).
 */
export function confinementRemedy(diagnosis, { profileFile = null, shown = null } = {}) {
  if (diagnosis.cause === "userns-disabled") {
    return { steps: [...diagnosis.settings.map((setting) => `sudo sysctl -w ${setting}`), "nilo external:list"],
      undo: diagnosis.settings.map((setting) => `sudo sysctl -w ${setting.split("=")[0]}=0`),
      risks: { remedy: t("Activar ese ajuste vale para toda la máquina: cualquier programa podrá crear espacios aislados, como en la mayoría de sistemas."),
        unconfined: RISK_UNCONFINED } };
  }
  const target = diagnosis.profile.installs_to;
  const steps = diagnosis.target_present
    ? [t`${target} ya existe: revísalo antes de nada; Nilo no propone sobrescribirlo. El perfil que haría falta está en ${profileFile ? `"${profileFile}"` : t("la respuesta")}.`, "nilo external:list"]
    : [`apparmor_parser -Q -K "${profileFile}"`, t`sudo install -m 644 -o root -g root "${profileFile}" ${target}`, `sudo apparmor_parser -r ${target}`, "nilo external:list"];
  return { ...(shown ? { profile_file: shown } : {}), installs_to: target, steps,
    undo: [`sudo apparmor_parser -R ${target}`, `sudo rm ${target}`],
    risks: {
      remedy: t("El perfil sólo deja al programa con que el agente se aísla crear sus espacios aislados; la protección sigue igual para todo lo demás."),
      system_wide: t("Quitar esa protección para toda la máquina la quita a todos los programas: no hace falta."),
      unconfined: RISK_UNCONFINED,
    } };
}
