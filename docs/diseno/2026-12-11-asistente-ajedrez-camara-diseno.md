# Asistente de ajedrez por cámara — Diseño

Fecha: 2026-12-11 · Estado: borrador para aprobación

## 1. Intención y porqué

Una página web que se usa desde el celular: apuntas la cámara a un tablero de ajedrez
(físico o en una pantalla), la app detecta el tablero sola, sigue la partida y, cuando es
tu turno, ilumina sobre la imagen de la cámara la pieza que debes mover y la casilla de
destino, con la jugada más fuerte que encuentra el motor.

El usuario la quiere para **jugar contra bots** (los bots de chess.com en pantalla, partidas
de ~10 min, y práctica en tablero físico), con precisión como prioridad número uno.
No es para partidas contra personas; no se añaden funciones para ocultar su uso.

**Contexto de uso confirmado:**
- Celular: iPhone 15 Pro (Safari / app instalada desde Safari).
- Celular **en la mano**, no en soporte, tanto en físico como frente a la pantalla.
- Pantalla: chess.com, partidas contra bots de ~10 minutos.

## 2. Objetivos

- Funciona en el navegador del celular (Android Chrome y iOS Safari), instalable como app (PWA).
- Detección automática del tablero, tanto físico como en pantalla.
- Eliges blancas o negras; la partida arranca sola al detectar la posición inicial.
- Sigue cada jugada (tuya y del rival) detectando qué casillas cambiaron.
- Cuando es tu turno: casilla de origen y de destino iluminadas sobre la cámara + flecha,
  más un mini-tablero 2D con la misma jugada.
- Motor: Stockfish **sin límite de nivel**.
- Funciona sin conexión después de la primera carga (no hay servidor; todo corre en el celular).

## 3. No-objetivos (por ahora)

- Empezar a mitad de partida / reconocer piezas una por una (eso es la "opción C", fase 2).
- Cuentas de usuario, historial en la nube, multijugador.
- Funciones de ocultamiento (modo discreto, pantalla negra, etc.).

## 4. Anti-objetivos (fallaría aunque "funcione")

- Recomendar una jugada sobre una posición equivocada **sin avisar**. Si la app no está
  segura de qué jugada se hizo, debe preguntar, nunca adivinar en silencio.
- Que tarde más de ~3 s desde que la jugada del rival termina hasta mostrar la recomendación.
- Que la puesta en marcha requiera calibraciones complicadas.

## 5. Restricciones

- Celular: CPU limitada, la cámara del navegador exige HTTPS (o localhost).
- Sin servidor: visión, reglas y motor corren en el navegador.
- Debe tolerar: manos tapando el tablero, cambios de luz, el celular moviéndose un poco,
  reflejos y efecto moiré al filmar pantallas.

## 6. Enfoques considerados

| Enfoque | Qué es | A favor | En contra |
|---|---|---|---|
| **A. Seguir cambios desde la posición inicial** *(elegido)* | Se parte de la posición inicial; en cada jugada se ve qué casillas cambiaron y se deduce el movimiento legal que lo explica | Muy preciso en físico y pantalla, sin entrenar modelos, ligero | Debe ver la partida desde el inicio; si pierde una jugada, pide corrección |
| B. Reconocer cada pieza | Un modelo clasifica las 64 casillas en cada foto | Puede empezar a mitad de partida | Poco fiable en tableros físicos, pesado, un error = jugada equivocada |
| C. Mezcla | A + reconocimiento solo para pantallas | Lo mejor de ambos | Bastante más trabajo |

El usuario eligió **A** porque prioriza la precisión. C queda como fase 2 posible, sin
rehacer nada (el reconocimiento solo sustituiría el "estado inicial").

## 7. Cómo funciona (decidido)

### 7.1 Flujo de la app
1. Abrir → pedir permiso de cámara (cámara trasera).
2. Elegir **blancas** o **negras** (y modo: *físico* / *pantalla*, que solo ajusta umbrales).
3. Apuntar al tablero → la app detecta las 4 esquinas y dibuja la cuadrícula encima.
   Si las esquinas están mal, el usuario puede arrastrarlas (corrección manual opcional).
4. Cuando se ve la posición inicial (filas 1, 2, 7 y 8 ocupadas, 3–6 vacías) → la partida
   empieza sola. La orientación (de qué lado están las blancas) se deduce del brillo
   promedio de las piezas de cada lado.
5. Bucle: esperar imagen estable → detectar cambio → deducir jugada → si es tu turno,
   pedir jugada al motor y mostrarla.

### 7.2 Visión (OpenCV.js)
- **Detección del tablero:** escala de grises → desenfoque → bordes/umbral adaptativo →
  contorno cuadrilátero más grande + refinamiento con la rejilla de 7×7 esquinas internas
  cuando sea posible. Resultado: una homografía imagen ↔ tablero.
- **Seguimiento:** recalcular la homografía cada pocos fotogramas; si el celular se mueve,
  la cuadrícula lo sigue. Si se pierde el tablero, se pausa y se avisa.
- **Estabilidad:** solo se analizan fotogramas "quietos" (diferencia entre fotogramas bajo
  un umbral durante ~0.5 s), así se ignoran las manos y el movimiento de piezas.
- **Estado por casilla:** para cada casilla rectificada se calcula una firma (ocupada/vacía
  por varianza/bordes + tono medio para distinguir pieza clara/oscura). No hace falta saber
  *qué* pieza es.
- **Modo pantalla:** desenfoque extra contra moiré y umbrales distintos.
- **Celular en la mano:** guía en pantalla que pide un ángulo alto (casi desde arriba) y
  avisa si el ángulo es demasiado bajo. Cada casilla se muestrea en su zona de la base
  (donde se apoya la pieza), no en el centro, para que las piezas altas que "invaden" la
  casilla de atrás no confundan. Seguimiento del tablero en cada fotograma (no cada pocos)
  y un poco de suavizado para que la superposición no tiemble.
