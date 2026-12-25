import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { detectExternalAgent, listExternalAgents } from "#agents/external-agents";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { APPARMOR_PROFILE_TARGET, diagnoseConfinement } from "#agents/external-confinement";
import { readProviderState } from "#agents/external-providers";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, resolveProject } from "#core/paths";
import { technicalFragments } from "#core/plain-language";
import { fakeClis } from "./support/fake-cli.mjs";

/**
 * Una máquina falsa (#98): este host es Windows, y la causa de que el sandbox no
 * arranque se observa con hechos de Linux. `files` son los ficheros que se leen
 * (`/proc/sys/…`), `path` lo que resuelve `bwrap` en el PATH (ya con su ruta
 * real) y `probe` el código con que sale la prueba directa del ayudante.
 */
function fakeHost({ platform = "linux", files = {}, path = "/usr/bin/bwrap", probe = 1, present = [] } = {}) {
  const probes = [];
  return {
    probes,
    platform,
    read: async (file) => (Object.hasOwn(files, file) ? files[file] : null),
    exists: async (file) => present.includes(file),
    resolve: async (command) => (command === "bwrap" ? path : null),
    probe: async (helper, args) => { probes.push([helper, ...args]); return probe; },
  };
}

const RESTRICT = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const CLONE = "/proc/sys/kernel/unprivileged_userns_clone";
const MAX = "/proc/sys/user/max_user_namespaces";
/** Ubuntu 24.04 tal como lo trae: la restricción de AppArmor activa y los espacios de usuario permitidos. */
const UBUNTU = { [RESTRICT]: "1\n", [CLONE]: "1\n", [MAX]: "63209\n" };
const UNAVAILABLE = { status: "unavailable", command: "codex sandbox -- node --version", reason: "salió con código 1", output: "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted" };

