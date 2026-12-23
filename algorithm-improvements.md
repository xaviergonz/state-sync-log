# Mejoras importantes al algoritmo: propuestas del comité

Nota de trabajo. Recoge solo lo que queda por hacer y, al final, lo descartado. Las mejoras ya
implementadas (1, ediciones de texto dentro de una cadena; 2, encarnación por documento; 6,
ventana sin límite; 8, hashing Merkle incremental) se han quitado: están en
[algorithm.md](algorithm.md) y en la documentación.
La mejora 7 (undo/redo) está hecha, en [docs/12-undo.md](docs/12-undo.md), y la 5 (mensajes
efímeros) también, en [docs/13-ephemeral-state.md](docs/13-ephemeral-state.md).
Las demás conservan su número. Viene de una consulta a tres asesores (codex, agy y un subagente
Claude independiente) del 9 de diciembre de 2026: cada uno propuso mejoras grandes al algoritmo
de [algorithm.md](algorithm.md) por separado, y luego las discutieron entre ellos durante tres
rondas más hasta firmar los tres una posición en cada tema.

Cada sección se puede leer sola: el problema de hoy con un ejemplo, la propuesta, sus pros y sus
contras con ejemplos, y lo que se descartó por el camino.

Dos avisos para todo el documento:

- Las cifras son de los asesores, medidas en copias temporales del repo. No están reproducidas
  aparte salvo donde se dice.
- Los nombres de API de los ejemplos son esbozos para poder juzgar la propuesta, no un diseño
  cerrado.

## Resumen

