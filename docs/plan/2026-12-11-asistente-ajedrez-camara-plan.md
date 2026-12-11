# Asistente de ajedrez por cámara — Plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** PWA para iPhone que detecta un tablero (físico o chess.com en pantalla) con la cámara, sigue la partida contra un bot y resalta sobre la imagen la mejor jugada de Stockfish a fuerza completa.

**Architecture:** Todo corre en el navegador. Tubería por fotograma: cámara → detección del tablero (OpenCV.js, homografía) → muestreo de casillas → ocupación discreta → deducción de la jugada contra las jugadas legales (chess.js) → Stockfish (Web Worker) → superposición en canvas. Una `GameSession` pura (sin DOM) orquesta los estados y es la pieza más probada.

**Tech Stack:** Vite + TypeScript, Vitest, chess.js, @techstark/opencv-js, stockfish (WASM, red NNUE completa), vite-plugin-pwa, Vercel (cabeceras COOP/COEP).

**Spec:** `docs/diseno/2026-12-11-asistente-ajedrez-camara-diseno.md`

**Quién hace qué:** cada tarea indica **[Claude]** o **[Codex]**. Las tareas de Codex las lanza Claude con
`& "$env:APPDATA\npm\codex.cmd" exec --skip-git-repo-check --sandbox workspace-write "<texto de la tarea + ruta de este plan>"`
desde la raíz del proyecto; Claude revisa el diff, corre las pruebas y hace el commit.

## Global Constraints

- Dispositivo objetivo: iPhone 15 Pro, Safari / PWA instalada desde Safari. Cámara trasera (`facingMode: "environment"`).
- Motor **sin límite de fuerza** (sin `UCI_LimitStrength`), red NNUE completa, tiempo por jugada por defecto **1500 ms**.
- Recomendación visible en **≤ 3 s** desde que la imagen se estabiliza tras la jugada del bot.
- **Nunca** aceptar una jugada de baja confianza en silencio: o se acepta con confianza, o se pide corrección.
- Resolución de procesamiento: el fotograma se reduce a **640 px** de ancho antes de la visión.
- Estabilidad: diferencia media absoluta entre fotogramas (0–255, gris) **< 4** durante **15 fotogramas seguidos** (~0.5 s).
- Sin servidor, sin cuentas, sin funciones para ocultar el uso. Uso previsto: contra bots y práctica.
- Funciona sin conexión tras la primera carga. Código público (GPL por Stockfish).
- Textos de la interfaz en español.

## Review Focus

1. **Mano tapando el tablero / tablero perdido a mitad de partida** → no se acepta ninguna jugada mientras dure; al volver, se compara contra la última imagen estable válida. (Prueba en Tarea 3.)
2. **El bot responde casi al instante** → los cambios de dos jugadas llegan juntos y se deducen como secuencia tuya + bot. (Prueba en Tarea 2.)
3. **Resaltado amarillo de chess.com en la última jugada** → no cambia la ocupación de una casilla vacía. (Prueba en Tarea 5.)
4. **El usuario juega otra jugada distinta a la recomendada** → la partida sigue la jugada real, no la recomendada. (Prueba en Tarea 3.)
5. **Fin de partida (mate, ahogado, tablas)** → no se llama al motor y se muestra el resultado. (Prueba en Tarea 3.)

---

## Estructura de archivos

```
pruebas/
  index.html
  vite.config.ts            # PWA + cabeceras COOP/COEP en dev
  vercel.json               # cabeceras COOP/COEP en producción
  src/
    types.ts                # contratos compartidos (Tarea 1)
    game/
      boardGeometry.ts      # índices, orientación, posición inicial
      inferMove.ts          # deducción de jugadas (pura)
      GameSession.ts        # máquina de estados (pura)
    engine/
      uci.ts                # parseo UCI (puro)
      StockfishEngine.ts    # Worker + selección 1 hilo / multihilo
    vision/
      cv.ts                 # carga de OpenCV.js
      homography.ts         # matemática de homografía (pura)
      detectBoard.ts        # esquinas del tablero
      sampleSquares.ts      # ocupación por casilla
      stability.ts          # detector de imagen quieta
    overlay/
      drawOverlay.ts        # casillas iluminadas + flecha + suavizado
    ui/
      setupScreen.ts        # elegir color y modo
      miniBoard.ts          # mini-tablero + corrección táctil
      statusBar.ts          # estados y botones
    camera.ts               # getUserMedia
    main.ts                 # bucle principal, une todo
  public/                   # iconos PWA
  tools/replay.ts           # pasa un vídeo grabado por la tubería y compara con un PGN
  tests/                    # Vitest, espejo de src/
  testdata/                 # vídeos/fotos del usuario + PGN
```

