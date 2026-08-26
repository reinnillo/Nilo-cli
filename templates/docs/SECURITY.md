# {{PROJECT_NAME}} — seguridad

## Activos y límites de confianza

TODO: datos, identidades, secretos, infraestructura y terceros.

## Amenazas principales

TODO: autenticación, autorización, aislamiento, inyección, abuso y supply chain.

## Controles

TODO: control, ubicación, propietario, prueba y frecuencia.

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
