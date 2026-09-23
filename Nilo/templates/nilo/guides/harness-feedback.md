# Guía: cuando el fallo es del arnés

`NO-PATH-TO-DONE`, o un comando que falla sin culpa de la unit, apuntan al arnés y no al proyecto.

- Mira las dos versiones: `nilo --version` es la del launcher y `.Nilo/manifest.json` la del proyecto. Casi
  siempre el fallo ya está corregido en la que no ejecutas.
- Redacta con `nilo harness:feedback --title TEXT --detail TEXT [--command TEXT] [--output-file PATH] [--unit ID]`:
  captura versiones, entorno y la salida literal. Redacta, no envía: el propietario lo publica con
  `nilo harness:feedback:publish`.
- Un `finding` es deuda de esta unit y `storage` evidencia de este proyecto: ninguno llega a quien mantiene el
  arnés. Para eso es este comando.