---

### Task 1: Esqueleto del proyecto y contratos **[Claude]**

**Files:**
- Create: `package.json`, `tsconfig.json`, `vite.config.ts`, `vercel.json`, `index.html`, `src/types.ts`, `src/game/boardGeometry.ts`, `tests/game/boardGeometry.test.ts`, `.gitignore`

**Interfaces:**
- Produces (`src/types.ts`):

```ts
export type Color = 'w' | 'b';
export type Mode = 'physical' | 'screen';
/** Índice 0..63: idx = rank * 8 + file, a1 = 0, h1 = 7, a8 = 56, h8 = 63. */
export type SquareIdx = number;
export type Cell = 'empty' | 'light' | 'dark';
/** Celda observada con confianza 0..1. Array de 64 en índices SquareIdx. */
export interface ObservedCell { cell: Cell; confidence: number }
export type Observation = ObservedCell[];
/** Rejilla rectificada tal como sale de la imagen: fila 0 = arriba de la imagen. */
export type GridObservation = ObservedCell[]; // 64, idx = row * 8 + col
export type Orientation = 'white-bottom' | 'white-top';
export interface UciMove { from: string; to: string; promotion?: 'q' | 'r' | 'b' | 'n' } // 'e2','e4'
export interface Point { x: number; y: number }
export type Corners = [Point, Point, Point, Point]; // TL, TR, BR, BL en la imagen
export interface Engine {
  init(): Promise<void>;
  bestMove(fen: string, movetimeMs: number): Promise<UciMove>;
  stop(): void;
}
```

- Produces (`src/game/boardGeometry.ts`):
  - `squareName(idx: SquareIdx): string` / `squareIdx(name: string): SquareIdx`
  - `gridToBoard(grid: GridObservation, o: Orientation): Observation` — con `white-bottom`, fila 7 de la imagen = rank 1 y col 0 = file a; con `white-top`, fila 0 = rank 1 y col 0 = file h.
  - `boardToGridCell(idx: SquareIdx, o: Orientation): { row: number; col: number }`
  - `expectedCells(fen: string): Cell[]` — pieza blanca = `light`, negra = `dark`.
  - `detectStartOrientation(grid: GridObservation): Orientation | null` — devuelve orientación si filas 0,1,6,7 ocupadas, 2–5 vacías (confianza ≥ 0.6 en ≥ 60 de 64) y las dos filas de un lado son mayoritariamente `light`; si no, `null`.

- [ ] **Step 1:** `git init`, `npm create vite@latest . -- --template vanilla-ts`, instalar `chess.js @techstark/opencv-js stockfish` y de desarrollo `vitest vite-plugin-pwa jsdom`. `vercel.json` y `vite.config.ts` (server.headers) con `Cross-Origin-Opener-Policy: same-origin` y `Cross-Origin-Embedder-Policy: require-corp`.
- [ ] **Step 2: Pruebas que fallan** en `tests/game/boardGeometry.test.ts`:
  - `squareName(0) === 'a1'`, `squareName(63) === 'h8'`, `squareIdx('e4') === 28`.
  - `gridToBoard` con `white-bottom`: celda de rejilla `row 7, col 4` → índice de `e1`; con `white-top`: `row 0, col 3` → `e1`.
  - `expectedCells(START_FEN)`: `e2` = `light`, `e7` = `dark`, `e4` = `empty`.
  - `detectStartOrientation` sobre una rejilla de posición inicial con blancas abajo → `'white-bottom'`; volteada → `'white-top'`; con `e4` ocupada (partida empezada) → `null`.
- [ ] **Step 3:** `npx vitest run tests/game/boardGeometry.test.ts` → FAIL.
- [ ] **Step 4:** Implementar `src/types.ts` y `src/game/boardGeometry.ts`.
- [ ] **Step 5:** `npx vitest run` → PASS. `npm run build` sin errores.
- [ ] **Step 6:** Commit `chore: esqueleto del proyecto y contratos compartidos`.

