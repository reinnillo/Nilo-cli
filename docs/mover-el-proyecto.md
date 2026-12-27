# Mover un proyecto con su Nilo

Desde 1.8.2 un proyecto se puede cambiar de carpeta o de equipo sin perder lo que Nilo sabe de él. La primera orden de
Nilo en el sitio nuevo lo nota, rehace sus conexiones con Claude y con Codex y sigue con la misma memoria.

## Llevar el proyecto entero

1. Cierra las sesiones de Claude y de Codex de ese proyecto y espera a que terminen los agentes.
2. Copia la carpeta entera, **con las ocultas**: `.Nilo/` (memoria, notas, trabajo e historial), `.claude/`, `.codex/` y
   `.git/`. Un `git clone` no basta: parte de `.Nilo/` no se sube al repositorio.
3. En el equipo nuevo, instala Nilo (`npm install -g nilo-cli`) y, en la carpeta, corre `nilo doctor`.
4. Abre una sesión nueva. Codex pide aprobar los hooks, en `/hooks`.

## Llevar sólo Nilo a otra copia del proyecto

Si el código ya está allí (por ejemplo, con `git clone`), copia encima `.Nilo/`, `.claude/settings.local.json` y
`.codex/`, y sigue desde el paso 3. Si allí ya había un Nilo con su propia memoria, no la pises: son dos memorias y no se
juntan solas.

## Qué no viaja

- Las sesiones iniciadas en Claude y en Codex, sus llaves y las cuentas: son de cada equipo (`nilo account:list`).
- La aprobación de los hooks en Codex.
- Las conversaciones de Claude y de Codex, que cada programa guarda fuera del proyecto.
- El chat y el trabajo sin nadie delante: se instalan otra vez en el equipo nuevo.
- Los datos de las aplicaciones (bases de datos, volúmenes de Docker): para eso está `nilo project:pack`.

## Qué verás

- Las notas de la memoria que citan rutas del sitio anterior quedan marcadas para comprobar, sin borrar nada.
- Si la carpeta de antes sigue en uso, cada una tiene su memoria desde ese momento. Nilo no toca la de antes.
