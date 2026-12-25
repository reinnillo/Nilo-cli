import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exists, resolveProject } from "#core/paths";
import { autonomyStatus, installAutonomy, setInspection, uninstallAutonomy } from "#autonomy/autonomy";
import { UNATTENDED_ENV, assertInspectionAllowed, machinePaths, machineProblems, parseAccount, projectInspection, readMachine, wakeSwitch } from "#autonomy/machine";
import { autonomyTimer, parseLinger } from "#autonomy/timer";
import { providerAccount } from "#agents/external-providers";
import { provenInstall } from "./support/autonomy.mjs";

async function machineFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo machine "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, "home");
  const env = { NILO_HOME: join(directory, "nilo-home"), USER: "nilo-test" };
  const projects = [];
  for (const name of ["uno", "dos"]) { await mkdir(join(directory, name)); projects.push(await resolveProject(join(directory, name))); }
  const calls = [];
  const run = (command, args) => { calls.push([command, ...args].join(" ")); return { code: 0, stdout: "", stderr: "" }; };
  return { directory, home, env, projects, calls, run };
}

const listTree = async (path) => ((await exists(path)) ? (await readdir(path, { recursive: true })).sort() : []);

test("los tres timers tienen su forma: systemd con Persistent=true, la tarea del Programador de tareas y el agente de launchd (M1)", () => {
  const options = { home: "/home/ana", niloHome: "/home/ana/.nilo", node: "/usr/bin/node", cli: "/opt/nilo/bin/nilo.mjs", intervalMinutes: 15 };
  const linux = autonomyTimer({ ...options, platform: "linux" });
  assert.equal(linux.kind, "systemd");
  const [service, timer] = linux.files;
  assert.match(service.path.replaceAll("\\", "/"), /\.config\/systemd\/user\/nilo-wake\.service$/);
  assert.match(service.content, /^Type=oneshot$/m);
  assert.match(service.content, /^ExecStart="\/usr\/bin\/node" "\/opt\/nilo\/bin\/nilo\.mjs" wake$/m);
  assert.match(service.content, /^Environment="NILO_HOME=\/home\/ana\/\.nilo"$/m);
  assert.match(timer.content, /^OnCalendar=\*:0\/15$/m);
  assert.match(timer.content, /^Persistent=true$/m, "un tick perdido con la máquina apagada corre al encenderla");
  assert.match(timer.content, /^WantedBy=timers\.target$/m);
  assert.deepEqual(linux.enable.map(([command, args]) => [command, ...args].join(" ")), ["systemctl --user daemon-reload", "systemctl --user enable --now nilo-wake.timer"]);

  const windows = autonomyTimer({ ...options, platform: "win32" });
  assert.equal(windows.kind, "schtasks");
  assert.deepEqual(windows.files, []);
  assert.deepEqual(windows.enable[0], ["schtasks", ["/Create", "/TN", "Nilo\\wake", "/SC", "MINUTE", "/MO", "15", "/TR", '"/usr/bin/node" "/opt/nilo/bin/nilo.mjs" wake', "/F"]]);
  assert.deepEqual(windows.disable[0], ["schtasks", ["/Delete", "/TN", "Nilo\\wake", "/F"]]);

  const mac = autonomyTimer({ ...options, platform: "darwin" });
  assert.equal(mac.kind, "launchd");
  assert.match(mac.files[0].path.replaceAll("\\", "/"), /Library\/LaunchAgents\/dev\.nilo\.wake\.plist$/);
  assert.match(mac.files[0].content, /<key>StartInterval<\/key><integer>900<\/integer>/);
  assert.match(mac.files[0].content, /<string>wake<\/string>/);
  assert.throws(() => autonomyTimer({ ...options, platform: "aix" }), /AUTONOMY-PLATFORM-UNSUPPORTED/);
});

