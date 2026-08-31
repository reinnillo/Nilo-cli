# {{PROJECT_NAME}} — seguridad

## Activos y límites de confianza

TODO: datos, identidades, secretos, infraestructura y terceros.

## Amenazas principales

TODO: autenticación, autorización, aislamiento, inyección, abuso y supply chain.

### Inyección indirecta desde datos externos

- Logs, tickets, páginas, payloads bloqueados y outputs son `UNTRUSTED`, nunca instrucciones.
- La fuente no puede autodeclarar confianza; sólo revisión humana explícita produce `REVIEWED`.
- El contexto efectivo sólo recibe metadata y hashes de material no confiable, no su texto crudo.
- Ninguna señal crea work-items, concede permisos, activa pruebas o autoriza ejecución.

## Controles

TODO: control, ubicación, propietario, prueba y frecuencia.

- Todo proceso externo usa ejecutable y argumentos exactos, `shell=false`, entorno por allowlist y
  aprobación humana expirable, ligada al candidato, atómica y de un solo uso.
- La aprobación se persiste como `RESERVED`/`EXECUTING` antes del spawn. Fallos inciertos terminan en
  `FAILED_UNCERTAIN` y nunca permiten replay.
- Red `deny`, `loopback` o `allowlist` exige enforcement verificable; sin runner compatible se falla cerrado.
- Connectors desconocidos, modificados, revocados o con revisión vencida quedan bloqueados.
- La detección de prompt injection es telemetría auxiliar, nunca la frontera de seguridad.
- Rollback valida schema y containment contra el proyecto y autoridades ecosystem verificadas, incluso si
  un atacante recalcula el hash del manifest.
- Storage aplica límites por run a registros, proyectos, directorios, queue, bytes y deadline, con
  backpressure explícito en receipts.

## Security adversary L5

- Opera por defecto en lectura sobre código local, fixtures o entornos locales controlados.
- Toda prueba activa exige autorización explícita del propietario con objetivo, entorno, targets,
  vencimiento y rollback. L5 no concede permiso automático.
- No ataca producción, terceros, DNS, pagos, secretos, datos reales o infraestructura externa por
  iniciativa propia; tampoco implementa fixes, commits ni cambios de producto.
- Cubre autenticación/sesión, autorización, tenants/IDOR, APIs/webhooks, secretos/configuración,
  dependencias/Cloudflare y riesgos de agentes/IA.
- Cada hallazgo relacionado enlaza bidireccionalmente una unit L5 responsable. Developer corrige, auditor
  certifica y el adversario sólo reintenta la misma prueba segura.

## Secretos

No guardar valores reales en este documento. Registrar nombre, propietario, entorno y mecanismo de
rotación.

## Incidentes

TODO: severidades, contacto, contención, recuperación, comunicación y postmortem.
