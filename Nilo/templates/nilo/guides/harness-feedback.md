# Guía: cuando el fallo es del arnés

`NO-PATH-TO-DONE`, o un comando que falla sin culpa de la unit, apuntan al arnés y no al proyecto.

- Mira las dos versiones: `nilo --version` es la del launcher y `.Nilo/manifest.json` la del proyecto. Casi
  siempre el fallo ya está corregido en la que no ejecutas.
- Repórtalo con `nilo harness:feedback --title TEXT --detail TEXT [--command TEXT] [--output-file PATH] [--unit ID]`:
  captura versiones, entorno y la salida literal, redacta secretos y guarda el informe en `NILO_HOME/feedback/`,
  fuera del proyecto. El canal remoto está cerrado: dile al propietario la ruta del archivo, que la devuelve el
  comando, para que se lo envíe a quien le entregó Nilo.
- Antes de reportar otro, mira `nilo harness:feedback:list`, que lista los informes ya guardados en esta máquina.
- Lo nuevo sobre un informe (otra solución, un workaround, evidencia nueva o el resultado de probar una versión
  nueva) va en otro informe. `harness:feedback:show` y `:comment` ya no tienen issues que leer ni comentar.
- `improve_offer` en `next` propone al propietario que Nilo envíe solo qué errores da, sin nada del proyecto. Corre antes
  `nilo improve`, enséñale ese envío, que es el exacto, y pregúntaselo una vez; con su respuesta, `nilo improve --yes`,
  `--later` o `--decline`. No aceptes por él. Mientras `nilo improve` diga que no hay quien lo reciba, no se propone.
- Un `finding` es deuda de esta unit y no llega a quien mantiene el arnés. Para eso es este comando.
