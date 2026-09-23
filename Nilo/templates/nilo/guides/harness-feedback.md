# Guía: cuando el fallo es del arnés

`NO-PATH-TO-DONE`, o un comando que falla sin culpa de la unit, apuntan al arnés y no al proyecto.

- Mira las dos versiones: `nilo --version` es la del launcher y `.Nilo/manifest.json` la del proyecto. Casi
  siempre el fallo ya está corregido en la que no ejecutas.
- Repórtalo con `nilo harness:feedback --title TEXT --detail TEXT [--command TEXT] [--output-file PATH] [--unit ID]`:
  captura versiones, entorno y la salida literal, y abre el issue en el tracker de Nilo en ese mismo paso. No
  guarda nada en el proyecto: el issue es el único canal y el único registro. Si falla (sin `gh` o sin sesión),
  no queda nada a medias; repite el comando cuando se resuelva.
- Un `finding` es deuda de esta unit y `storage` evidencia de este proyecto: ninguno llega a quien mantiene el
  arnés. Para eso es este comando.
