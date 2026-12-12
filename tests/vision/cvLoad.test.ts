import { describe, expect, it } from 'vitest';
import { resolveCvModule } from '../../src/vision/cv';

describe('resolveCvModule', () => {
  it('no llama al then del módulo de Emscripten (rompe en producción)', async () => {
    const mod: any = {
      then() {
        throw new TypeError('Method Promise.prototype.then called on incompatible receiver');
      },
    };
    const p = resolveCvModule(mod);
    setTimeout(() => {
      mod.Mat = function Mat() {};
      mod.onRuntimeInitialized?.();
    }, 10);
    await expect(p).resolves.toEqual({ cv: mod });
  });

  it('acepta un módulo ya listo', async () => {
    const mod = { Mat: function Mat() {} };
    await expect(resolveCvModule(mod)).resolves.toEqual({ cv: mod });
  });

  it('detecta Mat por sondeo si el aviso ya pasó', async () => {
    const mod: any = {};
    setTimeout(() => {
      mod.Mat = function Mat() {};
    }, 20);
    await expect(resolveCvModule(mod)).resolves.toEqual({ cv: mod });
  });

  it('acepta una promesa real del módulo', async () => {
    const mod = { Mat: function Mat() {} };
    await expect(resolveCvModule(Promise.resolve(mod))).resolves.toEqual({ cv: mod });
  });
});
