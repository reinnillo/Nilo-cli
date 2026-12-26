import { t } from "#core/texts";

/**
 * Cómo se le cuenta al propietario con qué cuenta entran sus terminales (AC1, 1.8.1): lo mismo en `account:use` y en la
 * guía. Sólo dice que entran si se abrió una y se vio.
 */
export function terminalBlocks(terminal, account) {
  const checked = terminal.checked ?? [];
  const good = checked.filter((entry) => entry.loads === true), bad = checked.filter((entry) => entry.loads !== true);
  const changed = [...new Set(checked.flatMap((entry) => entry.changed ?? []))];
  return [{ title: t("Tus terminales") },
    good.length ? { status: "ok", text: t`Comprobado: una terminal nueva entra con ${account} (${good.map((entry) => entry.terminal).join(", ")})` } : null,
    changed.length ? { text: t`Nilo añadió su línea en ${changed.join(", ")}. Se quita con nilo account:use --off`, color: "dim" } : null,
    ...bad.flatMap((entry) => [{ status: "warn", text: `${t`Una terminal nueva de ${entry.terminal} no entra con ${account}`}${entry.why ? `: ${entry.why}` : ""}` },
      entry.command ? { next: entry.command, text: t("Para permitirlo, si te parece bien, y después repite la orden:") } : null]),
    // Lo que no se pudo dejar listo, o nadie pidió, sigue teniendo la línea de siempre.
    ...(!terminal.loads && !bad.every((entry) => entry.command) || !checked.length ? [...(bad.length && !changed.length ? [{ next: terminal.command, text: t("Para que Nilo la deje lista:") }] : []),
      t`Si prefieres hacerlo tú, añade esta línea, una sola vez, a tu perfil (${terminal.where}):`, { next: terminal.line }]
      : terminal.this_terminal ? [] : [{ next: terminal.line, text: t("Esta terminal ya estaba abierta. Para que entre ella también, sin cerrarla:") }])].filter(Boolean);
}
