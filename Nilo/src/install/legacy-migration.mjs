/**
 * Compatibility endpoint retained so old launchers receive a deterministic
 * response. Nilo only manages `.Nilo/` and never touches a predecessor state.
 */
export async function migrateLegacyHarness() {
  return { applied: false, idempotent: true, actions: [], code: "LEGACY_STATE_UNSUPPORTED", reason: "Nilo only manages .Nilo state" };
}

export async function rollbackLegacyHarnessMigration() {
  return { applied: false, actions: [], code: "LEGACY_STATE_UNSUPPORTED", reason: "Nilo only manages .Nilo state" };
}