test("la causa de que el sandbox no arranque sale de los hechos de la máquina, no del texto del error: una por combinación, o ninguna (#98)", async () => {
  const codex = EXTERNAL_AGENTS.codex;
  const cases = [
    { name: "Ubuntu con la restricción de AppArmor", host: { files: UBUNTU }, cause: "apparmor-userns-restricted" },
    { name: "espacios de usuario desactivados (Debian)", host: { files: { ...UBUNTU, [CLONE]: "0\n" } }, cause: "userns-disabled" },
    { name: "ningún espacio de usuario permitido", host: { files: { ...UBUNTU, [MAX]: "0\n" } }, cause: "userns-disabled" },
    { name: "sin la restricción ni otro bloqueo", host: { files: { ...UBUNTU, [RESTRICT]: "0\n" } }, cause: null },
    { name: "un kernel sin esos ajustes", host: { files: {} }, cause: null },
    { name: "el ayudante sí arranca: el fallo es otro", host: { files: UBUNTU, probe: 0 }, cause: null },
    { name: "sin bubblewrap en el PATH", host: { files: UBUNTU, path: null }, cause: null },
    { name: "fuera de Linux", host: { platform: "darwin", files: UBUNTU }, cause: null },
  ];
  for (const { name, host, cause } of cases) {
    const diagnosis = await diagnoseConfinement(codex, UNAVAILABLE, fakeHost(host));
    assert.equal(diagnosis?.cause ?? null, cause, name);
    // El texto del error no decide nada: con otro mensaje, la misma causa.
    const other = await diagnoseConfinement(codex, { ...UNAVAILABLE, output: "bwrap: setting up uid map: Permission denied" }, fakeHost(host));
    assert.equal(other?.cause ?? null, cause, `${name}, con otro mensaje`);
  }

  // El perfil es para la ruta real del ayudante, y nunca se ejecuta nada con privilegios: sólo se entrega.
  const real = await diagnoseConfinement(codex, UNAVAILABLE, fakeHost({ files: UBUNTU, path: "/opt/tools/bin/bwrap" }));
  assert.match(real.profile.text, /^profile bwrap \/opt\/tools\/bin\/bwrap flags=\(unconfined\) \{\n {2}userns,$/m);
  assert.match(real.profile.text, /^abi <abi\/4\.0>,$/m);
  assert.equal(real.profile.installs_to, APPARMOR_PROFILE_TARGET);
  assert.equal(real.helper, "/opt/tools/bin/bwrap");
  const debian = await diagnoseConfinement(codex, UNAVAILABLE, fakeHost({ files: { ...UBUNTU, [CLONE]: "0\n" } }));
  assert.equal(debian.profile, undefined, "un perfil no arregla espacios de usuario desactivados");
  assert.deepEqual(debian.settings, ["kernel.unprivileged_userns_clone=1"]);

  // Sin comprobación fallida no hay diagnóstico ni prueba del ayudante.
  for (const check of [null, { status: "enforced", command: "x" }, { status: "unverified", command: "x", reason: "no respondió" }]) {
    const host = fakeHost({ files: UBUNTU });
    assert.equal(await diagnoseConfinement(codex, check, host), null);
    assert.deepEqual(host.probes, []);
  }
  // Una CLI sin ayudante declarado (Claude no confina con sandbox) no se diagnostica.
  assert.equal(await diagnoseConfinement(EXTERNAL_AGENTS.claude, UNAVAILABLE, fakeHost({ files: UBUNTU })), null);
});

test("external:list dice por qué no arranca el aislamiento y deja preparado el perfil con los pasos, que Nilo no ejecuta; el estado del proveedor lo guarda (#98)", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nilo confinement "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Confinement" }));
  const root = await resolveProject(created);
  const { env } = await fakeClis(directory, ["codex", "claude"]);
  const broken = { ...env, FAKE_CLI_SANDBOX_EXIT: "1" };

  // Sin proyecto, la detección ya dice la causa.
  const detected = await detectExternalAgent("codex", { env: broken, host: fakeHost({ files: UBUNTU }) });
  assert.equal(detected.confinement_check.cause, "apparmor-userns-restricted");

  const host = fakeHost({ files: UBUNTU });
  const codex = (await listExternalAgents({ project: root, env: broken, host })).agents.find((agent) => agent.provider === "codex");
  const check = codex.confinement_check;
  assert.equal(check.status, "unavailable");
  assert.equal(check.cause, "apparmor-userns-restricted");
  assert.match(check.why, /AppArmor/);
  assert.deepEqual(host.probes, [["/usr/bin/bwrap", ...EXTERNAL_AGENTS.codex.confinementCheck.helper.linux.probe.args]]);
  const { remedy } = check;
  const profile = join(root, remedy.profile_file);
  assert.match(await readFile(profile, "utf8"), /profile bwrap \/usr\/bin\/bwrap flags=\(unconfined\)/);
  assert.equal(remedy.installs_to, APPARMOR_PROFILE_TARGET);
  // Los pasos: validar, instalar, cargar y volver a observar; y cómo deshacerlo.
  assert.equal(remedy.steps.length, 4);
  assert.match(remedy.steps[0], /^apparmor_parser -Q -K ".*apparmor-bwrap"$/);
  assert.match(remedy.steps[1], /^sudo install -m 644 -o root -g root ".*apparmor-bwrap" \/etc\/apparmor\.d\/bwrap$/);
  assert.equal(remedy.steps[2], "sudo apparmor_parser -r /etc/apparmor.d/bwrap");
  assert.equal(remedy.steps[3], "nilo external:list");
  assert.deepEqual(remedy.undo, ["sudo apparmor_parser -R /etc/apparmor.d/bwrap", "sudo rm /etc/apparmor.d/bwrap"]);
  // Los riesgos de cada salida, para el propietario: en palabras corrientes.
  assert.deepEqual(Object.keys(remedy.risks), ["remedy", "system_wide", "unconfined"]);
  assert.deepEqual(Object.values(remedy.risks).flatMap(technicalFragments), []);
  const state = await readProviderState(root, "codex");
  assert.deepEqual(state.confinement_cause, { cause: "apparmor-userns-restricted", profile_file: remedy.profile_file });

  // Si ya hay un fichero en el destino, no se propone sobrescribirlo: se revisa.
  const taken = (await listExternalAgents({ project: root, env: broken, host: fakeHost({ files: UBUNTU, present: [APPARMOR_PROFILE_TARGET] }) }))
    .agents.find((agent) => agent.provider === "codex").confinement_check.remedy;
  assert.equal(taken.steps.some((step) => step.includes("install")), false);
  assert.match(taken.steps[0], /ya existe.*revísalo/);

  // Espacios de usuario desactivados: el arreglo es el ajuste, que vale para toda la máquina, y no se escribe perfil.
  const disabled = (await listExternalAgents({ project: root, env: broken, host: fakeHost({ files: { ...UBUNTU, [CLONE]: "0\n" } }) }))
    .agents.find((agent) => agent.provider === "codex").confinement_check;
  assert.equal(disabled.cause, "userns-disabled");
  assert.equal(disabled.remedy.profile_file, undefined);
  assert.equal(disabled.remedy.steps[0], "sudo sysctl -w kernel.unprivileged_userns_clone=1");
  assert.equal((await readProviderState(root, "codex")).confinement_cause.cause, "userns-disabled");

  // Con el sandbox sano: ni diagnóstico, ni prueba del ayudante, y el estado olvida la causa.
  const healthy = fakeHost({ files: UBUNTU });
  const fixed = (await listExternalAgents({ project: root, env, host: healthy })).agents.find((agent) => agent.provider === "codex");
  assert.deepEqual(fixed.confinement_check, { status: "enforced", command: "codex sandbox -- node --version" });
  assert.deepEqual(healthy.probes, []);
  assert.equal((await readProviderState(root, "codex")).confinement_cause, null);
  // Una causa desconocida no inventa arreglo.
  const unknown = (await listExternalAgents({ project: root, env: broken, host: fakeHost({ files: { ...UBUNTU, [RESTRICT]: "0\n" } }) }))
    .agents.find((agent) => agent.provider === "codex").confinement_check;
  assert.equal(unknown.cause, null);
  assert.equal(unknown.remedy, undefined);
  assert.equal(await exists(profile), true, "el perfil preparado se queda: lo puede estar usando el administrador");
});
