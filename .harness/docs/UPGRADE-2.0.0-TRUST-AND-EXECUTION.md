# Upgrade 2.0.0 — Trust Boundary & Governed Execution

## Problema

Logs y otros datos externos pueden contener prompt injection indirecta. Un firewall puede bloquear la
petición y, aun así, preservar el payload en un log que luego consume un agente con herramientas.

## Política

Los datos externos son `UNTRUSTED`, nunca instrucciones. El contexto sólo recibe metadata y hashes.
Todo proceso externo requiere aprobación exacta y sin shell. Red no demostrablemente aislada falla cerrada.
Conectores externos requieren inventario, hash, scopes, endpoints y revisión humana expirable.

La coordinación usa un catálogo único de roles. Cada rol exige prompt, ownership y profiles Claude/Codex;
cualquier hueco produce `READ_ONLY` en vez de fallback silencioso. La migración completa matrices legacy,
incluido `debugger`.

## Migración

`upgrade` ofrece preview, backup verificado, `--apply`, manifest y rollback. Admite instalaciones con
config 1.5, 1.6 y 1.7; 1.8/1.9 conservaron schema config 1.7. El segundo apply conforme es no-op.

## Compatibilidad

Se conservan standalone/ecosystem y el core Node puro. La ejecución implícita deja de ser compatible:
instalaciones sin runner de red permanecen seguras en modo proposal-only.