test("instalar registra el proyecto con su cuenta y deja la autonomía apagada; reinstalar no duplica; desinstalar deja la máquina como estaba (M1)", async (t) => {
  const data = await machineFixture(t);
  const before = { home: await listTree(data.home), nilo: await listTree(data.env.NILO_HOME) };
  const install = (project, account, type = "server") => installAutonomy({ prove: provenInstall, project, type, account, env: data.env, platform: "linux", home: data.home, run: data.run });
  const installed = await install(data.projects[0], "claude:cuenta-a");
  assert.equal(installed.status, "installed");
  assert.match(installed.autonomy, /apagada: instalar no la activa/);
  assert.equal(await exists(machinePaths(data.env).autonomy), false, "instalar no activa la autonomía");
  assert.equal(await exists(join(data.home, ".config", "systemd", "user", "nilo-wake.timer")), true);
  // Reinstalar: el mismo proyecto no se duplica, los mismos ficheros se reescriben.
  await install(data.projects[0], "claude:cuenta-b");
  await install(data.projects[1], "codex:default");
  const registered = await readMachine(data.env);
  assert.deepEqual(registered.projects.map((entry) => [entry.root, entry.account]), [[data.projects[0], "claude:cuenta-b"], [data.projects[1], "codex:default"]]);
  assert.equal(data.calls.filter((call) => call === "systemctl --user enable --now nilo-wake.timer").length, 3);
  assert.equal((await readFile(join(data.env.NILO_HOME, "machine.json"), "utf8")).includes("TOKEN"), false);
  // Con nombre y sin nada en su fichero, la que se usa de verdad es la que la CLI tenga (MC2, 1.7.3).
  assert.equal(await providerAccount(data.projects[0], "claude", { env: data.env }), "default");
  await mkdir(machinePaths(data.env).accounts, { recursive: true });
  await writeFile(join(machinePaths(data.env).accounts, "claude@cuenta-b.env"), "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-falso\n");
  // La cuenta del proyecto es la del proveedor que la tiene; otro proveedor usa default.
  assert.equal(await providerAccount(data.projects[0], "claude", { env: data.env }), "cuenta-b");
  assert.equal(await providerAccount(data.projects[0], "codex", { env: data.env }), "default");

  await rm(machinePaths(data.env).accounts, { recursive: true });

  const status = await autonomyStatus({ env: data.env, platform: "linux", home: data.home, run: data.run });
  assert.equal(status.installed, true);
  assert.equal(status.timer.installed, true);
  assert.equal(status.projects.length, 2);

  assert.equal((await uninstallAutonomy({ prove: provenInstall, project: data.projects[0], env: data.env, platform: "linux", home: data.home, run: data.run })).status, "project-removed");
  assert.equal(await exists(join(data.home, ".config", "systemd", "user", "nilo-wake.timer")), true, "el otro proyecto lo sigue usando");
  const removed = await uninstallAutonomy({ prove: provenInstall, project: data.projects[1], env: data.env, platform: "linux", home: data.home, run: data.run });
  assert.equal(removed.status, "uninstalled");
  assert.ok(data.calls.includes("systemctl --user disable --now nilo-wake.timer"));
  assert.deepEqual((await listTree(data.home)).filter((entry) => /nilo-wake/.test(entry)), []);
  assert.equal(await exists(machinePaths(data.env).machine), false);
  assert.deepEqual((await listTree(data.env.NILO_HOME)).filter((entry) => !before.nilo.includes(entry)), []);
});

