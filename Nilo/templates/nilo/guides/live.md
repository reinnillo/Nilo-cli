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

## El recorrido

Es una prueba del proyecto, con la herramienta que ya use (Playwright, Cypress, un script): entra en lo publicado y hace lo
que haría un usuario en lo que más importa. Vive en el repositorio y se escribe y revisa como cualquier otra unit.

- Recibe `NILO_LIVE_URL` (la dirección), `NILO_PERSONA_SESSION` (la ruta del fichero con la sesión; no la imprimas) y
  `NILO_LIVE_EVIDENCE` (una carpeta donde dejar capturas y su informe). Sale con 0 sólo si todo funcionó.
- Que diga cada paso según lo hace: cuando falle, eso es lo que se lee. Que comprueba lo que ve el usuario al final, no sólo
  que las páginas abren.
- Capturas y vídeos, sí. Lo comprimido (`trace.zip` de Playwright) se borra: lleva la sesión dentro y no se puede tapar.
- `nilo verify:config --command "npx playwright test --config vivo.config.ts" --url https://…` y el permiso del propietario,
  una vez. Hay un límite de tiempo, el de cualquier orden de Nilo; vencido, es un fallo.

Tras cada `nilo deploy`, `next` te da `nilo verify:live`. Un `FAIL` se ve como `LIVE-FAILED`: mira `salida.txt` y las capturas
en `evidence`, busca la causa y arréglala como una unit; cuando se publique, `next` vuelve a pedir el recorrido. No lo
repitas sin haber cambiado nada, ni lo ablandes para que pase.

## Lo que la prueba crea

Un recorrido que escribe deja datos de verdad. Que los apunte según los crea, y no al final, en el fichero que nombra
`NILO_LIVE_CREATED` (JSON, con lo que haga falta para quitarlos). `nilo verify:config --cleanup "…"` declara la orden que los
quita: recibe ese fichero y la misma sesión, corre también si la prueba falló, y se puede repetir sin estropear nada. Sale
con 0 sólo si no queda nada.

Lo que no se pudo quitar se ve como `LIVE-LEFTOVERS`: corrige la limpieza y repítela con `nilo verify:clean`. No lo borres a
mano ni con otra cuenta: el límite es que la de prueba sólo puede tocar lo suyo.
