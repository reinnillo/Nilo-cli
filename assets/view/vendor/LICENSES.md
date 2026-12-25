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