test("una cuenta es PROVEEDOR:NOMBRE, el registro se valida y una sesión desatendida no instala (M1)", async (t) => {
  const data = await machineFixture(t);
  assert.deepEqual(parseAccount("claude:cuenta-a"), { provider: "claude", name: "cuenta-a", key: "claude:cuenta-a" });
  for (const bad of ["cuenta-a", "gemini:x", "claude:", "claude:a b", "claude:../x"]) assert.throws(() => parseAccount(bad), /AUTONOMY-ACCOUNT-INVALID/);
  assert.deepEqual(machineProblems({ type: "laptop", projects: [] }), ["type es server o pc"]);
  assert.match(machineProblems({ type: "pc", projects: [{ root: "/a", account: "claude:x" }, { root: "/a", account: "codex:y" }] }).join(";"), /repite un proyecto/);
  await assert.rejects(installAutonomy({ prove: provenInstall, project: data.projects[0], account: "claude:x", env: data.env, platform: "linux", home: data.home, run: data.run }), /AUTONOMY-TYPE-REQUIRED/);
  await assert.rejects(installAutonomy({ prove: provenInstall, project: data.projects[0], type: "pc", account: "claude:x", env: { ...data.env, NILO_UNATTENDED: "wake-1" }, platform: "linux", home: data.home, run: data.run }),
    /AUTONOMY-UNATTENDED-FORBIDDEN/);
  // Un timer que no se puede activar es un error con su salida, no un éxito.
  const failing = (command) => (command === "systemctl" ? { code: 1, stdout: "", stderr: "Failed to connect to bus" } : { code: 0, stdout: "Linger=yes\n", stderr: "" });
  await assert.rejects(installAutonomy({ prove: provenInstall, project: data.projects[0], type: "server", account: "claude:x", env: data.env, platform: "linux", home: data.home, run: failing }),
    /AUTONOMY-TIMER-FAILED: `systemctl --user daemon-reload` salió con 1: Failed to connect to bus/);
});

test("el apagado de administrador sale del entorno del timer o de NILO_HOME/autonomy.env (M1)", async (t) => {
  const data = await machineFixture(t);
  assert.equal((await wakeSwitch(data.env)).disabled, false);
  assert.equal((await wakeSwitch({ ...data.env, NILO_WAKE_DISABLED: "1" })).disabled, true);
  await mkdir(data.env.NILO_HOME, { recursive: true });
  await writeFile(machinePaths(data.env).environment, "# del propietario\nexport NILO_WAKE_DISABLED=\"1\"\n", "utf8");
  const switched = await wakeSwitch(data.env);
  assert.equal(switched.disabled, true);
  assert.equal(switched.source, machinePaths(data.env).environment);
  const status = await autonomyStatus({ env: data.env, platform: "linux", home: data.home, run: data.run });
  assert.equal(status.disabled.disabled, true);
});