---

### Task 2: Deducción de jugadas **[Claude]**

**Files:**
- Create: `src/game/inferMove.ts`, `tests/game/inferMove.test.ts`

**Interfaces:**
- Consumes: `Observation`, `UciMove`, `expectedCells` (Tarea 1); `Chess` de chess.js.
- Produces:

```ts
export type InferResult =
  | { kind: 'moves'; moves: UciMove[]; score: number }   // 1 o 2 jugadas, en orden
  | { kind: 'ambiguous'; candidates: UciMove[][] }        // pedir corrección
  | { kind: 'nochange' };
export function inferMove(fen: string, obs: Observation): InferResult;
```

Algoritmo (no lo fijan las pruebas, por eso va aquí):
- `mismatch(expected, obs) = Σ obs[i].confidence` sobre las casillas donde `expected[i] !== obs[i].cell`.
- Si `mismatch(expectedCells(fen), obs) ≤ 0.5` → `nochange`.
- Para cada jugada legal `m`: `s = mismatch(expectedCells(fen tras m), obs)`. Mejor `s1` y segundo `s2`.
- Si `s1 ≤ 0.5` y `s2 - s1 ≥ 1.5` → `moves: [m]`. Si `s1 ≤ 0.5` y no hay margen → `ambiguous` con los empatados.
- Si `s1 > 0.5`: repetir con secuencias de 2 jugadas (todas las legales y la respuesta legal a cada una), mismo criterio.
- Si nada da `≤ 0.5` → `ambiguous` con los 3 mejores candidatos de 1 o 2 jugadas.
- Promoción: generar solo la de dama como candidato (la corrección permite cambiarla, Tarea 3).

- [ ] **Step 1: Pruebas que fallan** (construir `obs` desde un FEN con un helper `obsFromFen(fen, confidence = 0.9)`):
  - `e2e4` desde el inicio → `{kind:'moves', moves:[{from:'e2',to:'e4'}]}`.
  - Captura `exd5` → detectada (la casilla `d5` cambia de `dark` a `light`).
  - Enroque corto blanco (4 casillas) → `{from:'e1',to:'g1'}`.
  - Captura al paso (3 casillas) → detectada.
  - Promoción → `{from:'e7', to:'e8', promotion:'q'}`.
  - Observación idéntica al FEN → `nochange`.
  - Dos jugadas juntas `e2e4` + `e7e5` → `moves` de longitud 2 en ese orden.
  - Ruido: una casilla aleatoria errónea con confianza 0.2 → sigue detectando la jugada correcta.
  - Ambigua: `obs` donde las casillas de origen tienen confianza 0.1 y dos jugadas explican el destino igual → `ambiguous`.
  - Basura (12 casillas cambiadas) → `ambiguous`, nunca `moves`.
- [ ] **Step 2:** `npx vitest run tests/game/inferMove.test.ts` → FAIL.
- [ ] **Step 3:** Implementar `inferMove` con el algoritmo de arriba.
- [ ] **Step 4:** → PASS. Además medir: la búsqueda de 2 jugadas en una posición de medio juego tarda < 150 ms en Node (prueba con `performance.now()`).
- [ ] **Step 5:** Commit `feat(game): deducción de jugadas a partir de casillas observadas`.

---

### Task 3: Sesión de partida (máquina de estados) **[Claude]**

**Files:**
- Create: `src/game/GameSession.ts`, `tests/game/GameSession.test.ts`

**Interfaces:**
- Consumes: `inferMove` (Tarea 2), `Engine`, `Observation`, `GridObservation`, `detectStartOrientation`, `gridToBoard` (Tarea 1).
- Produces:

```ts
export type SessionState =
  | { s: 'waiting-start' }
  | { s: 'board-lost' }
  | { s: 'opponent-turn' }
  | { s: 'thinking' }
  | { s: 'your-turn'; best: UciMove }
  | { s: 'needs-correction'; candidates: UciMove[][] }
  | { s: 'game-over'; result: 'checkmate' | 'stalemate' | 'draw' };
export class GameSession {
  constructor(player: Color, engine: Engine, movetimeMs?: number); // por defecto 1500
  get state(): SessionState;
  get fen(): string;
  get orientation(): Orientation | null;
  onChange(cb: (s: SessionState) => void): void;
  /** Llamado solo con imágenes estables. null = tablero no visible. */
  onStableGrid(grid: GridObservation | null): Promise<void>;
  applyCorrection(moves: UciMove[]): Promise<void>;
  undo(): void;
  reset(): void;
}
```

