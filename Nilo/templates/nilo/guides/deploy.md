# Guía: desplegar lo aprobado

El despliegue va detrás del juez: sólo sale lo que ya está commiteado y pasó la comprobación conjunta de su bloque. No hay
modo urgente que despliegue antes; la velocidad sale de no tener saltos de más, no de saltarse al auditor.

- El proyecto declara cómo se despliega: `nilo deploy:config --command TEXT`. Sin comando, el PASS sólo
  commitea y no hay nada que desplegar.
- El propietario lo autoriza una vez, en el gate del proyecto (`nilo human-gate:list --initiative @proyecto`),
  en el mismo lote que el resto del Human-Gate. Un comando nuevo vuelve a pedirla; un «No autorizar» deja los
  PASS sin despliegue pendiente.
- Con el PASS de la última entrega, Nilo deja el bloque pendiente de desplegar y `next` te da `nilo deploy`: lo ejecutas tú, una vez
  para todo lo pendiente, desde la raíz del proyecto. El resultado, con la salida, queda en el registro de cada
  bloque (`nilo code:block:show --block REF`).
- `--verify TEXT` es un comando que sale con 0 cuando lo publicado responde (se repite hasta un minuto) y `--rollback TEXT`
  el que vuelve a lo anterior si no. Volver atrás no deshace los cambios de una base de datos. Añadirlos pide otra
  autorización.
- Desde el chat, `nilo deploy` publica el commit actual desde una copia, no la carpeta de trabajo: le falta lo que git no
  guarda (dependencias, datos, `.env`). Los ficheros que necesite se nombran con `--path`; las dependencias las instala el
  comando, y los datos van con su ruta completa o desde `$NILO_DEPLOY_PROJECT`, la carpeta de siempre.
  `$NILO_DEPLOY_COMMIT` es la versión que sale. Sin git no se publica desde el chat.
- Si se publica con Docker, regístralo una vez: `nilo quality:container --file Dockerfile --port N --apply` (o `--file
  compose.yml`). Desde entonces, al cerrar cada bloque que toque el contenedor Nilo lo construye sólo con lo que se guarda y
  mira que arranque: el fichero olvidado sale ahí y no al publicar. Las variables que necesite salen de un ejemplo sin claves
  de verdad (`--env-file .env.example`). Si no puede arrancar solo, `--build-only`.
- Con Docker Compose, dos cosas que ya fallaron: Docker 29 borra la imagen anterior al construir la nueva, así que
  nómbrala antes (`docker tag app:latest app:anterior`) y vuelve a ella en `--rollback`; y valida el fichero antes de
  levantar nada (`docker compose config -q && …`), sin abrir puertos que el proyecto no necesita.
- Si falla, no se cierra nada: lo pendiente sigue pendiente y `next` lo muestra como `DEPLOY-FAILED` con la
  salida. Corrige la causa (una unit si es del código, la configuración si es del entorno) y vuelve a desplegar.
