# Guía: cuando el trabajo espera al propietario

- Si la unit no puede avanzar hasta que el propietario decida, dilo en el estado y no sólo en el chat:
  `nilo await:owner --id UNIT --claim-id UUID --owner AGENT_ID --question TEXT`. Mientras siga abierta, el
  claim se renueva, `next` repite la pregunta en vez de plantear otra y `close` no cierra por encima de ella.
- Plantea la pregunta una vez, con el protocolo de decisiones del propietario. Repetirla cada turno enseña a
  aprobar sin leer.
- Cuando responda, registra la decisión con `nilo await:owner:resolve --id UNIT --claim-id UUID --owner
  AGENT_ID --decision TEXT` y sigue. La decisión queda en la unit como prueba de por qué el trabajo siguió.
- Un `human_gate` de la unit se cumple igual: `nilo await:owner` sin `--question` plantea el gate y la decisión que
  registres lo cumple. No lo borres para cerrar.
- Pide decisión sólo en la frontera del rol: aislamiento o red, pruebas activas L5, capacidades nuevas,
  conocimiento publicado, limitaciones aceptadas, corrección de riesgo o cambios de instalación. Los pasos
  del ciclo (`next`, `claim`, `delegation:add`, `code:run:*`, `quality:*`, `close`) no necesitan permiso.
- Si el proveedor pide confirmación por cada comando del ciclo, lo que falta es `nilo agents:integration --apply`:
  dilo una vez y sigue.
