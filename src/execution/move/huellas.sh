#!/bin/sh
# La huella de cada fichero de una carpeta (huellas CARPETA), o de lo que trae un tar por la entrada (huellas -).
if [ "$1" = - ]; then exec tar -xf - --to-command='printf "%s  %s\n" "$(sha256sum | cut -c1-64)" "./${TAR_FILENAME#./}"'; fi
cd "$1" && find . -type f -print0 | xargs -0 -r sha256sum
