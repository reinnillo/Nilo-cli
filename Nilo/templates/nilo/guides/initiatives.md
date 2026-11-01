# Initiatives: una por problema, y cada una se publica sola

Léela al convertir en trabajo una investigación, un pedido grande o las mejoras de una exploración.

## Partir el trabajo

- Una initiative resuelve un solo problema o mejora y llega sola a producción. Si el trabajo trae varios (una
  columna de datos, un cálculo, una pantalla, un correo), son varias initiatives, cada una con su árbol.
- Por cada parte, pregúntate: ¿el propietario la vería útil en producción aunque las demás no existieran? Si sí, es
  su propia initiative. Si no (un cambio de esquema y su primer uso), van juntas.
- Las fases y los bloques ordenan el trabajo dentro de una initiative; no sirven para meter otro propósito.

## Qué declarar

- `purpose` (`--initiative-purpose`, o `initiative_purpose` en `--from`): el problema en una frase, en palabras del
  propietario. Si necesitas una «y» para unir dos problemas, son dos initiatives.
- `release` (`--initiative-release`, o `initiative_release`): qué ve el propietario en producción cuando termina,
  sin las demás.
- Nilo las exige al abrir la initiative (`nilo work:add`, `nilo work:plan:write`) y las muestra en
  `nilo work:review` y en `nilo view`, para que el propietario vea de un vistazo si una mezcla cosas.

## Dependencias entre initiatives

- Una unit no depende de una unit sin terminar de otra initiative: `nilo work:add` y `nilo work:update` lo
  rechazan (`WORK-DEPENDENCY-CROSS-INITIATIVE`).
- Si una initiative aprovecha algo de otra, funciona sin ello (degradación elegante): muestra lo que hay, oculta
  lo que falta o usa un valor por defecto, y lo aprovecha cuando la otra se publique.
- Depender de una unit ya `DONE` se admite: esa parte ya está publicada y no hace esperar a nadie.
- Si dos partes no se pueden publicar por separado, van en la misma initiative.

## Árboles anteriores

- Una initiative marcada `restructure_required` (motivo «declarar propósito y publicación») sigue trabajando sus
  units. Antes de planificar más en ella, reescribe su árbol con `nilo work:plan:write` declarando `purpose` y
  `release`.
- Si ya mezcla propósitos, parte lo pendiente: el trabajo nuevo va en initiatives nuevas; lo que ya existe se
  termina donde está.
- Las dependencias cruzadas que ya había no se rompen: `nilo validate` y `nilo work:review` las avisan con su
  remedio.
