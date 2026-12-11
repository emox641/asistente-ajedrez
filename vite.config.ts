import { defineConfig } from 'vitest/config';

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  server: { headers: isolationHeaders },
  preview: { headers: isolationHeaders },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'jsdom',
    // OpenCV.js es CommonJS y exporta una promesa: sin transformarlo, la interop de Vitest
    // expone su `then` en el espacio de nombres y el import falla. Transformado, el
    // espacio de nombres queda { default: Promise }, igual que en el navegador con Vite.
    server: { deps: { inline: ['@techstark/opencv-js'] } },
  },
});