test("el token de una cuenta avisa desde 30 días antes de su año y no antes, en el estado, doctor y el parte (Q2)", async (t) => {
  const { tokenExpiry } = await import("#autonomy/machine");
  const { doctor } = await import("#validation/doctor");
  const { absenceReport } = await import("#agents/relay");
  const { applyInstallPlan, buildInstallPlan } = await import("#install/install");
  const machine = { accounts: { "claude:cuenta-a": { token_created_at: "2026-01-10" } } };
  const day = (iso) => new Date(`${iso}T12:00:00Z`);
  assert.deepEqual([tokenExpiry(machine, "claude:cuenta-a", day("2026-12-10")).warn, tokenExpiry(machine, "claude:cuenta-a", day("2026-12-10")).days_left], [false, 31],
    "a 31 días, todavía no");
  const warned = tokenExpiry(machine, "claude:cuenta-a", day("2026-12-11"));
  assert.deepEqual([warned.warn, warned.expires_at, warned.days_left], [true, "2027-01-10", 30]);
  assert.match(tokenExpiry(machine, "claude:cuenta-a", day("2027-01-11")).why, /caducó el 2027-01-10/);
  assert.equal(tokenExpiry(machine, "claude:cuenta-b", day("2027-01-11")), null, "sin fecha registrada no se adivina");

  const data = await machineFixture(t);
  await applyInstallPlan(await buildInstallPlan({ project: data.projects[0], name: "Token" }));
  await assert.rejects(installAutonomy({ prove: provenInstall, project: data.projects[0], type: "server", account: "claude:cuenta-a", tokenCreated: "2026-02-30", env: data.env, platform: "linux", home: data.home, run: data.run }),
    /AUTONOMY-TOKEN-DATE/);
  const created = new Date(Date.now() - 340 * 86_400_000).toISOString().slice(0, 10);
  await installAutonomy({ prove: provenInstall, project: data.projects[0], type: "server", account: "claude:cuenta-a", tokenCreated: created, env: data.env, platform: "linux", home: data.home, run: data.run });
  assert.equal((await readMachine(data.env)).accounts["claude:cuenta-a"].token_created_at, created);
  assert.equal((await autonomyStatus({ env: data.env, platform: "linux", home: data.home, run: data.run })).projects[0].token.warn, true);
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = data.env.NILO_HOME;
  t.after(() => { if (previous === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous; });
  const check = (await doctor(data.projects[0])).checks.find((entry) => entry.id === "autonomy-token");
  assert.equal(check.status, "WARN");
  assert.match(check.detail, /caduca el .* \(en \d+ días\): renuévalo antes de esa fecha/);
  const report = await absenceReport({ project: data.projects[0] });
  assert.equal(report.token_warnings[0].account, "claude:cuenta-a");
});

test("la inspección la enciende y la apaga el propietario por proyecto: apagada sin campo y al instalar, reinstalar la conserva, se niega sin registro y en una sesión desatendida (E1, 21.7.0)", async (t) => {
  const { env, projects: [uno, dos], home, run } = await machineFixture(t);
  const install = (project) => installAutonomy({ prove: provenInstall, project, type: "server", account: "claude:default", env, platform: "linux", home, run });
  const now = new Date("2026-11-22T12:00:00.000Z");
  await assert.rejects(setInspection({ project: uno, enabled: true, env, now }), /AUTONOMY-NOT-REGISTERED: .*nilo autonomy:install/);
  await install(uno);
  assert.equal((await readMachine(env)).projects[0].inspect, undefined, "instalar no la enciende");
  assert.deepEqual(await projectInspection(uno, env), { registered: true, enabled: false, changed_at: null });
  assert.deepEqual(await projectInspection(dos, env), { registered: false, enabled: false, changed_at: null });

  const on = await setInspection({ project: uno, enabled: true, env, now });
  assert.equal(on.status, "on");
  assert.equal(on.changed, true);
  assert.match(on.why, /aunque la autonomía de initiatives esté apagada/, "su interruptor basta (AU2, 1.3.0)");
  assert.deepEqual(await projectInspection(uno, env), { registered: true, enabled: true, changed_at: now.toISOString() });
  await install(uno);
  assert.equal((await projectInspection(uno, env)).enabled, true, "reinstalar conserva lo que eligió el propietario");
  await install(dos);
  assert.equal((await projectInspection(dos, env)).enabled, false, "encender uno no enciende otro");

  const status = await autonomyStatus({ env, platform: "linux", home, run, now });
  assert.deepEqual(status.projects.map((project) => [project.root, project.inspection.enabled]), [[uno, true], [dos, false]]);
  assert.equal(status.projects[0].inspection.waiting, undefined, "no espera a la autonomía de initiatives");

  const unattended = { ...env, [UNATTENDED_ENV]: "unattended-1" };
  await assert.rejects(setInspection({ project: uno, enabled: false, env: unattended, now }), /AUTONOMY-UNATTENDED-FORBIDDEN/);
  await assert.rejects(setInspection({ project: dos, enabled: true, env: unattended, now }), /AUTONOMY-UNATTENDED-FORBIDDEN/);
  await assert.rejects(assertInspectionAllowed(dos, unattended, "inspeccionar"), /INSPECT-OFF/);
  assert.equal((await assertInspectionAllowed(uno, unattended, "inspeccionar")).enabled, true);
  assert.equal(await assertInspectionAllowed(dos, env, "inspeccionar"), null, "a mano el propietario inspecciona siempre");

  const off = await setInspection({ project: uno, enabled: false, env, now: new Date("2026-11-23T08:00:00.000Z") });
  assert.equal(off.status, "off");
  assert.match(off.why, /se quedan/);
  assert.deepEqual(await projectInspection(uno, env), { registered: true, enabled: false, changed_at: "2026-11-23T08:00:00.000Z" });
});

test("un machine.json de 21.6.0 sin inspect sigue siendo válido y uno con inspect mal formado se rechaza (E1, 21.7.0)", () => {
  const base = { type: "server", projects: [{ root: "/srv/a", account: "claude:default" }] };
  assert.deepEqual(machineProblems(base), []);
  assert.deepEqual(machineProblems({ ...base, projects: [{ ...base.projects[0], inspect: { enabled: true, changed_at: "2026-11-22T12:00:00.000Z" } }] }), []);
  for (const inspect of [true, { enabled: "si", changed_at: "2026-11-22T12:00:00.000Z" }, { enabled: true }, { enabled: false, changed_at: "ayer" }, []]) {
    assert.match(machineProblems({ ...base, projects: [{ ...base.projects[0], inspect }] }).join(";"), /projects\[0\]\.inspect/);
  }
});

test("el timer lleva el PATH con que se instaló, escapado para systemd y para launchd; nunca otras variables (U2, 22.4.1)", async (t) => {
  const path = '/home/ana/.local/bin:/opt/mis "herramientas"/bin:/srv/100%/bin:/a&b<c>';
  const options = { home: "/home/ana", niloHome: "/home/ana/.nilo", node: "/usr/bin/node", cli: "/opt/nilo/bin/nilo.mjs", path };
  const [service] = autonomyTimer({ ...options, platform: "linux" }).files;
  assert.ok(service.content.split("\n").includes('Environment="PATH=/home/ana/.local/bin:/opt/mis \\"herramientas\\"/bin:/srv/100%%/bin:/a&b<c>"'),
    "comillas escapadas y % doblado: systemd no lo toma por especificador");
  const [plist] = autonomyTimer({ ...options, platform: "darwin" }).files;
  assert.match(plist.content, /<key>PATH<\/key><string>\/home\/ana\/\.local\/bin:\/opt\/mis "herramientas"\/bin:\/srv\/100%\/bin:\/a&amp;b&lt;c&gt;<\/string>/);
  assert.equal(autonomyTimer({ ...options, path: null, platform: "linux" }).files[0].content.includes("PATH="), false, "sin PATH no se inventa uno");

  // Instalar escribe el PATH de quien instala y ningún secreto; reinstalar con otro PATH lo actualiza.
  const data = await machineFixture(t);
  const install = (env) => installAutonomy({ prove: provenInstall, project: data.projects[0], type: "server", account: "claude:cuenta-a", env, platform: "linux", home: data.home, run: data.run });
  await install({ ...data.env, PATH: "/uno/bin:/usr/bin", ANTHROPIC_API_KEY: "sk-secreto" });
  const unit = join(data.home, ".config", "systemd", "user", "nilo-wake.service");
  assert.match(await readFile(unit, "utf8"), /^Environment="PATH=\/uno\/bin:\/usr\/bin"$/m);
  assert.equal((await readFile(unit, "utf8")).includes("sk-secreto"), false);
  const again = await install({ ...data.env, PATH: "/dos/bin:/usr/bin" });
  assert.match(await readFile(unit, "utf8"), /^Environment="PATH=\/dos\/bin:\/usr\/bin"$/m);
  assert.equal(again.timer.path, "/dos/bin:/usr/bin");
});

test("instalar en Linux deja el linger activo: lo respeta si está, lo activa si falta y, si el sistema lo niega, falla con el comando que lo arregla (U2, 22.4.1)", async (t) => {
  assert.equal(parseLinger("Linger=yes\n"), true);
  assert.equal(parseLinger("Linger=no\n"), false);
  assert.equal(parseLinger("Failed to get user: No such user"), null);
  const scenario = async (name, { linger, enable }) => {
    const data = await machineFixture(t);
    let state = linger;
    const run = (command, args) => {
      data.calls.push([command, ...args].join(" "));
      if (command === "loginctl" && args[0] === "show-user") return { code: 0, stdout: `Linger=${state}\n`, stderr: "" };
      if (command === "loginctl" && args[0] === "enable-linger") { if (enable) state = "yes"; return enable ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "Access denied" }; }
      return { code: 0, stdout: "", stderr: "" };
    };
    const env = { ...data.env, USER: "ana" };
    return { data, attempt: () => installAutonomy({ prove: provenInstall, project: data.projects[0], type: "server", account: "claude:cuenta-a", env, platform: "linux", home: data.home, run }),
      status: () => autonomyStatus({ env, platform: "linux", home: data.home, run }) };
  };
  const active = await scenario("activo", { linger: "yes", enable: true });
  assert.deepEqual((await active.attempt()).timer.linger, { user: "ana", linger: "active" });
  assert.equal(active.data.calls.some((call) => call.startsWith("loginctl enable-linger")), false, "no se toca lo que ya está");
  assert.equal((await active.status()).timer.linger, true);

  const missing = await scenario("activable", { linger: "no", enable: true });
  assert.deepEqual((await missing.attempt()).timer.linger, { user: "ana", linger: "enabled" });
  assert.ok(missing.data.calls.includes("loginctl enable-linger ana"));

  const denied = await scenario("denegado", { linger: "no", enable: false });
  await assert.rejects(denied.attempt(), /AUTONOMY-LINGER: .*Access denied.*sudo loginctl enable-linger ana/);
  assert.equal(denied.data.calls.some((call) => call.startsWith("systemctl")), false, "no se instala un timer que no correrá");
  assert.equal(await exists(machinePaths(denied.data.env).machine), false, "ni se registra el proyecto");
  assert.equal((await denied.status()).installed, false);
});

