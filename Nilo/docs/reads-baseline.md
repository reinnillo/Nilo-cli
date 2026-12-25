# Qué se relee: medida de partida

La medida de antes de cambiar cómo reciben los agentes su contexto (X0, 1.8.0). Sale de los transcripts de cada
anfitrión con `src/runtime/transcript-reads.mjs`, y la de un proyecto la da `nilo metrics:subagents` en `reads`.

- **Releído**: bytes de líneas que el mismo agente ya había leído sin que el fichero cambiara por él.
- **Ya conocido**: lo que otro agente de su misma unit, o la sesión que lo lanzó, había leído antes. No es un gasto
  evitable por sí solo: un agente nuevo empieza con el contexto vacío.
- **Tokens por KB**: lo que creció el contexto en los turnos que sólo leyeron. En el caso lo fija el propio caso.
- No se ve lo que lee un programa por dentro ni qué parte de una orden compuesta es de cada fichero (`unsized`).

## El caso reproducible

Una unit con su sesión, developer, auditor, debugger y un explorer: `test/support/reads-case.mjs`. La prueba
`test/transcript-reads.test.mjs` exige que esta tabla sea la que da el código.

| Quién | Lecturas | Bytes | Releído | Ya conocido (bytes) | Ya conocido (ficheros) | Tokens por KB | ms |
|---|---|---|---|---|---|---|---|
| Total | 19 | 73182 | 4.9 % | 44.3 % | 37.5 % | 256 | 9500 |
| auditor | 3 | 15997 | 0 % | 80 % | 66.7 % | 256 | 1500 |
| debugger | 3 | 11997 | 0 % | 83.3 % | 66.7 % | 256 | 1500 |
| developer | 6 | 24794 | 8.1 % | 38.7 % | 25 % | 256 | 3500 |
| explorer | 3 | 5998 | 0 % | 0 % | 33.3 % | 256 | 1000 |
| orchestrator | 4 | 14396 | 11.1 % | 0 % | 0 % | 256 | 2000 |

## En trabajo real

Transcripts de Claude Code de un equipo de desarrollo, el 2026-12-25, sólo sus totales. Son agentes generales que
trabajan sobre un repositorio grande, no roles de Nilo: de éstos no había bastantes para medir.

| Quién | Agentes | Lecturas | Bytes leídos | Releído | Ya conocido (ficheros) | Tokens por KB |
|---|---|---|---|---|---|---|
| Sesión | 47 | 5303 | 7,4 MB | 1,6 % | — | 443 |
| Subagente | 64 | 625 | 1,3 MB | 3,1 % | 37,5 % | 462 |

## Qué decide

- Un agente relee poco lo suyo: entre el 2 y el 3 % de lo que lee. No hay un gasto grande que quitar ahí.
- Lo que se repite es entre agentes: más de un tercio de los ficheros que abre un subagente ya los había abierto otro.
  Eso no lo ahorra una lista de rutas; sí sirve saber **cuáles cambiaron** desde que se juzgaron o se leyeron.
- Por eso las huellas del brief van a los roles que vuelven sobre lo mismo en otra ronda: developer, UI/UX, auditor y
  debugger, en sus rutas citadas. El explorer y el hack trabajan una vez, sin brief, y se quedan como están.
- Para decidir más hace falta esta misma medida con roles de Nilo en un proyecto real.

## Tras las huellas del encargo (X1, 1.8.0)

`nilo brief` guarda la huella de lo que cita y, la siguiente vez que ese rol pide el encargo de la misma unit, dice en
`since_previous` qué rutas y decisiones cambiaron.

- **Coste medido:** el primer encargo no crece. El segundo, unos 200 bytes si nada cambió, y una línea por ruta o
  decisión que sí. Si no cabe en su presupuesto es lo primero que se quita.
- **Ahorro:** sin medir. El caso de arriba no cambia, porque sus lecturas están escritas de antemano. Lo dirá esta misma
  medida en un proyecto real: `Releído` de developer, auditor y debugger antes y después de actualizar.
