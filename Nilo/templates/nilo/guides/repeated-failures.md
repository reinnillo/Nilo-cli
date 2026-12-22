# Guía: un fallo que se repite se convierte en una comprobación

`REPEATED-FAILURES` dice que varias units reprobaron por defectos que ningún comando detectó: sólo los vio un auditor.
No retiene ninguna unit; hazlo cuando no haya trabajo esperando.

1. Míralos juntos con `nilo failures:list`: cada uno trae qué observó el auditor, dónde y las rutas de la unit.
   Decide cuáles son el mismo defecto por lo que significan, aunque estén escritos de otra forma.
2. Si un comando puede detectarlo, escríbelo: una prueba, una regla del linter o un script del proyecto. Su código es
   una unit como otra cualquiera. Si ya existe un comando que lo detecta, no hace falta nada nuevo.
3. Pruébalo y regístralo con `nilo failures:check --failures F-…:UNIT,F-…:UNIT --id ID --category CATEGORY --scope SCOPE
   --command COMMAND`. Con `--files` nombra los ficheros de la comprobación que no existían cuando esas units
   reprobaron. Nilo la corre sobre lo que reprobó, donde tiene que fallar, y sobre lo que se aprobó, donde tiene que
   pasar, en al menos dos units con `provable: true`. Si no, dice qué pasó con cada una y no registra nada.
   Corre desde su `scope`, igual que en la auditoría. `detected` trae lo que dijo sobre cada fallo: comprueba que
   nombra el defecto y no que el comando se rompió. No la ajustes a esos ficheros: tiene que detectar el defecto en
   cualquier otro.
4. Los que no comparten nada comprobable se descartan con `nilo failures:dismiss --failures … --reason TEXT`.

Una comprobación registrada así corre en todo bloque que toque su `scope`, sea cual sea su riesgo. Lo que reprobó se
guarda 90 días.
