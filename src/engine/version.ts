/** Versión exacta del paquete npm `stockfish` que se distribuye (bin/stockfish-19*.js/.wasm). */
export const STOCKFISH_NPM_VERSION = '19.0.2';
/** Caché del motor de varios hilos: el nombre cambia con la versión y las anteriores se borran. */
export const THREADED_ENGINE_CACHE = `engine-threaded-${STOCKFISH_NPM_VERSION}`;