- [ ] **Step 1: Pruebas que fallan** (con un `FakeEngine` que devuelve una jugada fija):
  - Rejilla de posición inicial → sale de `waiting-start`; jugador blancas → `thinking` → `your-turn` con la jugada del motor.
  - Jugador negras → `opponent-turn` hasta ver la primera jugada de blancas.
  - El usuario juega una jugada **distinta** a la recomendada → `fen` refleja la jugada real.
  - `onStableGrid(null)` → `board-lost`; al volver con la misma posición → vuelve al estado previo sin jugada nueva.
  - Resultado `ambiguous` → `needs-correction`; `applyCorrection` aplica y continúa.
  - Posición de mate tras la jugada del bot → `game-over` y el `FakeEngine` **no** recibe llamada.
  - Dos jugadas de una vez (tuya + bot) → avanza ambas y vuelve a `your-turn`.
  - `undo()` deshace la última jugada; `reset()` → `waiting-start`.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** Implementar. La orientación se fija con `detectStartOrientation` en la primera rejilla inicial y no cambia hasta `reset()`.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(game): sesión de partida con estados y correcciones`.

---

### Task 4: Motor Stockfish **[Codex]**

**Files:**
- Create: `src/engine/uci.ts`, `src/engine/StockfishEngine.ts`, `tests/engine/uci.test.ts`, `tests/engine/StockfishEngine.test.ts`

**Interfaces:**
- Consumes: `Engine`, `UciMove` (Tarea 1).
- Produces: `class StockfishEngine implements Engine`; `parseBestMove(line: string): UciMove | null`.

- [ ] **Step 1: Pruebas que fallan:**
  - `parseBestMove('bestmove e2e4 ponder e7e5')` → `{from:'e2',to:'e4'}`; `'bestmove e7e8q'` → con `promotion:'q'`; `'info depth 10'` → `null`; `'bestmove (none)'` → `null`.
  - `StockfishEngine` con un Worker falso: `init()` envía `uci`, espera `uciok`, envía `isready`/`readyok`; `bestMove(fen, 1500)` envía `position fen <fen>` y `go movetime 1500`; nunca envía `UCI_LimitStrength`.
  - Si `crossOriginIsolated` es `true` usa el build multihilo y envía `setoption name Threads value <min(navigator.hardwareConcurrency - 1, 4)>`; si no, el build de un hilo.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** Implementar. Los archivos `.js/.wasm/.nnue` del paquete `stockfish` se copian a `public/engine/` y el Worker se crea desde ahí. Red NNUE completa.
- [ ] **Step 4:** → PASS. Claude verifica además en el iPhone que una jugada desde una posición de medio juego llega en < 2 s.
- [ ] **Step 5:** Commit `feat(engine): Stockfish en Web Worker a fuerza completa`.

---

### Task 5: Visión — homografía, detección, muestreo, estabilidad **[Claude]**

**Files:**
- Create: `src/vision/cv.ts`, `src/vision/homography.ts`, `src/vision/detectBoard.ts`, `src/vision/sampleSquares.ts`, `src/vision/stability.ts` y sus pruebas en `tests/vision/`, imágenes sintéticas en `tests/fixtures/`

**Interfaces:**
- Consumes: `Corners`, `Point`, `GridObservation`, `Mode` (Tarea 1).
- Produces:
  - `loadCv(): Promise<void>`
  - `homographyFromCorners(c: Corners): number[]` (3×3, de tablero unitario [0,8]² a imagen) y `project(h: number[], p: Point): Point`
  - `detectBoard(frame: ImageData, prev: Corners | null): Corners | null`
  - `sampleSquares(frame: ImageData, c: Corners, mode: Mode): GridObservation`
  - `class StabilityDetector { push(gray: ImageData): boolean }` (true cuando lleva 15 fotogramas con diferencia < 4)
  - `angleOk(c: Corners): boolean` — falso si el lado lejano del tablero mide < 55 % del cercano (celular demasiado inclinado).

Decisiones:
- Muestreo de cada casilla en la **franja inferior 40 %** de la casilla rectificada (base de la pieza).
- Ocupación por densidad de bordes (Canny) en la franja; color de la pieza por luminancia media de los píxeles de borde-interior comparada con la luminancia del fondo de casilla. Umbrales iniciales: ocupada si densidad > 0.08; se ajustan en la Tarea 8.
- Modo `screen`: desenfoque gaussiano 5×5 antes de Canny (moiré). Nunca se usa el color medio de la casilla (resaltado de chess.com).
- `detectBoard` con `prev` busca cerca de las esquinas previas; sin `prev`, el cuadrilátero convexo más grande con área > 15 % de la imagen.

- [ ] **Step 1: Pruebas que fallan:**
  - `homographyFromCorners` + `project`: la esquina (0,0) va a TL, (8,8) a BR, error < 0.5 px.
  - `detectBoard` sobre `fixtures/board-topdown.png` y `board-perspective.png` (tableros renderizados) → esquinas a < 6 px de las reales; sobre imagen sin tablero → `null`.
  - `sampleSquares` sobre la posición inicial renderizada → 64/64 celdas correctas.
  - **Review Focus 3:** posición renderizada estilo chess.com con `e2` y `e4` coloreadas en amarillo y `e2` vacía → `e2` sigue `empty`.
  - Pieza alta en `e2` vista en perspectiva → `e3` sigue `empty` (gracias a la franja de la base).
  - `StabilityDetector`: 14 fotogramas iguales → false; el 15.º → true; un fotograma con una "mano" (rectángulo) reinicia la cuenta.
  - `angleOk`: trapecio con lado lejano al 50 % → false; al 80 % → true.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** Implementar (OpenCV.js funciona en Node para las pruebas; las imágenes sintéticas se generan con un script en `tests/fixtures/make.ts`).
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(vision): detección de tablero, muestreo por casilla y estabilidad`.
- [ ] **Step 6:** Lanzar a **Codex** en modo solo lectura para revisar `src/vision/` y la Tarea 2; Claude evalúa sus observaciones y corrige lo que proceda (commit aparte).

