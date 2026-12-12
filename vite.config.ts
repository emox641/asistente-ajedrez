import { defineConfig } from 'vitest/config';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { VitePWA } from 'vite-plugin-pwa';
import { pwaOptions } from './pwa.config.ts';

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

// `npm run dev:https` (HTTPS=1): certificado autofirmado para abrir la cámara desde el
// iPhone en la red local. Sin la variable, dev, build y pruebas quedan igual.
const https = process.env.HTTPS === '1';

export default defineConfig({
  plugins: [https && basicSsl(), VitePWA(pwaOptions)],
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
