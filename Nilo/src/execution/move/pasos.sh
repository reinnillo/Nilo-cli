# Lo que instala este proyecto. Lo escribe Nilo al empaquetar: arriba van sus datos y al final sus pasos.
destino=${destino:-$HOME/$NOMBRE}
compose() { ( cd "$destino/$DONDE" && docker compose -p "$NOMBRE" $FICHEROS "$@" ); }

comprueba_sitio() {
  [ "$(docker version -f '{{.Server.Arch}}')" = "$ARQUITECTURA" ] || falla "Este equipo es de otro tipo de procesador: el proyecto es para $ARQUITECTURA."
  [ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$NOMBRE")" ] || falla "En este equipo ya hay un proyecto $NOMBRE."
  [ ! -e "$destino" ] || falla "Ya existe $destino: elige otra carpeta con --en."
  for v in $VOLUMENES; do ! docker volume inspect "$v" >/dev/null 2>&1 || falla "En este equipo ya hay datos con el nombre $v."; done
}
imagenes() { paso "Programas"; abre "$1" | docker load -q >/dev/null; for i in $IMAGENES; do docker image inspect "$i" >/dev/null 2>&1 || falla "Falta el programa $i."; done; }
# Los ficheros del proyecto quedan de quien instala; los datos conservan su dueño.
quien() { case "$(docker info -f '{{.SecurityOptions}}')" in *rootless*) ;; *) echo "--user $(id -u):$(id -g)" ;; esac; }
compara() { LC_ALL=C sort "$1" >"$trabajo/a"; LC_ALL=C sort "$2" >"$trabajo/b"; cmp -s "$trabajo/a" "$trabajo/b" && return 0
  { echo "Se guardó y aquí no está igual:"; LC_ALL=C comm -23 "$trabajo/a" "$trabajo/b" | head -10; echo "Lo que hay aquí en su lugar:"; LC_ALL=C comm -13 "$trabajo/a" "$trabajo/b" | head -10; } >&2
  falla "no coincide $3."; }
manifiesto() { docker run --rm --network none -v "$1:/d:ro" "$HERRAMIENTA" huellas /d; }
proyecto() { paso "Ficheros del proyecto"; mkdir -p "$destino"; destino=$(CDPATH= cd -- "$destino" && pwd); carpeta=$destino
  abre "$1" | docker run --rm -i --network none $(quien) -v "$destino:/d" "$HERRAMIENTA" tar -xf - -C /d --no-same-owner
  manifiesto "$destino" >"$trabajo/visto"; compara "$trabajo/$2" "$trabajo/visto" "los ficheros del proyecto"; }
crea_volumen() { docker volume create --label "com.docker.compose.project=$NOMBRE" --label "com.docker.compose.volume=$2" "$1" >/dev/null; puestos="$puestos $1"; }
red() { docker network inspect "$1" >/dev/null 2>&1 || docker network create "$1" >/dev/null; }
# datos SITIO PARTE LISTA NOMBRE: SITIO es un volumen o una carpeta.
datos() { paso "Datos: $4"; abre "$2" | docker run --rm -i --network none -v "$1:/d" "$HERRAMIENTA" tar -xf - -C /d --numeric-owner --same-owner
  manifiesto "$1" >"$trabajo/visto"; compara "$trabajo/$3" "$trabajo/visto" "$4"; }
# base SERVICIO USUARIO PARTE_ROLES LISTA [BASE PARTE]...
base() { paso "Base de datos: $1"; servicio=$1; usuario=$2; roles=$3; lista=$4; shift 4
  # Lo lee el usuario de la base, que es otro.
  mkdir -p "$trabajo/vacio"; chmod 755 "$trabajo/vacio"; temporal="$NOMBRE-restaura"
  compose run -d --no-deps --name "$temporal" -v "$trabajo/vacio:/docker-entrypoint-initdb.d:ro" "$servicio" >/dev/null 2>"$trabajo/error" || falla "No arrancó la base $servicio: $(tail -3 "$trabajo/error")"
  n=0; until docker exec "$temporal" pg_isready -q -h 127.0.0.1 -U "$usuario" 2>/dev/null; do n=$((n+1))
    [ $n -lt 120 ] && [ "$(docker inspect -f '{{.State.Running}}' "$temporal")" = true ] || falla "La base $servicio no arranca: $(docker logs --tail 5 "$temporal" 2>&1)"; sleep 1; done
  abre "$roles" | docker exec -i "$temporal" psql -q -v ON_ERROR_STOP=1 -U "$usuario" -d template1 >/dev/null
  : >"$trabajo/visto"
  while [ $# -gt 0 ]; do
    docker exec "$temporal" dropdb --if-exists --maintenance-db=template1 -U "$usuario" "$1" 2>/dev/null
    abre "$2" | docker exec -i "$temporal" pg_restore --exit-on-error -C -U "$usuario" -d template1 || falla "No se pudo restaurar la base $1."
    docker exec -i "$temporal" psql -qAt -v ON_ERROR_STOP=1 -U "$usuario" -d "$1" <"$trabajo/filas.sql" >>"$trabajo/visto"
    shift 2
  done
  compara "$trabajo/$lista" "$trabajo/visto" "la base $servicio (base, tabla y filas)"
  docker stop -t 60 "$temporal" >/dev/null; docker rm "$temporal" >/dev/null; temporal=; }
arranca() { paso "Arrancar"; arrancado=1
  compose up -d --no-build >"$trabajo/error" 2>&1 || { tail -20 "$trabajo/error" >&2; echo "Los datos están bien, pero el proyecto no arranca." >&2; exit 3; }
  n=0
  while :; do
    compose ps -a --format '{{.Service}}|{{.State}}|{{.ExitCode}}|{{.Health}}' >"$trabajo/estado"
    malos=$(awk -F'|' '($2=="exited"||$2=="dead")&&$3!="0"||$2=="restarting"||$4=="unhealthy"{print $1}' "$trabajo/estado")
    esperan=$(awk -F'|' '$4=="starting"||$2=="created"{print $1}' "$trabajo/estado")
    [ $n -ge 10 ] && [ -z "$malos$esperan" ] && break
    n=$((n+1)); [ $n -lt 120 ] || break; sleep 1
  done
  [ -z "$malos$esperan" ] || { for s in $malos $esperan; do echo "--- $s:" >&2; compose logs --no-color --no-log-prefix --tail 15 "$s" >&2; done; echo "Los datos están bien, pero no arranca: $(echo $malos $esperan)." >&2; exit 3; }
  echo "LISTO: $NOMBRE funciona en $destino, con todos sus datos comprobados."; }
