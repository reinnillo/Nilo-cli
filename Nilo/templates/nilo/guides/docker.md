# Guía: el Docker de cada proyecto

El Docker de un equipo es de todos: quien puede usarlo ve, para y borra los contenedores de cualquier proyecto, también
los que usan los clientes. Con `nilo docker:on`, este proyecto tiene uno suyo y el agente trabaja en ése.

## Encenderlo

1. `nilo docker:on`, en la carpeta del proyecto. La primera vez baja su imagen (unos 150 MB). Sólo en Linux; si falta
   algo en el equipo, la orden dice qué y cómo se arregla. Lo que lleve `sudo` lo corre el propietario.
2. Ya lo usan el chat, las pruebas que corre Nilo y las sesiones de Claude que se abran después. En una sesión abierta, en
   Codex o en una terminal, copia las líneas de `use` en la misma orden, antes de `docker`.
3. Se apaga solo tras 30 minutos sin contenedores en marcha y se enciende al hacer falta. En una sesión, si no contesta,
   `nilo docker:on` lo enciende. Lo que guarda no se pierde al apagarse.

## Lo que cambia respecto al Docker de siempre

- **La dirección.** Lo que abre un contenedor (`-p 3000:3000`) se ve en `NILO_DOCKER_ADDRESS`, no en `localhost`, y sólo
  desde ese equipo. Entre contenedores, por su nombre, como siempre.
- **Las carpetas.** Sólo se monta la del proyecto. Montar otra falla. Las pruebas de un bloque corren en una copia
  fuera de ella: un compose que monta el código no lo ve ahí; cópialo en la imagen (`COPY`).
- **Las claves.** Los `.env` montados se ven tapados, como en el chat; `env_file:` y `environment:` sí funcionan, porque los
  lee la orden. El propietario lo cambia con `nilo chat:project --secrets`. `.git/hooks`, `.claude` y `.codex` no se escriben.
- **Los topes.** Memoria y procesador son del conjunto (`nilo docker:on --memory MB --cpus N`); un límite por contenedor no
  tiene efecto.
- **Publicar.** `nilo deploy` sigue usando el Docker del equipo: lo de aquí es para construir y probar.

## Hasta dónde protege

El chat trabaja encerrado: ahí el agente no alcanza otro Docker. Una sesión de terminal corre con la cuenta del
propietario, y podría volver al del equipo a propósito; esto evita el descuido. Las sesiones desatendidas siguen sin usar
`docker`. Un contenedor sale a internet, y a lo que este equipo ofrezca en su red.

## Quitarlo

`nilo docker:off` dice qué contenedores y qué datos se pierden, y no borra nada; con `--yes`, lo quita del todo. Si hay
una base de datos con algo que importe, sácalo antes.