---

### Task 6: Interfaz: configuración, mini-tablero, estados **[Codex]**

**Files:**
- Create: `src/ui/setupScreen.ts`, `src/ui/miniBoard.ts`, `src/ui/statusBar.ts`, `src/ui/styles.css`, `tests/ui/*.test.ts` (jsdom)

**Interfaces:**
- Consumes: `Color`, `Mode`, `UciMove`, `SessionState` (Tareas 1 y 3).
- Produces:
  - `showSetup(root: HTMLElement): Promise<{ player: Color; mode: Mode }>`
  - `class MiniBoard { constructor(root: HTMLElement); render(fen: string, highlight?: UciMove, flipped?: boolean): void; pickMove(fen: string, candidates?: UciMove[][]): Promise<UciMove[]> }` — `pickMove` permite tocar origen y destino, ofrece elegir pieza en promoción y, si hay candidatos, los muestra primero como botones.
  - `class StatusBar { constructor(root: HTMLElement, h: { onUndo(): void; onReset(): void; onChangeColor(): void }); show(s: SessionState): void }`

Textos exactos de estado: `waiting-start` "Apunta al tablero en la posición inicial", `board-lost` "No veo el tablero", `opponent-turn` "Esperando la jugada del bot", `thinking` "Pensando…", `your-turn` "Tu turno", `needs-correction` "No estoy seguro: toca la jugada que se hizo", `game-over` "Partida terminada". Guía de ángulo: "Levanta más el celular".

