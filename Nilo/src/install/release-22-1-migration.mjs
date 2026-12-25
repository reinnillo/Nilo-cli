import { t } from "#core/texts";
import { legacySubagentImport } from "#runtime/usage-ledger";

/**
 * Lo que `upgrade` hace al llevar un proyecto a 22.1.0 (U1): las métricas de
 * subagentes de `subagents.jsonl` pasan al registro de consumo
 * (`#runtime/usage-ledger`, su único dueño, que hace la traducción) y el
 * fichero se retira. Es idempotente: sin `subagents.jsonl`, nada.
 */
export async function usageLedgerMigration(root) {
  const { target, retirement, imported } = await legacySubagentImport(root);
  return { targets: target ? [target] : [], retirements: retirement ? [retirement] : [],
    report: imported || retirement ? { subagent_metrics_imported: imported, detail: t("las métricas de subagentes pasan al registro de consumo (.Nilo/runtime/metrics/usage.jsonl); subagents.jsonl se retira") } : null };
}
