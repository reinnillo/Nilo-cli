# Guía: falta una validación de calidad

Ante `QUALITY-CONFIGURATION-REQUIRED` o el bloqueo `QUALITY-VALIDATION-REQUIRED` de `next`:

1. No escribas tú el comando que falta ni inventes uno de prueba.
2. Delega al architect la propuesta de la validación: `nilo delegation:add ... --role architect`.
3. Presenta la propuesta al propietario y declara la espera con `nilo await:owner`.
4. Sólo con su decisión registrada (`nilo await:owner:resolve`), declara exactamente el comando aprobado con
   `nilo quality:validation:add --id ID --category CATEGORY --scope SCOPE --command COMMAND --apply`.
5. Vuelve a generar `nilo quality:plan`. Ninguna validación se registra sin decisión del propietario.

Si el propietario decide que la categoría no aplica a este candidato, la exime él con su passphrase:
`! nilo owner:waive --id ID --category CATEGORY --reason TEXT`, y vuelves a generar el plan con el comando que
devuelve. Vale también cuando la categoría tiene validación pero esta no puede pasar en el entorno del candidato:
`audit:create` nombra entonces la validación que falló y esta salida. Un finding `finding:accept-limitation` no
exime categorías, y tú no firmas por él.

Antes de llevar a auditoría una unit high, critical o l5, ejecuta `nilo quality:doctor`: si devuelve
`owner_decisions`, preséntalas al propietario al empezar, no al certificar.
