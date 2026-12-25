import { link, lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { exists, harnessPaths } from "#core/paths";
import { t } from "#core/texts";
import { describeMemoryEntry, memoryEntries, memoryPaths, refreshMemoryCatalog, renderMemoryIndex } from "#knowledge/memory";

const base = (root) => join(harnessPaths(root).runtime, "memory-maintenance");
const activePath = (root) => join(base(root), "transaction.json");
export const memoryTransactionPending = (root) => exists(activePath(root));
const archive = (root, id) => join(base(root), "transactions", id);
const validFile = (name, allowIndex = false) => typeof name === "string" && basename(name) === name && !/[\\/]/.test(name) && /\.md$/i.test(name)
  && (name.toLowerCase() !== "memory.md" || (allowIndex && name === "MEMORY.md"));
const outputsOf = (plan) => plan.outputs ?? (plan.output ? [plan.output] : []);
/** Los ficheros de entrada que una transacción mueve: el catálogo los vuelve a leer, porque el enlace no pasa por su escritor. */
const refreshPlanFiles = (root, plan) => refreshMemoryCatalog(root, [...plan.inputs, ...outputsOf(plan)].map((item) => item.file));

async function readOptional(path) {
  try { return await readJson(path); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

async function sameFile(left, right) {
  const candidate = await lstat(left, { bigint: true });
  const prepared = await stat(right, { bigint: true }).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  return candidate.isFile() && prepared?.isFile() && candidate.ino !== 0n && prepared.ino !== 0n
    && candidate.dev === prepared.dev && candidate.ino === prepared.ino;
}

function validatePlan(plan, { allowIndex = false } = {}) {
  if (!plan || typeof plan.id !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(plan.id) || !Array.isArray(plan.inputs) || !plan.inputs.length
    || plan.inputs.some((input) => !validFile(input.file, allowIndex) || (input.sha256 !== null && !/^[a-f0-9]{64}$/.test(input.sha256)))
    || new Set(plan.inputs.map((input) => input.file)).size !== plan.inputs.length
    // Sin salidas sólo con `outputs: []` explícito: retirar entradas sin reemplazo (lo que se pasa a una nota, NT5);
    // el índice siempre es una salida, la que añade applyMemoryTransaction.
    || !Array.isArray(outputsOf(plan)) || (!outputsOf(plan).length && !Array.isArray(plan.outputs))
    || outputsOf(plan).some((output) => !validFile(output.file, allowIndex) || typeof output.text !== "string" || !plan.inputs.some((input) => input.file === output.file))
    || new Set(outputsOf(plan).map((output) => output.file)).size !== outputsOf(plan).length) {
    throw new Error(t("MEMORY-TRANSACTION-INVALID: plan de fusión inválido"));
  }
}

async function verifyInput(directory, input) {
  const path = join(directory, input.file);
  if (input.sha256 === null) {
    if (await exists(path)) throw new Error(t`MEMORY-REVIEW-CHANGED: ${input.file} ya existe`);
    return;
  }
  let info;
  try { info = await lstat(path); } catch (error) {
    if (error.code === "ENOENT") throw new Error(t`MEMORY-REVIEW-CHANGED: falta ${input.file}`);
    throw error;
  }
  if (!info.isFile()) throw new Error(t`MEMORY-REVIEW-UNSAFE: ${input.file} no es un fichero normal`);
  if (sha256(await readFile(path)) !== input.sha256) throw new Error(t`MEMORY-REVIEW-CHANGED: ${input.file} cambió`);
}

async function verifyProjectedIndex(root, plan) {
  const expected = outputsOf(plan).find((output) => output.file === "MEMORY.md");
  await refreshPlanFiles(root, plan);
  const actual = renderMemoryIndex(await memoryEntries(root, { locked: true }));
  if (!expected || expected.text !== actual) throw new Error(t("MEMORY-RECOVERY-CONFLICT: las entradas cambiaron durante la operación; no se confirma el índice"));
}

/** Dentro del lock: revierte o termina sin borrar rutas ocupadas por otra escritura. */
async function recoverLocked(root) {
  const journal = await readOptional(activePath(root));
  if (!journal) return { status: "none" };
  validatePlan(journal.plan, { allowIndex: true });
  const { plan } = journal;
  const directory = memoryPaths(root).directory;
  const backups = archive(root, plan.id);
  if (journal.status === "committed") {
    await writeJsonAtomic(join(backups, "committed.json"), { id: plan.id, outputs: outputsOf(plan).map((output) => output.file) });
    await refreshPlanFiles(root, plan);
    await rm(activePath(root), { force: true });
    return { status: "committed", id: plan.id };
  }
  let installed = false;
  for (const [index, output] of outputsOf(plan).entries()) {
    if (journal.repair && output.file === "MEMORY.md") continue;
    const path = join(directory, output.file);
    const staged = join(backups, `output-${index}.tmp`);
    const wasMoved = await exists(join(backups, output.file));
    const wasAbsent = plan.inputs.find((input) => input.file === output.file)?.sha256 === null;
    if (!await exists(path) || (!wasMoved && !wasAbsent)) continue;
    if (!await sameFile(path, staged) || sha256(await readFile(path)) !== sha256(output.text)) {
      throw new Error(t`MEMORY-RECOVERY-CONFLICT: ${output.file} pertenece a otra escritura; originales en ${backups}`);
    }
    installed = true;
  }
  // Si ya se instaló una salida, se termina la operación; nunca se borra una ruta activa que otro proceso pueda sustituir.
  if (installed && !journal.repair) {
    for (const input of plan.inputs.filter((item) => item.sha256 !== null)) {
      const backup = join(backups, input.file);
      if (!await exists(backup) || sha256(await readFile(backup)) !== input.sha256) {
        throw new Error(t`MEMORY-RECOVERY-CONFLICT: ${input.file} cambió; originales en ${backups}`);
      }
    }
    for (const [index, output] of outputsOf(plan).entries()) {
      const path = join(directory, output.file);
      const staged = join(backups, `output-${index}.tmp`);
      if (!await exists(staged)) await writeFile(staged, output.text, { encoding: "utf8", flag: "wx" });
      if (sha256(await readFile(staged)) !== sha256(output.text)) throw new Error(t`MEMORY-RECOVERY-CONFLICT: salida preparada ${output.file} alterada`);
      if (await exists(path)) {
        if (!await sameFile(path, staged)) throw new Error(t`MEMORY-RECOVERY-CONFLICT: ${output.file} pertenece a otra escritura; originales en ${backups}`);
      } else await link(staged, path);
    }
    for (const input of plan.inputs.filter((item) => item.sha256 !== null)) {
      if (sha256(await readFile(join(backups, input.file))) !== input.sha256) throw new Error(t`MEMORY-RECOVERY-CONFLICT: ${input.file} cambió; originales en ${backups}`);
    }
    for (const [index, output] of outputsOf(plan).entries()) {
      const path = join(directory, output.file);
      if (!await sameFile(path, join(backups, `output-${index}.tmp`)) || sha256(await readFile(path)) !== sha256(output.text)) {
        throw new Error(t`MEMORY-RECOVERY-CONFLICT: ${output.file} cambió al recuperar; originales en ${backups}`);
      }
    }
    await verifyProjectedIndex(root, plan);
    await writeJsonAtomic(activePath(root), { status: "committed", plan });
    await writeJsonAtomic(join(backups, "committed.json"), { id: plan.id, outputs: outputsOf(plan).map((output) => output.file) });
    await rm(activePath(root), { force: true });
    return { status: "committed", id: plan.id };
  }
  if (!journal.needs_index_repair) {
    for (const input of plan.inputs.filter((item) => item.sha256 !== null && item.file !== "MEMORY.md")) {
      const backup = join(backups, input.file);
      if (await exists(backup) && sha256(await readFile(backup)) !== input.sha256) {
        journal.needs_index_repair = true;
        await writeJsonAtomic(activePath(root), journal);
        break;
      }
    }
  }
  for (const input of plan.inputs) {
    const backup = join(backups, input.file);
    if (!(await exists(backup))) continue;
    const original = join(directory, input.file);
    try { await link(backup, original); }
    catch (error) {
      if (error.code === "EEXIST") throw new Error(t`MEMORY-RECOVERY-CONFLICT: ${input.file} existe; original en ${backup}`);
      throw error;
    }
    await rm(backup);
  }
  await refreshPlanFiles(root, plan);
  if (journal.needs_index_repair) {
    const indexPath = memoryPaths(root).index;
    const oldBackup = join(backups, "repair-index.old");
    const staged = join(backups, "repair-index.new");
    if (!journal.repair) {
      const expected = plan.inputs.find((input) => input.file === "MEMORY.md")?.sha256 ?? null;
      let current;
      try { current = await readFile(indexPath); } catch (error) { if (error.code !== "ENOENT") throw error; }
      if ((current ? sha256(current) : null) !== expected) throw new Error(t("MEMORY-RECOVERY-CONFLICT: el índice cambió; no se sobrescribe"));
      const text = renderMemoryIndex(await memoryEntries(root, { locked: true }));
      if (!current || current.toString("utf8") !== text) {
        journal.repair = { old_sha256: expected, text };
        await writeJsonAtomic(activePath(root), journal);
      }
    }
    if (journal.repair) {
      const { old_sha256: expected, text } = journal.repair;
      if (expected !== null && !(await exists(oldBackup))) {
        if (!(await exists(indexPath)) || sha256(await readFile(indexPath)) !== expected) throw new Error(t("MEMORY-RECOVERY-CONFLICT: el índice cambió; no se sobrescribe"));
        await rename(indexPath, oldBackup);
      }
      if (expected !== null && (!(await exists(oldBackup)) || sha256(await readFile(oldBackup)) !== expected)) {
        throw new Error(t("MEMORY-RECOVERY-CONFLICT: el índice archivado cambió; no se sobrescribe"));
      }
      if (!(await exists(staged))) await writeFile(staged, text, { encoding: "utf8", flag: "wx" });
      if (sha256(await readFile(staged)) !== sha256(text)) throw new Error(t("MEMORY-RECOVERY-CONFLICT: el índice preparado cambió"));
      if (await exists(indexPath)) {
        if (!await sameFile(indexPath, staged)) throw new Error(t("MEMORY-RECOVERY-CONFLICT: otro proceso escribió el índice"));
      } else await link(staged, indexPath);
      if (expected !== null && sha256(await readFile(oldBackup)) !== expected) throw new Error(t("MEMORY-RECOVERY-CONFLICT: el índice archivado cambió"));
    }
  }
  await rm(activePath(root), { force: true });
  return { status: "rolled_back", id: plan.id };
}

export async function recoverMemoryTransaction(root, { locked = false } = {}) {
  return locked ? recoverLocked(root) : withLock(harnessPaths(root).locks, "memory", () => recoverLocked(root));
}

/** Diario durable y movimientos sin sobrescritura: el original queda en el archivo de la transacción. */
export async function applyMemoryTransaction(root, plan, { afterMove = async () => {}, afterInstall = async () => {}, afterOutput = async () => {}, rollbackOnError = true } = {}) {
  validatePlan(plan);
  return withLock(harnessPaths(root).locks, "memory", async () => {
    await recoverLocked(root);
    const directory = memoryPaths(root).directory;
    const backups = archive(root, plan.id);
    const entries = await memoryEntries(root, { locked: true });
    const replaced = new Set(plan.inputs.map((input) => input.file));
    const finalEntries = [...entries.filter((entry) => !replaced.has(entry.file)),
      ...outputsOf(plan).map((output) => describeMemoryEntry(root, output.text, output.file))].sort((a, b) => a.name.localeCompare(b.name));
    let priorIndex;
    try { priorIndex = await readFile(memoryPaths(root).index); } catch (error) { if (error.code !== "ENOENT") throw error; }
    plan = { ...plan, inputs: [...plan.inputs, { file: "MEMORY.md", sha256: priorIndex ? sha256(priorIndex) : null }],
      outputs: [...outputsOf(plan), { file: "MEMORY.md", text: renderMemoryIndex(finalEntries) }] };
    delete plan.output;
    validatePlan(plan, { allowIndex: true });
    for (const input of plan.inputs) await verifyInput(directory, input);
    await mkdir(join(base(root), "transactions"), { recursive: true });
    await mkdir(backups);
    const probe = join(backups, "link-probe.tmp");
    const probeLink = join(directory, `.nilo-memory-probe-${randomUUID()}.tmp`);
    let linked = false;
    try {
      await writeFile(probe, "probe", { flag: "wx" });
      await link(probe, probeLink);
      linked = true;
      if (!await sameFile(probeLink, probe)) throw new Error(t("no se puede verificar la identidad del enlace"));
    } catch (error) {
      throw new Error(t`MEMORY-TRANSACTION-UNSUPPORTED: no se pueden usar enlaces seguros entre memoria y archivo: ${error.message}`);
    } finally {
      if (linked && await exists(probeLink) && await sameFile(probeLink, probe)) await rm(probeLink);
      await rm(probe, { force: true });
    }
    await writeJsonAtomic(activePath(root), { status: "started", plan });
    try {
      for (const input of plan.inputs) {
        const path = join(directory, input.file);
        await verifyInput(directory, input);
        if (input.sha256 === null) continue;
        await rename(path, join(backups, input.file));
        if (sha256(await readFile(join(backups, input.file))) !== input.sha256) throw new Error(t`MEMORY-REVIEW-CHANGED: ${input.file} cambió al moverlo`);
        await afterMove(input.file);
      }
      for (const [index, output] of outputsOf(plan).entries()) {
        const staged = join(backups, `output-${index}.tmp`);
        await writeFile(staged, output.text, { encoding: "utf8", flag: "wx" });
        await link(staged, join(directory, output.file));
        if (sha256(await readFile(join(directory, output.file), "utf8")) !== sha256(output.text)) throw new Error(t("MEMORY-REVIEW-CHANGED: la fusión cambió durante la escritura"));
        await afterInstall(output.file);
      }
      await afterOutput();
      for (const input of plan.inputs.filter((item) => item.sha256 !== null)) {
        if (sha256(await readFile(join(backups, input.file))) !== input.sha256) {
          throw new Error(t`MEMORY-REVIEW-CHANGED: ${input.file} cambió durante la transacción`);
        }
      }
      for (const [index, output] of outputsOf(plan).entries()) {
        const path = join(directory, output.file);
        if (!await sameFile(path, join(backups, `output-${index}.tmp`)) || sha256(await readFile(path)) !== sha256(output.text)) {
          throw new Error(t`MEMORY-REVIEW-CHANGED: ${output.file} cambió durante la transacción`);
        }
      }
      await verifyProjectedIndex(root, plan);
      await writeJsonAtomic(activePath(root), { status: "committed", plan });
      await writeJsonAtomic(join(backups, "committed.json"), { id: plan.id, outputs: outputsOf(plan).map((output) => output.file) });
      await rm(activePath(root), { force: true });
      return { status: "committed", id: plan.id };
    } catch (error) {
      if (rollbackOnError) await recoverLocked(root);
      throw error;
    }
  });
}
