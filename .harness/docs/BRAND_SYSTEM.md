# Nilo — Sistema de marca

```text
DOC-ID: DOC-BRAND-SYSTEM
STATUS: ACTIVE
OWNER: product-designer
UNIT: HUPGRADE-BRAND-SYSTEM
LAST-VERIFIED: 2026-09-14
UPDATE-TRIGGERS: cambia la decisión del propietario, se reserva o pierde el dominio, o cambia el contrato de distribución.
```

## Navegación

- [Índice documental](README.md)
- [Sistema de diseño](DESIGN_SYSTEM.md)
- [Producto](PRODUCT.md)
- [Descubrimiento de marca](BRAND_DISCOVERY.md)

## Decisión humana vigente

El propietario aprobó el 2026-09-14:

- **Marca de producto:** `Nilo`.
- **Paquete distribuible:** `nilo-cli`.
- **Símbolo:** una garza del Nilo geométrica en vuelo; es figurativa, no una letra ni un monograma.
- **Transición:** corte `major`, sin compatibilidad. La identidad, paquete y comando heredados dejan de formar parte del producto activo o distribuible.

Esta sección registra una decisión humana. No es evidencia de una reserva de marca, dominio, npm o GitHub, ni autoriza publicación, cambio de código o reescritura histórica.

## Contrato de identidad

Nilo es la capa de producto que gobierna trabajo de agentes con unidades, roles, claims, evidencia y gates. El nombre se escribe siempre `Nilo` en prosa y `nilo-cli` para el paquete. El comando final propuesto para implementar es `nilo`; el developer debe confirmar su declaración exacta en el manifiesto y tests de distribución.

| Elemento | Contrato | No permitido |
| --- | --- | --- |
| Nombre | `Nilo` | variantes, abreviaturas, sufijos descriptivos o la identidad heredada en superficie activa |
| Paquete | `nilo-cli` | publicar o documentar el paquete heredado como instalable |
| Comando | `nilo` | alias, wrapper o aviso de compatibilidad del comando heredado |
| Directorio de estado | `.harness/` se conserva como contrato de disco, no como nombre de producto | renombrarlo dentro de esta migración de marca |
| Historia publicada | conserva sus nombres originales y hashes | reescribir releases, recibos, artefactos, historia o evidencia para simular que siempre se llamó Nilo |

La separación entre producto y estado en disco es intencional: `.harness/` permanece por compatibilidad de datos, aunque ninguna superficie de producto nueva debe presentarlo como marca.

## Símbolo: garza geométrica en vuelo

### Construcción

El símbolo representa una garza del Nilo vista de perfil, ascendiendo de izquierda a derecha. Se resuelve con formas planas y angulares: ala superior dominante, cuello largo en curva segmentada, pico fino orientado a la derecha, cola corta y espacio negativo que separe ala y cuerpo. La silueta debe ser reconocible como ave antes de leer cualquier texto.

- No incluye letras, iniciales, palabras, ojos detallados, plumas realistas, sombras, degradados ni contornos decorativos.
- La versión primaria es un símbolo sólido de un color; su contraforma debe sobrevivir a 16 px.
- El wordmark, cuando exista, es un elemento separado: símbolo a la izquierda, `Nilo` a la derecha. El símbolo debe funcionar también solo como favicon, icono de CLI y avatar.
- Área de protección mínima: una vez la anchura del pico alrededor de los cuatro lados. Nunca se encierra en una pastilla, círculo o caja salvo donde la plataforma lo exija.
- Tamaño mínimo: 16 px para símbolo digital; 8 mm para impresión. Por debajo de ese límite se usa sólo la silueta simplificada aprobada, no se reduce un detalle complejo.

### Variantes autorizadas

| Variante | Uso | Regla |
| --- | --- | --- |
| Primaria tinta | fondos claros, CLI, documentos | garza azul Nilo sobre blanco o gris niebla |
| Reversa | fondos oscuros | garza blanca; no se invierten sólo partes de la silueta |
| Monocroma | terminales y limitaciones de impresión | una sola tinta, sin degradado |
| App icon | favicon, avatar, app launcher | silueta sin wordmark, con margen de protección |

No se autorizan versiones 3D, ilustrativas, con textura, con rasgos animales realistas ni una garza construida con caracteres tipográficos.

## Sistema visual

### Color

| Token de intención | Valor | Uso |
| --- | --- | --- |
| Azul Nilo | `#075985` | color primario, símbolo y acciones principales |
| Azul profundo | `#082F49` | fondos oscuros y estados de énfasis alto |
| Carrizo | `#B45309` | acento escaso para foco, avisos no críticos o detalles editoriales |
| Niebla | `#F8FAFC` | fondos claros |
| Tinta | `#0F172A` | texto principal |
| Grafito | `#475569` | texto secundario y bordes |

El azul Nilo comunica agua, dirección y control sereno; Carrizo es acento, nunca color de cuerpo de texto ni sustituto del azul. El developer debe verificar contraste WCAG AA en cada combinación aplicada; esta tabla no certifica combinaciones que aún no existan en interfaz.

### Tipografía y composición

