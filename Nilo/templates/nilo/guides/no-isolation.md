# Guía: cuando no hay aislamiento demostrable

- Comprueba el aislamiento con `nilo execution:doctor` o `nilo quality:doctor` antes de comprometer una unit
  de riesgo alto: ambos devuelven `isolation_verified`. Si es `false`, la decisión del propietario va al
  principio, no al certificar.
- Con `isolation_verified: true`, `code:run:audit` ejecuta la aceptación por el carril `unit-policy`: no pidas
  `execution:plan` ni `execution:approve`.
- `EXTERNAL-AUTHORITY-REQUIRED` en `quality:run` no es un fallo de la unit: falta un runner. Sólo el propietario
  lo habilita con `nilo quality:runner:configure --image REFERENCIA --apply` (imagen ya presente en la
  máquina; Nilo fija la referencia inmutable). No edites `.Nilo/config.json` para rodear el gate.
- `DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE` no es un fallo de la unit: la imagen del runner desapareció del host.
  Pide al propietario `nilo quality:runner:repair --apply` (descarga la misma referencia pineada; sale a la red)
  y repite el comando. No lo conviertas en una firma sin runner por unit. Si el error dice `para RUTA`, es la
  imagen de ese ámbito: `nilo quality:runner:repair --path RUTA --apply`.
- `RUNNER-EXECUTABLE-MISSING` (p. ej. `exec: python3: executable file not found`) en una unit de otro directorio
  que el resto del proyecto no es un fallo de la unit: la imagen del runner es de otra toolchain. Pide al
  propietario el comando `--path` que propone el diagnóstico (`quality:runner:configure --image REFERENCIA
  --path RUTA --apply`), que da a ese directorio su propia imagen sin cambiar la del proyecto. No cambies la
  imagen del proyecto ni firmes sin runner por eso.
- Sin Docker, la salida es la firma del propietario: `nilo owner:key:init --apply` una vez y
  `nilo owner:sign --id UNIT` por candidato, en su terminal (en Claude Code, con `!`), porque piden una
  passphrase que sólo él conoce. Pídeselo; nunca la firmes tú ni toques `~/.nilo`. En una unit `high` o
  `critical`, además, el propietario acepta la limitación `ISOLATION-UNVERIFIED` antes de la auditoría.
- La firma cubre las validaciones del Quality Plan persistido si es READY y del candidato actual. Si devuelve
  `validations_covered: false`, sigue su `note`. Tras una ronda sin cambios, el run toma HEAD como base: genera el
  plan con la base real (`nilo quality:plan --id UNIT --base SHA`) y vuelve a firmar. `CANDIDATE-NOT-HEAD`
  significa que otra unit mergeó encima: aísla el candidato con `candidate:isolate`, genera allí el plan y firma
  con `--project` sobre esa ruta, como dice la `note`.
- Esa corrida queda `network_enforced: false` e `isolation_verified: false`, y el auditor lo dice en su
  veredicto. Sólo cubre clase `local` con red restringida; `sensitive` y `release` exigen broker externo.
