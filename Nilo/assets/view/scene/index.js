// La entrada de las escenas 3D (R1, 22.4.0): la única que importa Three. El bundle clásico de la vista la carga con
// `import()` sólo al abrir una vista 3D, así que con el conmutador en 2D no se descarga nada de esto.

import * as THREE from "../vendor/three.module.js";
import { createStage } from "./stage.js";
import { SCENES } from "./scenes.js";

/** Las secciones del modelo de la vista de las que sale cada escena: sólo un cambio en ellas la actualiza. */
export const sections = (kind) => SCENES[kind]?.sections ?? [];

/** Abre la escena `kind` en `host` con los datos de la vista; devuelve el escenario (update, dispose). */
export function open(host, kind, data, options = {}) {
  const scene = SCENES[kind];
  if (!scene) throw new Error(`VIEW-SCENE-UNKNOWN: ${kind} no es una escena de la vista`);
  return createStage(host, { THREE, scene: scene.build, data, label: scene.label, ...options });
}
