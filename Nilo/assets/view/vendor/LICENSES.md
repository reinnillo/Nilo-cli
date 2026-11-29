# Licencias de terceros de la vista

Las bibliotecas son dependencias npm de terceros y se usan tal cual, sin modificar. `manifest.json` guarda el nombre, la
versión, la licencia, el fichero y el sha256 de cada uno, y `npm run verify:package` comprueba que cada fichero casa
con su sha256, que conserva su cabecera de licencia y que los avisos van en el paquete.

## GSAP 3.15.1 (`gsap.min.js`, `Flip.min.js`, `ScrollTrigger.min.js`)

- Origen: el paquete npm `gsap@3.15.1`, carpeta `dist/`.
- Licencia, tal como la declara su `package.json`: «Standard 'no charge' license: https://gsap.com/standard-license.»
- Copyright (c) 2008-2026, GreenSock. All rights reserved.
- Términos: https://gsap.com/standard-license. El paquete npm no incluye el texto de la licencia; sus términos son
  los publicados en esa dirección.
- Cada fichero conserva su cabecera `@license` original, que no se quita ni se altera.

## three.js 0.187.0 (`three.core.js`, `three.module.js`)

- Origen: el paquete npm `three@0.187.0`, carpeta `build/`. Esa versión no publica ficheros minificados; viajan tal
  cual, sin minificar ni recompilar (unos 2,1 MB sin comprimir, unos 420 KB comprimidos en el tarball).
- Licencia: MIT. Copyright © 2010-2026 three.js authors.
- Cada fichero conserva su cabecera `@license` con `SPDX-License-Identifier: MIT`. Texto de la licencia:

  > Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
  > documentation files (the "Software"), to deal in the Software without restriction, including without limitation
  > the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
  > to permit persons to whom the Software is furnished to do so, subject to the following conditions:
  >
  > The above copyright notice and this permission notice shall be included in all copies or substantial portions
  > of the Software.
  >
  > THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
  > THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
  > AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
  > CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
  > IN THE SOFTWARE.
