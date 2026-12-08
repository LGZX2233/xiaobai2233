import { createDynamicBackground } from '../module-ide/background.js';

// The legacy shell and the project desktop share a static surface treatment.
export function createParticleField(host) {
  let field, surface, disposed = false;
  return {
    attach(next) {
      if (disposed || surface === next) return;
      field?.destroy();
      surface = next;
      field = surface ? createDynamicBackground(surface, {className:'workbench-particles'}) : null;
    },
    refresh() { field?.refresh(); },
    dispose() { disposed = true; field?.destroy(); surface = field = null; },
  };
}
