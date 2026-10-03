# Guía: falta una validación de calidad

Ante `QUALITY-CONFIGURATION-REQUIRED` o el bloqueo `QUALITY-VALIDATION-REQUIRED` de `next`:

1. No escribas tú el comando que falta ni inventes uno de prueba.
2. Delega al architect la propuesta de la validación: `nilo delegation:add ... --role architect`. La propone
   sobre el stack real del proyecto: comando, infraestructura, fixtures y qué cubre y qué no.
3. Con su delegación cerrada, declara exactamente el comando propuesto con
   `nilo quality:validation:add --id ID --category CATEGORY --scope SCOPE --command COMMAND --apply`.
4. Vuelve a generar `nilo quality:plan`. La decisión es del architect: no se le pregunta al propietario.

Si la categoría no aplica a este candidato, la exime el auditor con el claim vivo de la unit, que no entregó el
candidato, con su motivo: `nilo quality:waive --id ID --category CATEGORY --reason TEXT --claim-id UUID --owner AUDITOR`,
y se vuelve a generar el plan con el comando que devuelve. Vale también cuando la categoría tiene validación pero esta
no puede pasar en el entorno del candidato: `audit:create` nombra entonces la validación que falló y esta salida.
Un finding `finding:accept-limitation` no exime categorías, y quien entregó el candidato no se exime de sus pruebas.

Antes de llevar a auditoría una unit high, critical o l5, ejecuta `nilo quality:doctor`: si devuelve
`decisions`, resuélvelas al empezar, con el rol que nombra cada una, no al certificar.