- [ ] **Step 1: Pruebas que fallan** (jsdom): `showSetup` resuelve con `{player:'b', mode:'screen'}` al pulsar esos botones; `MiniBoard.pickMove` resuelve `[{from:'e2',to:'e4'}]` tras tocar `e2` y `e4`; en promoción permite elegir caballo; `StatusBar.show` muestra cada texto exacto.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** Implementar; botones ≥ 44 px (táctil en iPhone), compatible con la zona segura (`env(safe-area-inset-*)`).
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(ui): configuración, mini-tablero y barra de estado`.

---

### Task 7: Superposición, cámara e integración **[Claude]**

**Files:**
- Create: `src/overlay/drawOverlay.ts`, `src/camera.ts`, `src/main.ts`, `tests/overlay/drawOverlay.test.ts`
- Modify: `index.html`

**Interfaces:**
- Consumes: todo lo anterior.
- Produces: `class CornerSmoother { push(c: Corners): Corners }` (suavizado exponencial α = 0.4); `drawOverlay(ctx: CanvasRenderingContext2D, h: number[], move: UciMove, o: Orientation): void` — origen en verde translúcido, destino en azul translúcido, flecha entre centros; `startCamera(video: HTMLVideoElement): Promise<void>`.

- [ ] **Step 1: Pruebas que fallan:** `CornerSmoother` converge a la entrada constante y amortigua un salto de 20 px a < 10 px en un paso; `drawOverlay` con un ctx falso dibuja 2 polígonos cuyos vértices coinciden con `project(h, …)` de las casillas correctas según la orientación.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** Implementar. `main.ts`: setup → cámara → bucle con `requestVideoFrameCallback` (reducir a 640 px) → `detectBoard` cada fotograma → si `!angleOk` mostrar la guía → `StabilityDetector` → `sampleSquares` → `GameSession.onStableGrid` → `StatusBar`/`MiniBoard`/`drawOverlay`. `needs-correction` abre `MiniBoard.pickMove`. Mientras está en `waiting-start`, las 4 esquinas detectadas se muestran como puntos arrastrables; si el usuario arrastra una, esas esquinas quedan fijadas y se usan como `prev` para el seguimiento (diseño 7.1, paso 3).
- [ ] **Step 4:** → PASS. `npm run dev -- --host` y probar en el iPhone por HTTPS local (`vite --https` con `@vitejs/plugin-basic-ssl`): se ve la cuadrícula sobre un tablero real y sobre chess.com.
- [ ] **Step 5:** Commit `feat: superposición, cámara y bucle principal`.

---

### Task 8: Validación con grabaciones reales y ajuste **[Claude, con vídeos del usuario]**

**Files:**
- Create: `tools/replay.ts`, `testdata/partida.pgn`, `testdata/*.mp4`, `tests/replay.test.ts`

- [ ] **Step 1:** Claude entrega `testdata/partida.pgn` (partida corta conocida, ~30 jugadas, con un enroque y una captura) y las instrucciones; el usuario graba con el iPhone en la mano: (a) tablero físico con luz de día, (b) con luz artificial, (c) la misma partida en chess.com contra un bot o en el tablero de análisis.
- [ ] **Step 2:** `tools/replay.ts <video> <pgn>`: extrae fotogramas (ffmpeg), pasa la tubería completa con un `FakeEngine` y reporta jugadas correctas / pedidas para corregir / **aceptadas erróneas**.
- [ ] **Step 3:** Ajustar umbrales de `sampleSquares` y `detectBoard` hasta: ≥ 98 % de jugadas correctas sin intervención en cada vídeo y **0 aceptadas erróneas**.
- [ ] **Step 4:** `tests/replay.test.ts` fija esos resultados como prueba de regresión (salta si no hay vídeos).
- [ ] **Step 5:** Commit `test: validación con grabaciones reales y umbrales ajustados`.

---

### Task 9: PWA y publicación **[Codex el PWA, Claude la publicación]**

**Files:**
- Modify: `vite.config.ts`; Create: `public/icons/*`, `public/manifest` vía plugin

- [ ] **Step 1 [Codex]:** `vite-plugin-pwa` con `registerType: 'autoUpdate'`, precaché de la app, OpenCV.js y todo `public/engine/` (incluida la red NNUE; subir `maximumFileSizeToCacheInBytes` a 120 MB). Manifest: nombre "Asistente de Ajedrez", `display: standalone`, iconos 192/512 y `apple-touch-icon`.
- [ ] **Step 2:** `npm run build && npx vite preview`; comprobar en el iPhone: instalar en pantalla de inicio, poner modo avión y la app abre, ve la cámara y el motor responde.
- [ ] **Step 3:** Commit `feat: PWA instalable y uso sin conexión`.
- [ ] **Step 4 [Claude]:** **Pedir confirmación al usuario** antes de publicar. Con su sí: repositorio público en GitHub (GPL) y despliegue en Vercel con `vercel.json` (COOP/COEP). Verificar en el iPhone que `crossOriginIsolated === true` en producción.