- Interfaz y documentación: una sans-serif de sistema legible, con jerarquía por tamaño y peso, no por mayúsculas sostenidas.
- Código, comandos y rutas: tipografía monoespaciada del entorno.
- Títulos: frase en mayúscula inicial; comandos, flags, IDs y rutas conservan su literal técnico.
- La composición privilegia espacio, columnas simples y evidencia escaneable. El símbolo aparece una vez por superficie principal; no se usa como viñeta repetida.

## Voz

La voz de Nilo es precisa, calmada y verificable: dice qué ocurrió, qué evidencia lo respalda y qué falta. Prefiere verbos directos y estados observables.

| Preferir | Evitar |
| --- | --- |
| `Validación falló: falta aprobación de ejecución.` | `Algo salió mal.` |
| `La unit está bloqueada por una decisión humana.` | `No podemos continuar por ahora.` |
| `Evidencia: recibo X; alcance: Y.` | promesas vagas, tono celebratorio o certeza sin prueba |

No antropomorfizar el sistema, no usar lenguaje de vigilancia punitiva y no presentar una inferencia como hecho. La superficie de terminal conserva la sobriedad: color como señal secundaria, nunca como único portador de estado.

## Política de transición major

La migración es una sustitución, no una ventana de coexistencia.

1. El release major introduce `Nilo`, `nilo-cli` y el comando `nilo` en todas las superficies activas y distribuibles.
2. No se entrega alias, wrapper, paquete puente, doble binario, redirección de documentación ni aviso de deprecación para la identidad heredada.
3. Plantillas, prompts, perfiles, ayuda de CLI, metadatos de paquete, documentación activa y esquemas que formen parte del producto distribuido no deben exponer la identidad heredada, salvo la excepción histórica siguiente.
4. No se cambian artefactos ya publicados, checksums, recibos, entradas históricas de release, registros de auditoría ni historia Git. Esos materiales pueden conservar el nombre con el que fueron emitidos; se etiquetan como históricos cuando una lectura actual pueda confundirlos con una superficie activa.
5. `.harness/` no se renombra: cambiarlo es una migración de datos independiente, con riesgos y unit propia. Su permanencia no concede compatibilidad de marca ni de comando.

La migración falla si una superficie activa o distribuible mantiene la identidad heredada. Una coincidencia encontrada únicamente en historia inmutable no es fallo de marca, pero debe quedar fuera de las fuentes generadas y documentos de producto actuales.

## Riesgos y decisiones pendientes

| Riesgo o dependencia | Estado | Condición de cierre / responsable |
| --- | --- | --- |
| Dominio para los `$id` de esquemas | **No reservado ni verificado** | El propietario verifica disponibilidad, titularidad y compra antes de cambiar cualquier `$id`. Sin ello, los IDs actuales no se sustituyen por una conjetura. |
| Nombre `nilo-cli` en npm | verificado libre el 2026-09-14, no reservado | El propietario reserva/publica según la política de release aprobada; la comprobación pasada no garantiza disponibilidad actual. |
| Marca registrada | no verificada | Revisión legal en jurisdicciones relevantes antes de anuncio o distribución pública. |
| Organización/repositorio | candidatos verificados, no reservados | El propietario elige y reserva `reinnillo-labs/nilo` o `reinnillo-labs/nilo-cli` antes de enlazar documentación pública. |
| Cambio de identidad de esquema | alto impacto | Unit separada y decisión de dominio; no se combina con el renombrado de superficie. |
| Consumidores que invocan el comando heredado | rotura intencional | Comunicar como breaking change del major; no crear capa compatible. |

## Handoff verificable a desarrollo

El developer de `HUPGRADE-BRAND-MIGRATION` debe demostrar, sobre el candidato:

- las superficies activas/distribuibles usan sólo `Nilo`, `nilo-cli` y `nilo` según el contrato;
- no existe bin, wrapper, alias o paquete de compatibilidad de la identidad heredada;
- las búsquedas de la identidad heredada se clasifican en `historia inmutable` o `violación activa`, sin modificar la primera;
- `.harness/` sigue siendo el directorio de estado y no se publicita como la marca;
- el símbolo se implementa sólo si hay un asset aprobado que cumpla esta especificación; no se sustituye por una letra;
- cualquier cambio de `$id` está bloqueado hasta que haya prueba de dominio bajo control del propietario;
- pruebas de empaquetado, CLI y documentación cubren el corte major y el `validate --scope integrity` de la unit pasa.

## Evidencia

- Decisión humana registrada en el turno del propietario del 2026-09-14: marca Nilo, símbolo figurativo y corte major sin compatibilidad.
- [BRAND_DISCOVERY.md](BRAND_DISCOVERY.md), secciones 1, 2 y 8: el estado `.harness/` y los `$id` son contratos técnicos distintos de la marca; las reservas anteriores no equivalen a reserva actual.
- `.harness/work/queue/UNASSIGNED/units/hupgrade-brand-system.json`: objetivo, write-set, aceptación y validación de esta unit.
- `.harness/docs/STATUS.md`: verificación anterior de disponibilidad de `nilo-cli` y candidatos de repositorio; no es prueba de reserva.

## Fuera de alcance

- Crear el asset visual, publicar paquetes, reservar dominios/repositorios, cambiar código, esquemas o distribución.
- Reescribir historia, artefactos emitidos o recibos.
- Certificar la implementación de esta especificación.
