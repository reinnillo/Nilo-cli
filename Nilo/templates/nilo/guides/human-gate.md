# Guía: el Human-Gate de la initiative

## Identidad del propietario

- Consulta `nilo owner:show`. Si el perfil del proyecto está vacío o ausente, pregunta una vez quién es el
  propietario y qué datos desea guardar. Si entrega datos, ponlos junto con `"identity_prompted": true` en un
  JSON temporal en `.Nilo/runtime/planning/` (Git lo ignora); aplica
  `nilo owner:set --scope project --from RUTA --apply` y elimina el JSON. Si no desea dar datos, registra
  `nilo owner:set --scope project --field identity_prompted --value true --apply` y no vuelvas a preguntarlo.
  El perfil es privado: no incluyas su contacto en informes ni en delegaciones.

- El Human-Gate es lo único que se pregunta al propietario, y es de la initiative. Lo declaras tú al
  planificarla (`nilo human-gate:add --initiative ID --from FILE`) con lo que sólo decide él: producto y
  autorizaciones de efecto externo (release, despliegue, pruebas activas). Lo que decide el flujo no se le
  pregunta.
- Cada pregunta, en palabras de todos los días, sin comandos, rutas, ficheros, ids ni códigos (`human-gate:add`
  rechaza la técnica): `question` concreta y terminada en «?», `header` de hasta 12 caracteres, de 2 a 4
  `options` con su consecuencia, la `recommended`, y `affects` / `needed_before` (qué units retiene y hasta qué
  fase). No escondas incertidumbre, costos ni consecuencias irreversibles; si una opción es segura y reversible,
  elígela y comunícala.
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
- El permiso para usar el agente de otro proveedor lo añade Nilo, sin retener units, al planificar una unit que lo
  necesita o la primera vez que lo pides en la initiative (guía `external-agents`); pregúntalo como las demás. Si su
  aislamiento no arranca en la máquina, Nilo añade además si autoriza que trabaje sin él. Cuando Nilo dejó preparado
  el arreglo de la máquina, la pregunta lo recomienda: no autorizar es esperar a ese arreglo.
- Sólo tú escribes preguntas. Si a mitad del trabajo surge algo que sólo decide el propietario, quien trabaja
  la unit lo escala por la vía de su resultado (`BLOCKED` con el motivo, o `nilo code:run:escalate` en un ciclo
  de código). Tú decides con motivo (`nilo decision:record`) o lo preguntas reteniendo sólo esa unit, y `next`
  sigue con el resto.