test("I1: autonomy:setup instala, prueba y activa la lista; repetido no duplica", async (t) => {
  const { setupAutonomy } = await import("#autonomy/autonomy");
  const { projectAutonomy } = await import("#autonomy/activation");
  const data = await machineFixture(t);
  const { applyInstallPlan, buildInstallPlan } = await import("#install/install");
  const { addAuthorizedWorkItem } = await import("./support/planning.mjs");
  const { initRepository } = await import("./support/git-repo.mjs");
  await applyInstallPlan(await buildInstallPlan({ project: data.projects[0], name: "Setup" }));
  initRepository(data.projects[0]);
  await addAuthorizedWorkItem({ project: data.projects[0], initiativeId: "fixture", id: "UNIT-SETUP", goal: "Documentar servicio", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const env = { ...data.env, NILO_PROVIDER: "claude", USER: "ana" };
  const run = (command, args) => { data.calls.push([command, ...args].join(" ")); return { code: 0, stdout: command === "loginctl" ? "Linger=yes\n" : "", stderr: "" }; };
  const setup = (extra = {}) => setupAutonomy({ project: data.projects[0], initiatives: ["fixture"], env, platform: "linux", home: data.home, run,
    prove: provenInstall, observeType: async () => ({ type: "server", why: "Linux sin batería ni sesión gráfica: un servidor" }),
    verifyAccount: async () => ({ ok: true, checked: true, why: "la sesión de Claude está iniciada" }), now: new Date("2026-11-24T12:00:00Z"), ...extra });
  const ready = await setup();
  assert.equal(ready.status, "ready");
  assert.deepEqual([ready.type.value, ready.account.key], ["server", "claude:default"]);
  assert.match(ready.why, /nilo autonomy:status.*nilo autonomy:off/);
  const machine = await readMachine(data.env);
  assert.deepEqual([machine.type, machine.projects.map((entry) => entry.account)], ["server", ["claude:default"]]);
  assert.deepEqual((await projectAutonomy(data.projects[0], { env })).initiatives, ["fixture"]);
  await setup();
  assert.equal((await readMachine(data.env)).projects.length, 1, "repetido no duplica");
  // El tipo dado gana al detectado.
  assert.equal((await setup({ type: "pc" })).type.value, "pc");
});

test("I1: cuenta sin CLI, prueba en rojo, linger denegado y sesión desatendida detienen el setup sin activar la lista", async (t) => {
  const { setupAutonomy, checkAccount } = await import("#autonomy/autonomy");
  const { projectAutonomy } = await import("#autonomy/activation");
  const data = await machineFixture(t);
  const base = { project: data.projects[0], initiatives: ["fixture"], platform: "linux", home: data.home, observeType: async () => ({ type: "server", why: "x" }),
    run: (command) => ({ code: 0, stdout: command === "loginctl" ? "Linger=yes\n" : "", stderr: "" }), prove: provenInstall };
  const env = { ...data.env, NILO_PROVIDER: "codex", USER: "ana" };
  await assert.rejects(setupAutonomy({ ...base, env, verifyAccount: async () => ({ ok: false, why: "codex no está en el PATH de esta terminal" }) }), /AUTONOMY-SETUP-ACCOUNT: codex no está en el PATH.*no se instaló nada/);
  assert.equal(await readMachine(data.env), null, "sin cuenta usable no se instala nada");
  const ok = async () => ({ ok: true, checked: false, why: "el primer despertar lo verificará" });
  await assert.rejects(setupAutonomy({ ...base, env, verifyAccount: ok, prove: async () => ({ at: "x", ok: false, checks: [{ id: "survives", ok: false, why: "murió con wake" }] }) }), /AUTONOMY-SETUP-PROBE: .*murió con wake.*la autonomía no se activó/);
  assert.equal((await projectAutonomy(data.projects[0], { env })).active, false);
  await assert.rejects(setupAutonomy({ ...base, env, verifyAccount: ok, run: (command, args) => ({ code: command === "loginctl" && args[0] === "enable-linger" ? 1 : 0, stdout: command === "loginctl" ? "Linger=no\n" : "", stderr: "Access denied" }) }), /AUTONOMY-LINGER/);
  await assert.rejects(setupAutonomy({ ...base, env: { ...env, NILO_UNATTENDED: "una-x" }, verifyAccount: ok }), /AUTONOMY-UNATTENDED-FORBIDDEN/);
  await assert.rejects(setupAutonomy({ ...base, env: data.env, verifyAccount: ok }), /AUTONOMY-SETUP-ACCOUNT: no sé con qué CLI/);
  await assert.rejects(setupAutonomy({ ...base, initiatives: null, env, verifyAccount: ok }), /AUTONOMY-INITIATIVES-INVALID/);

  // La comprobación real: la CLI fuera del PATH, y una con la sesión cerrada.
  const { fakeClis } = await import("./support/fake-cli.mjs");
  const clis = await fakeClis(data.directory, ["claude"]);
  assert.equal((await checkAccount("codex:default", { env: clis.env })).ok, false);
  assert.match((await checkAccount("claude:default", { env: { ...clis.env, FAKE_CLI_LOGGED_OUT: "1" } })).why, /no está iniciada/);
  assert.equal((await checkAccount("claude:default", { env: clis.env })).checked, true);
  assert.match((await checkAccount("claude:cuenta-b", { env: { ...clis.env, NILO_HOME: data.env.NILO_HOME } })).why, /no está conectada .*nilo account:connect cuenta-b/);
});

test("I1: el tipo de máquina se detecta en las tres plataformas, con y sin batería ni sesión gráfica", async () => {
  const { detectMachineType } = await import("#autonomy/probe");
  assert.equal(detectMachineType({ platform: "win32" }).type, "pc");
  assert.equal(detectMachineType({ platform: "darwin" }).type, "pc");
  assert.equal(detectMachineType({ platform: "linux", supplies: [{ type: "Battery" }] }).type, "pc");
  assert.equal(detectMachineType({ platform: "linux", supplies: [{ type: "Mains" }], env: { WAYLAND_DISPLAY: "wayland-0" } }).type, "pc");
  assert.equal(detectMachineType({ platform: "linux", supplies: [{ type: "Mains" }], env: {} }).type, "server");
  assert.equal(detectMachineType({ platform: "linux" }).type, "server");
});
