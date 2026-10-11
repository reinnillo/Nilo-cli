# Guía: el Human-Gate de la initiative

- El Human-Gate es lo único que se pregunta al propietario, y es de la initiative. Lo declara el planner al
  planificarla (`nilo human-gate:add --initiative ID --from FILE`) con lo que sólo decide él: producto y
  autorizaciones de efecto externo (release, despliegue, pruebas activas). Lo que decide un rol del flujo no
  se le pregunta.
- Con el propietario presente (al terminar de planificar, al abrir sesión o si aparece una pregunta nueva),
  ejecuta `nilo human-gate:list` y pregunta cada lote tal cual con la herramienta de opción múltiple de tu
  proveedor. En Claude Code, AskUserQuestion, con el lote como su parámetro `questions` (hasta 4). En Codex,
  request_user_input con el lote tal cual (hasta 3, con `id` e `isOther`): la integración fija
  `NILO_PROVIDER=codex` y el lote ya sale en su forma (o `--provider codex`). Sólo si la herramienta no está,
  presenta las preguntas numeradas con sus opciones.
- Guarda el `answers` que devuelve la herramienta (por texto de la pregunta en Claude Code, por `id` en Codex;
  y sus `annotations`, si las hay) en
  `.Nilo/runtime/human-gate-answers.json` y regístralo con
  `nilo human-gate:answer --initiative ID --answers .Nilo/runtime/human-gate-answers.json`. Una a una:
  `--question Q-001 --choice ETIQUETA` o `--other TEXTO`.
- Todo lo que necesites del propietario fuera del gate (autorizar un commit, un push o un deploy, un dato) se
  pregunta igual: con esa herramienta y en palabras de todos los días, sin comandos, rutas, ficheros ni códigos.
- Después sigue solo.
 Una pregunta sin responder retiene sólo las units que afecta: `next` trabaja el resto.
  No la repitas cada turno ni esperes a que responda.
- Sólo el planner escribe preguntas. Si a mitad del trabajo surge algo que sólo decide el propietario, quien
  trabaja la unit lo escala al planner por la vía de su resultado (`BLOCKED` con el motivo, o
  `nilo code:run:escalate` en un ciclo de código). El planner decide con motivo o lo pregunta reteniendo sólo
  esa unit, y `next` sigue con el resto.