| Mejora | Qué quita o añade | Estado |
| --- | --- | --- |
| [4. Carga en frío en una llamada](#4-carga-en-frío-en-una-llamada) | Decenas de viajes de ida y vuelta al abrir sin copia local | Acordado |
| [3. Resultado de un tx tras el bootstrap](#3-resultado-de-un-tx-tras-el-bootstrap) | El resultado `unknown` de un tx propio | **Descartada** |

Queda por construir la 4. La 3 se descartó el 10 de diciembre; está
[al final](#3-resultado-de-un-tx-tras-el-bootstrap).

El comité propuso además, y en primer lugar, unos upgrades de una sola pasada. Se descartó
después: está [al final](#descartada-upgrades-de-una-sola-pasada), con el motivo.

---

## Pros y contras de un vistazo

| Mejora | Pros | Contras |
| --- | --- | --- |
| **4. Carga en frío en una llamada** | 52 llamadas pasan a una. | Respuesta en streaming en el canal. Gana viajes, no bytes. |
| **3. Rechazos en la fila del escritor** (descartada) | Resultado exacto tras el bootstrap. Casi nunca añade bytes. | Nada depende de ello. Un commit con la lista incompleta daría un "aceptado" falso. |

---

## 4. Carga en frío en una llamada

**El problema hoy**

Un cliente sin copia local recibe el head y pide el estado por niveles del árbol de chunks: la
raíz dice qué hijos hay, los hijos qué nietos. Cada `getBlobs` trae hasta 256 blobs y van dos
llamadas a la vez. Medido por el tercer asesor con un store en el mismo proceso, cuando eran 64
por llamada y los chunks, más grandes (`json-murmur128-4`):

| Documento | Llamadas `getBlobs` | Esperas de ida y vuelta (de dos en dos) |
| --- | --- | --- |
| 1,4 MB, 20.000 elementos pequeños, 3.116 chunks | 52 | ~26 |
| 10 MB | 39 | ~20 |
| 3,8 MB | 17 | ~9 |

Con 150 ms de ida y vuelta, el primer documento tarda unos 4 segundos solo en latencia.

**La propuesta**

Una llamada que envía **en streaming todos los blobs permanentes del documento**. El store
conoce ese conjunto sin leer nada: es lo que los commits conservaron.

```txt
hoy:        sync -> head -> getBlobs(raíz) -> getBlobs(hijos) -> ... 52 llamadas
propuesta:  sync -> head -> streamBlobs(doc) -> una respuesta larga, con contrapresión
```

El cliente monta el estado, comprueba la raíz Merkle como hoy y pide por clave lo que falte si
un commit se cruza con el envío. Solo se usa cuando el cliente no tiene ningún chunk.

**Pros**

- **De ~26 esperas a 1** en el primer documento de la tabla: unos 4 segundos menos a 150 ms.
- **El store sigue ciego.** No necesita saber qué alcanza un head, solo qué blobs son
  permanentes.
- **Deja ver fugas.** Si una lista `drop` equivocada dejó blobs permanentes que ningún head
  alcanza, el cliente los recibe y no los usa: ahora se pueden contar.
- **Nada más cambia.** El camino por clave sigue ahí como respaldo.

**Contras**

- **Hace falta una respuesta en streaming en el canal**, con contrapresión. Con almacenamiento
  de objetos, un listado por prefijo.
- **Gana viajes, no bytes.** Los mismos megas siguen bajando.
- **Poco útil si casi siempre hay copia local.** Un cliente que ya tiene chunks sigue pidiendo
  solo los que le faltan.
- **Si hay fugas, se descargan.** Los blobs huérfanos viajan en cada carga en frío hasta que
  alguien los limpie.

### Historial de heads: después, y solo si se quiere

Conservar los últimos K heads daría versiones con nombre y un punto al que volver cuando un
head resulta divergente. La forma acordada, si llega a hacerse, es por **drops diferidos**:

```txt
Cada blob lleva un entero keptAt: la versión del head que lo conservó por última vez.
La lista de drops del head n no se aplica al momento: se aplica cuando n sale de la
ventana de K, y solo a los blobs con keptAt <= n.

Un blob soltado en el head 8 y vuelto a conservar en el 10 tiene keptAt = 10: sobrevive.
```

- **Pro:** cuesta lo que se borra, no lo almacenado. Con K = 0 (por defecto) es lo de hoy.
- **Pro:** agy midió que conservar 10 heads tras 10 ediciones en un documento de 6,77 MB añade
  417 KB, un 6,2 %.
- **Contra:** un head antiguo da una instantánea, no el historial: las entradas del log
  cubiertas siguen borrándose. "Recuperar" significa perder lo posterior.
- **Contra:** `drop[]` sigue siendo de confianza.

**Descartado en el debate**

**Que `putBlobs` lleve las claves hijas de cada blob y el store recoja por mark-and-sweep**
(agy), eliminando `drop[]`. Un barrido cuesta lo almacenado y no lo que caduca, contra la regla
de la sección 1. Una referencia omitida borra un chunk vivo, así que la confianza se mueve en
lugar de desaparecer, y como `putBlobs` escribe una sola vez, unas referencias equivocadas no
se pueden corregir. Y un marcado que se cruza con un commit necesita una época.

---

## Límite conocido del hashing Merkle incremental

Un array u objeto muy grande montado con chunks locales y descargados (`assembleFrom`, en
`src/encoding/chunkAssembly.ts`) no recuerda de qué valor viene, así que la comprobación de su
raíz lo hashea entero en vez de reaprovechar los grupos que no han cambiado.

```txt
Luis reabre un documento de 100.000 tarjetas con copia local; mientras, Ana cambió una.
Descarga 4 chunks y monta la lista: unos 15 ms de CPU, de los que 9 son ese hash.
Con el origen anotado, el hash bajaría a unos 0,5 ms.
```

- **Cuándo pasa**: al reabrir o reconectar por detrás de un commit. Una vez cada vez, no en cada
  edición; los commits siguientes ya son incrementales.
- **No afecta a la corrección**: el resultado es el mismo, solo tarda más.
- **Arreglarlo**: llevar el origen a través del montaje y anotarlo con `noteCopy`, entre 15 y 30
  líneas más sus pruebas. Reaprovechar los grupos no debilita la comprobación de la raíz.
- **Por qué se dejó**: el camino es poco frecuente y va junto a una descarga, que tarda más.

Las cifras son de un asesor, con arrays; con objetos no se midió.

---

## Qué falta por comprobar

- Las cifras de bytes, llamadas y tiempos de este documento: son de los asesores.

---

## 3. Resultado de un tx tras el bootstrap

> **Descartada** el 10 de diciembre de 2026, tras una segunda consulta al comité en la que los
> tres asesores recomendaron no hacerla. El motivo está en
> [Por qué se descartó](#por-qué-se-descartó), al final de esta sección. Lo que sigue es la
> propuesta tal como se acordó en la primera consulta.

**El problema hoy**

Un head dice qué estado resulta, pero no qué transacciones de las que cubre fueron rechazadas.
Las entradas del log que lo decían se borran con el commit. Es el límite "Outcomes after bootstrap" de la sección 11.

```txt
Ana edita sin conexión: tx 5 ("marcar tarea 7 como hecha").
Reconecta un instante: el tx 5 llega al store, pero la conexión se corta
antes de que Ana lea su entrada.
Mientras está fuera, otro cliente hace commit y el log se poda.
Ana vuelve y hace bootstrap desde el head nuevo, que ya cubre su tx 5.

await tx.whenDecided()   // { kind: "unknown" }
```

Ana sabe que su tx llegó (el recibo del store lo dice), pero no si se aplicó o se rechazó: la
única pista es mirar el estado.

**La propuesta**

El commit lleva una lista más, `rejected`: los `(client, seq, razón)` de los tx que quedan
cubiertos por ese commit y que el cliente que lo hace decidió como rechazados. El store la
guarda en la **fila del escritor**, que ya mantiene para los recibos, en el mismo paso atómico
que publica el head. `sync` la devuelve junto al recibo.

```txt
commit { through: 128, ..., rejected: [ ["ana-s3", 5, validation] ] }

Ana vuelve: sync -> recibo { seq: 5, index: 97 } + rechazados [5]
await tx.whenDecided()   // { kind: "rejected", ... }

Y si el 5 no está en la lista y el recibo lo cubre:
await tx.whenDecided()   // { kind: "accepted" }
```

Dos piezas para que nunca mienta:

- **Tope por fila** (por ejemplo, 64 rechazos) con un límite inferior `outcomesFrom`: el `seq`
  más bajo cuyo resultado la fila conserva exacto. Por debajo, `unknown`.
- **Sin fila no hay recibo, y sin recibo un tx nunca se da por aplicado.** Es el camino que ya
  existe en `hasLanded` y `setNoReceipt` de `src/doc/outbox.ts`.

**Pros**

- **Quita el `unknown`** para toda sesión que el store aún recuerde. En el ejemplo, Ana sabe
  que su edición se rechazó y puede avisar o reintentarla.
- **Casi nunca añade bytes.** Los rechazos son raros: 1.000 ediciones sin conexión que se
  aplican todas no escriben nada.
- **No añade memoria que crezca.** Los rechazos viven en una fila que ya existe y se borran con
  ella al pasar la ventana `W`.
- **Resiste las carreras.** Dos commits de stride que compiten calculan la misma lista y el
  store acepta uno. Y quien hace un commit siempre ha repetido lo que ese commit cubre de
  nuevo, porque el intercambio del head es un compare-and-swap sobre el head en que se basa.

**Contras**

- **Un campo más en el que el store confía.** Un cliente con un fallo puede registrar una lista
  equivocada, igual que hoy puede registrar un head equivocado.
- **Exacto solo mientras el store recuerde la sesión.** Pasada `W`, o por encima del tope,
  vuelve a ser `unknown`:

  ```txt
  Ana tiene 70 tx rechazados seguidos y el tope es 64.
  outcomesFrom sube: los 6 más antiguos quedan "unknown".
  ```

- **El store escribe una fila por tx rechazado en el commit**, con un tope que limita el caso
  peor.

**Descartado en el debate**

**Veredictos por tx con opt-in y acuse** (codex): `emit(ops, { trackOutcome: true })`, un byte
de veredicto guardado por id de tx hasta que el autor lo lee y lo confirma. Dura más que `W`,
pero escribe una fila y un acuse por cada edición seguida (1.000 ediciones, 1.000 filas y 1.000
acuses), necesita una marca por entrada que el store entienda, y los autores que no vuelven
dejan filas para siempre, lo que rompe "la memoria del store no crece con las sesiones pasadas".

### Por qué se descartó

**Aporta poco.** El caso exige tres cosas a la vez: que el tx llegara al store, que la conexión
se cortara antes de que el autor leyera su propia entrada, y que un commit podara el log antes
de que volviera. Los tx que seguían sin enviar no entran: se envían al reconectar y se deciden
con normalidad. Y lo que se gana es solo poder avisar de un rechazo:

- Saber "aceptado" en lugar de `unknown` no cambia nada para la aplicación.
- Una pestaña recargada no tiene a quién avisar: los manejadores de tx viven en memoria.
- Nada depende de ello: ni los bindings, ni el hook de descarte, ni el undo.
- La aplicación casi siempre puede mirar el estado (¿la tarea 7 está hecha?).

algorithm.md ya lo decía al explicar por qué el log no tiene periodo de gracia: tras un rato
sin conexión, la aplicación muestra el estado actual, no un informe por edición.

**Añade un fallo que hoy no existe.** Si un commit lleva la lista de rechazos incompleta, el
autor lee "no está en la lista" como aceptado, y es falso. Eso es peor que `unknown`.

**Variantes que se miraron antes de descartarla**

- **Rangos en vez de rechazos sueltos** (`[[5, 10004]]`). Una racha de rechazos ocupa dos
  números, así que el tope casi nunca se alcanza. Pero rechazos alternos dan un rango por
  rechazo, y el tope y `outcomesFrom` siguen haciendo falta. Si algún día se hace, sería así y
  sin acuse.
- **Acuse del cliente, sin tope.** El cliente dice en cada llamada hasta qué `seq` conoce el
  resultado y el store borra lo anterior. No quita el tope:

  ```txt
  Ana envía 2.000 tx, uno de cada dos rechazado, y cierra la pestaña.
  Su último acuse decía 1.200.
  Otro cliente hace commit: 400 rangos sueltos a la fila de Ana, hasta 90 días.
  ```

  Además sigue necesitando `outcomesFrom` (una segunda pestaña con el mismo tx heredado leería
  "aceptado" tras el borrado), y un acuse en `sync` convierte en escritura una lectura que
  SQLite hoy hace sin escribir.

Sin acordar, porque dejó de importar: si guardar el motivo del rechazo, y si empezar por la
lista o por los rangos.

---

## Descartada: upgrades de una sola pasada

El comité la puso primera. El dueño del proyecto la descartó después: complica el algoritmo
para un caso raro cuya consecuencia ya está aceptada. Queda aquí el razonamiento para no
volver a proponerla sin un argumento nuevo.

**El problema**

Cada documento tiene una versión: el validador, la forma del estado y la semántica de las ops.
Un cliente lleva todas las migraciones, pero solo las reglas de su versión. Cuando un cliente
con código nuevo que puede escribir abre un documento, el store sube la versión requerida y
sella el log, los clientes antiguos se paran y ese cliente *actualiza* el documento: vuelve a
decidir, con las reglas nuevas, todo lo que hay en el log sin commit, y hace commit.

Eso tiene dos consecuencias.

Una edición ya decidida puede cambiar de resultado, una vez. Es la única excepción a "una
decisión es final" (sección 9 de algorithm.md):

```txt
Versión 1: el validador acepta etiquetas vacías.
Versión 2: el validador las rechaza.

índice 41   Ana (v1) añade la etiqueta "" a la tarea 7
            -> todos los clientes v1 la deciden ACEPTADA; Ana ve "aceptada"
            (todavía no hay commit que cubra el 41)
            Luis abre con v2: el store sella el log y Luis actualiza
            -> Luis vuelve a decidir el 41 con el validador v2: RECHAZADA
commit      el head de la versión 2 no tiene la etiqueta
```

Y cuando hay migración, se ejecuta una vez por entrada del sufijo. Es el límite aceptado "coste
de un sufijo en forma antigua" (sección 11). Agy midió 829 ms para un sufijo de 500 entradas
sobre 2.000 tarjetas con una migración que toca cada tarjeta, frente a 4,6 ms si se migrase
una sola vez. La migración no es lenta: son unos 1,7 ms por entrada, repetidos 500 veces. Por
cada tx de la forma antigua, `runOlder` (`src/doc/rules.ts`) hace tres pasadas sobre el estado
entero:

1. aplica el tx sobre el estado en la forma antigua;
2. migra ese estado entero a la forma nueva, y una migración que toca cada tarjeta crea 2.000
   objetos nuevos;
3. compara el estado canónico con el migrado para sacar las ops que los separan
   (`computeReconcileOps`), y como la migración recreó todas las tarjetas no hay identidad que
   permita saltarse ninguna; después valida esas ops.

Con una migración que solo toca un campo de primer nivel, la diferencia medida fue de 3,5
veces, no de 180.

**Por qué no merece la pena**

- **El caso es raro.** Solo hay sufijo sin commit si alguien editó en los últimos 2 minutos
  (el commit por inactividad), si el último se fue antes de ese commit o si hay gente editando
  en ese momento. Para que un resultado
  cambie hace falta además que en ese sufijo haya un tx que el validador antiguo acepta y el
  nuevo rechaza.
- **La consecuencia ya está aceptada y documentada**: una edición reciente cambia de resultado
  una vez.
- **El coste de la migración se paga una vez** por documento y por upgrade, y está acotado por
  la política de commits (como mucho unas 500 entradas).

**Las tres formas que se miraron, y lo que cuesta cada una**

- **Llevar las reglas antiguas en el código nuevo** (la que firmó el comité). El cliente que
  actualiza decide el sufijo con las reglas de la versión del head, migra una vez, valida una
  vez y hace commit. Deshace una regla simple que hoy se cumple ("un cliente, una versión de
  reglas"): para cubrir todos los casos el código necesita el validador de cada versión en la
  que pueda quedar un documento con sufijo. Y sigue sin cubrir un cambio en la semántica de
  las propias ops de la librería.
- **Que un cliente antiguo haga un último commit** que cubra el log sellado, y el nuevo migre
  un head sin sufijo. No necesita validadores antiguos, pero el store tendría que aceptar ese
  commit y dejar leer hasta la punta a una versión que hoy rechaza, y solo funciona si hay un
  cliente antiguo conectado en ese momento. Si el último se cortó antes de su commit, nadie
  puede hacerlo.
- **Guardar en el log si cada entrada se aceptó.** Una entrada se añade antes de que nadie la
  decida, así que alguien tendría que escribir el veredicto después: o un cliente antiguo al
  sellarse el log (el mismo problema de arriba), o cada cliente en su siguiente append ("de lo
  que leí, rechacé estos"), que nunca cubre la última entrada ni las que entraron a la vez. Y
  con `applyTx` el veredicto no basta: la regla antigua también decide cómo cambia el estado.

También se descartaron en el debate un lease con expiración en el store (el sellado ya existe)
y una tabla de versiones con el código nuevo funcionando en la versión antigua (el código
escrito para la forma 2 no puede emitir ops de la forma 1).
