# Guía: probar el sistema publicado como un usuario

## La cuenta de prueba

Nilo entra en el sistema real sólo con una cuenta que el propietario creó para probar, y sin que nadie vea su sesión.

1. Que el sistema tenga una cuenta de prueba, con lo mínimo que haga falta: lo que esa cuenta no puede hacer es el límite de
   verdad. Crearla la decide el propietario.
2. Busca o escribe la orden que saca su sesión: entra como esa cuenta y escribe la sesión en su salida, y nada más (un token,
   una cookie o el JSON que use la herramienta de pruebas). La cuenta va escrita dentro de la orden, no se le pasa; ninguna
   clave va escrita en ella.
3. `nilo persona:config --label "Titular de prueba" --scope "ver y enviar facturas de prueba" --command "…"`. Enseña al
   propietario la cuenta y la orden, y pregúntale el permiso (`nilo human-gate:list --initiative @proyecto`). Vale hasta que
   cambie algo.
4. `nilo persona:check` dice si la orden da una sesión.

No ejecutes tú esa orden: su salida es la sesión y quedaría en la conversación. Nilo la corre, la guarda mientras dura en un
fichero que borra al acabar y la tapa en todo lo que enseña o registra. Si falla, corrige con el motivo que da
`persona:check`; no la pruebes a mano.
