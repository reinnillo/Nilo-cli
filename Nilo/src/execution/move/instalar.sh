#!/bin/sh
# Instala en este equipo un proyecto que guardó «nilo project:pack». Sólo necesita Docker con compose.
# Uso: sh instalar.sh [--clave FICHERO] [--en CARPETA]
# Sin --clave la pide y no la enseña. No toca nada que ya exista: si algo falla antes de arrancar, quita lo que puso.
set -eu
paquete=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
clave=
destino=
while [ $# -gt 0 ]; do
  case $1 in
    --clave) clave=$2; shift 2 ;;
    --en) destino=$2; shift 2 ;;
    *) echo "No entiendo «$1». Uso: sh instalar.sh [--clave FICHERO] [--en CARPETA]" >&2; exit 2 ;;
  esac
done
falla() { echo "PARADO: $*" >&2; exit 1; }
paso() { echo "- $*"; }

docker info >/dev/null 2>&1 || falla "Docker no contesta en este equipo, o tu usuario no puede usarlo."
docker compose version >/dev/null 2>&1 || falla "A este Docker le falta compose."
umask 077
# En la carpeta personal: hay Docker que no alcanza /tmp.
trabajo=$(mktemp -d "${HOME:?}/.nilo-instalar.XXXXXX")
puestos=
carpeta=
arrancado=
temporal=
limpia() {
  codigo=$?
  trap - EXIT
  [ -z "$temporal" ] || docker rm -f "$temporal" >/dev/null 2>&1 || true
  if [ "$codigo" -ne 0 ] && [ -z "$arrancado" ]; then
    [ -z "$carpeta" ] || { docker run --rm --network none -v "$carpeta:/d" "$HERRAMIENTA" sh -c 'find /d -mindepth 1 -delete' >/dev/null 2>&1; rmdir "$carpeta"; } || true
    [ -z "$puestos" ] || { [ -z "${NOMBRE:-}" ] || compose down >/dev/null 2>&1; docker volume rm $puestos >/dev/null 2>&1; } || true
    [ -z "$carpeta$puestos" ] || echo "Se quitó lo que había puesto: puedes repetirlo." >&2
  fi
  rm -rf "$trabajo"
  exit "$codigo"
}
trap limpia EXIT
trap 'exit 130' INT TERM

if [ -n "$clave" ]; then cat "$clave" >"$trabajo/clave"; else
  printf 'Pega la clave del paquete (no se ve al escribir): '
  [ ! -t 0 ] || stty -echo
  read -r escrita || true
  [ ! -t 0 ] || stty echo
  echo
  printf '%s\n' "$escrita" >"$trabajo/clave"
fi
HERRAMIENTA=nilo-mudanza:1
docker load -qi "$paquete/herramienta.tar" >/dev/null || falla "No se pudo cargar la herramienta del paquete."
abre() { docker run --rm --network none -v "$paquete:/p:ro" -v "$trabajo/clave:/clave:ro" "$HERRAMIENTA" age -d -i /clave "/p/$1"; }
abre plan.age >"$trabajo/plan.tar" 2>/dev/null || falla "Esa clave no abre este paquete, o el paquete está dañado."
tar -xf "$trabajo/plan.tar" -C "$trabajo"
. "$trabajo/pasos.sh"