- **chess.com:** el sitio colorea las casillas de la última jugada y anima las piezas.
  La firma de ocupación se basa en bordes/textura, no en el color medio, para que el
  resaltado amarillo no cuente como "cambio". La ventana de estabilidad deja terminar
  la animación.

### 7.3 Deducción de la jugada (chess.js)
- Se comparan las firmas de la imagen estable nueva con la anterior → conjunto de
  casillas que cambiaron.
- Para cada jugada legal (chess.js) se calcula qué casillas *deberían* cambiar
  (2 normal, 3 al paso, 4 enroque) y se puntúa la coincidencia, incluyendo el color de la
  pieza que llega.
- Si hay un candidato claramente mejor → se acepta. Si hay empate o baja confianza →
  se pide al usuario que toque la jugada en el mini-tablero. **Nunca se adivina en silencio.**
- **Dos jugadas seguidas:** el bot de chess.com puede responder casi al instante, así que
  tu jugada y la suya pueden caer en la misma ventana. Si ninguna jugada única explica los
  cambios, se prueban secuencias de dos jugadas (tuya + respuesta del bot).
- Promoción: se asume dama, con opción de cambiarla en el mini-tablero.
- Si el rival hace una jugada ilegal o se desacomoda el tablero → aviso y corrección manual.

### 7.4 Motor (Stockfish WASM)
- Stockfish en un Web Worker, protocolo UCI, **sin límite de fuerza**.
- Versión multihilo en el iPhone 15 Pro (Safari la soporta si el hosting envía las
  cabeceras COOP/COEP, por eso se publica en un hosting que permita configurarlas, p. ej.
  Vercel). Si `crossOriginIsolated` no está disponible, cae a la versión de un solo hilo.
- Tiempo por jugada configurable (por defecto ~1.5 s) para cumplir el límite de 3 s.

### 7.5 Interfaz
- Vista de cámara a pantalla completa con superposición (canvas): casilla de origen en un
  color, destino en otro, flecha entre ambas, proyectadas con la homografía.
- Mini-tablero 2D abajo con la posición actual y la jugada; sirve también para corregir.
- Indicador de estado: "buscando tablero", "esperando jugada del rival", "pensando", "tu turno".
- Botones: deshacer última jugada, reiniciar partida, cambiar color.

### 7.6 Tecnología
Vite + TypeScript sin framework pesado, OpenCV.js, chess.js, Stockfish WASM, PWA
(manifest + service worker para uso sin conexión). Pruebas con Vitest.
*Decisión de Claude, el usuario no opinó sobre el cómo.*

## 8. Reparto de trabajo: Claude y Codex

Trabajan en archivos separados para no pisarse.

**Claude**
- Arquitectura, estructura del proyecto y contratos entre módulos.
- Visión: detección del tablero, homografía, estabilidad, firmas por casilla.
- Deducción de jugadas y su suite de pruebas.
- Superposición sobre la cámara, integración final y pruebas en el celular.

**Codex (ChatGPT Plus)**
- Módulo del motor: worker de Stockfish, UCI, selección de versión 1 hilo / multihilo.
- Pantallas de la interfaz: elegir color/modo, mini-tablero con corrección táctil, estados.
- Configuración PWA (manifest, service worker, iconos).
- Revisión de código del módulo de visión de Claude como segunda opinión.

### 8.1 Cómo se coordina (decisión de Claude)
- Claude lanza a Codex desde la terminal (`codex exec`, con permiso de escritura solo en su
  carpeta) y revisa lo que entrega; el usuario no tiene que pasar mensajes de uno a otro.
- Antes de trabajar en paralelo, Claude fija las interfaces entre módulos (tipos de
  TypeScript para `Engine`, `BoardState`, `MoveCandidate`, eventos de la UI). Codex solo
  programa contra esas interfaces.

### 8.2 Datos de prueba (decisión de Claude)
- Paso temprano del plan: el usuario graba vídeos cortos con su celular (tablero físico con
  dos luces distintas + una pantalla) reproduciendo una partida conocida cuyo PGN le damos
  nosotros. Así la lista correcta de jugadas ya existe y nadie tiene que etiquetarlas a mano.
- Mientras tanto, la deducción de jugadas se desarrolla y prueba con datos sintéticos.

### 8.3 Motor y descarga (decisión de Claude)
- Se usa la red neuronal completa de Stockfish (fuerza máxima), guardada en caché por la PWA
  para uso sin conexión. Primera carga: ~70–90 MB en total; después, nada.
- Stockfish es GPL: si la app se publica, su código fuente debe estar disponible
  (repositorio público).

## 9. Cómo sabremos que funciona

- Pruebas unitarias de la deducción con cambios sintéticos (normales, capturas, enroques,
  al paso, promoción, casos ambiguos que deben pedir corrección).
- Pruebas de visión con fotos/videos reales grabados por el usuario: tablero físico con
  dos luces distintas y una pantalla.
- Meta: ≥ 98 % de jugadas deducidas correctamente sin intervención en una partida completa
  grabada; 0 jugadas equivocadas aceptadas en silencio.
- Recomendación visible en ≤ 3 s en el celular del usuario.

## 10. Queda a criterio del constructor

- Algoritmo exacto de detección de esquinas y umbrales concretos (se ajustan con datos reales).
- Colores y estilo visual de la superposición.
- Dónde publicarlo con HTTPS (Vercel, GitHub Pages u otro) — publicar se confirma con el usuario antes.
