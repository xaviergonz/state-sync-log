# Menos estados en el algoritmo: propuestas del comité

Nota de trabajo. Recoge lo acordado para reducir el número de estados del cliente, del servidor
de protocolo y del cliente de protocolo, de modo que el algoritmo sea más fácil de probar y sea
menos probable que tenga bugs. Cada mejora dice en su **Estado** qué está implementado.

Viene de una consulta a tres asesores (codex, agy y un subagente Claude independiente) del 21 de
diciembre de 2026, hilo `reduce-state-count`: cada uno hizo por separado un inventario de los
estados contado desde el código y propuso reducciones, y luego las discutieron durante cinco
rondas más hasta firmar los tres una posición en cada punto. El último, los recibos del head,
se cerró en una sexta ronda.

"Estado" es aquí todo lo que hace que un cliente se comporte distinto ante el siguiente evento:
fases, banderas, campos opcionales, marcas, tipos de respuesta y cómo se trata cada una cuando
llega tarde. El objetivo es que haya menos combinaciones alcanzables y menos casos especiales,
no menos líneas.

Tres avisos para todo el documento:

- Las cifras y las ejecuciones son de los asesores, hechas en copias temporales del repo. No
  están reproducidas aparte. Donde pone "ejecutado" es que al menos un asesor aplicó el cambio
  en su copia y pasó la suite; donde pone "sin ejecutar", nadie lo ha probado.
- Los números de línea son los del código del 21 de diciembre de 2026.
- Las rutas son relativas a `packages/state-sync-log/`. `D` es
  `src/doc/StateSyncLogDoc.ts`.

## Resumen

En el orden en que el comité los aplicaría: primero lo que ya se ejecutó en verde, luego lo que
cambia el protocolo o el contrato de la conexión.

| # | Mejora | Qué quita | Evidencia |
| --- | --- | --- | --- |
| [1](#1-fallo-tardío-de-un-append-de-una-conexión-perdida-bug) | Fallo tardío de un append de una conexión perdida (**bug**) | Un bug; `stale` pasa a tener un solo escritor | Ejecutado por los tres |
| [2](#2-una-sola-forma-para-la-respuesta-de-un-append) | Una sola forma para la respuesta de un append | 3 tipos de respuesta pasan a 1 | Ejecutado |
| [3](#3-código-muerto-y-estado-derivable) | Código muerto y estado derivable | 1 campo, 4 comprobaciones, 1 campo del store en memoria | Ejecutado en parte |
| [4](#4-anular-una-lectura-es-empezar-otra) | Anular una lectura es empezar otra | `Reading.next`: 3 valores pasan a 2 | Ejecutado |
| [5](#5-banderas-que-se-derivan-de-otro-estado) | Banderas que se derivan de otro estado | 5 campos del cliente | Ejecutado en parte |
| [6](#6-rechazos-que-traen-el-dato-que-falta) | Rechazos que traen el dato que falta | 3 campos, y `permission` pasa de 3 valores a 2 | Sin ejecutar |
| [7](#7-el-head-sin-claves) | El head sin claves | 1 de los 3 estados de los chunks del head, `missedOf`, `loadHeadKeys` | Sin ejecutar |
| [8](#8-combinaciones-que-los-tipos-no-deberían-permitir) | Combinaciones que los tipos no deberían permitir | Combinaciones inalcanzables que hoy solo excluye el código | Sin ejecutar |
| [9](#9-protocolo-latidos-cierre-y-bindings-ociosos) | Protocolo: latidos, cierre y bindings ociosos | 2 pares de latido, 1 campo, la caché de bindings | Ejecutado en parte |
| [10](#10-los-recibos-del-head) | Los recibos del head | 2 campos, ~15 ramas; los casos de carga de una fila por detrás del head pasan de 9 a 2 | Ejecutado |

Al final está [lo que se descartó](#descartado), con el motivo, para no volver a proponerlo.

---

## 1. Fallo tardío de un append de una conexión perdida (bug)

**Estado:** hecho

**El problema hoy**

Un append en vuelo lleva una marca `stale` (`D:125`) que dice "su respuesta ya no es la palabra
de la conexión que hay ahora". La ponen dos cosas distintas: el push `disconnected` y
`voidAnswers` (un `behind`, un `resync()`). La guarda que la lee (`D:1868`) no puede
distinguirlas, y falla en este caso:

```txt
1. append en vuelo por la conexión 1
2. la conexión 1 se pierde         -> disconnected, stale = true, el cliente pasa a offline
3. la conexión 2 abre              -> behind, empieza una lectura (catchingUp)
4. el append de la conexión 1 falla con "unavailable"
   -> la guarda es falsa (la lectura no está en "live")
   -> writeFailed -> onConnectionError -> waitToRead()
   -> la lectura sana de la conexión 2 se aborta y el cliente vuelve a offline
```

No se pierde nada: tras la espera de reintento el cliente lee y queda al día. Es un retraso y un
estado `offline` falso. Los tres lo reprodujeron con un test. Con el cliente de protocolo real
solo ocurre si el cierre y la reapertura del canal van en la misma tarea (`notifyClose()` y
`notifyOpen()` seguidos): el rechazo de las llamadas pendientes se entrega en una microtarea, y
para entonces la lectura nueva ya ha empezado.

**La propuesta**

Los mismos dos valores que hoy, con un solo escritor:

- `stale` pasa a llamarse `lost` y **solo la pone el push `disconnected`**. `voidAnswers` deja de
  marcar el append.
- Si el append estaba `lost`, su fallo no es la palabra de la conexión actual: si el cliente está
  en `live`, lee otra vez; si no, no hace nada.
- Un rechazo `versionRequired` de un append o de un commit **no detiene el documento por sí
  mismo**: se lee otra vez, como ya hace un push de versión (`D:1548-1552`), y es la respuesta
  del `sync` la que lo detiene si el requisito sigue vigente.

La segunda regla existe por una traza que encontró codex con la primera sola: el servidor sube
la versión requerida de 1 a 2 (el push se pierde), rechaza un append con `versionRequired(2)`
cuya respuesta se retrasa, baja el requisito a 1 antes de ningún commit de upgrade, el cliente
hace `resync()` y llega a `live`, y entonces llega el rechazo viejo: sin la regla, el documento
se detiene para siempre con un requisito que ya no existe.

**Qué cambia de comportamiento**

El rechazo de un append que se responde después de un `behind` o un `resync()` **por la misma
conexión** pasa a ser la palabra de ese servidor (hoy el cliente lee otra vez). Con las mejoras 6
aplicadas, cada rechazo es o bien reconciliable (`versionRequired`, `unauthorized`) o bien trae
el dato que lo hace autoritativo (`historyMismatch`, `tooLarge`). Queda una traza donde solo
cambia el motivo de parada: un `notFound` calculado antes de una restauración del store y
entregado después de su `behind`; el documento termina en los dos casos.

**Tests**

- El del bug: append en vuelo, `disconnected`, `behind`, fallo `unavailable` del append viejo; el
  estado debe seguir en `catchingUp`.
- El de la bajada de versión descrita arriba.
- `test/protocol/appendAnswer.test.ts:527` hay que adaptarlo: su título habla de una conexión
  que se perdió, pero lo modela con un `behind` sin `disconnected`. El contrato de la conexión
  dice que al parar el servidor se da un push `disconnected`, y el cliente de protocolo lo hace
  siempre (`src/protocol/client.ts:372-375`).

**Evidencia.** Ejecutado por los tres con los dos tests nuevos y el adaptado: suite completa en
verde (codex 1965 tests y el subagente 1962, con fuzz; agy 1838 sin fuzz). Una rama menos que
hoy según agy; una más que la variante sin la regla de `versionRequired`.

**Lo que se probó y no vale**

- Borrar la marca sin más (descartar la respuesta por identidad): fallan 7 tests de fuzz, porque
  un append puede tener éxito después de `disconnected` y descartar un éxito no es seguro.
- Tres valores (`current | invalidated | lost`): pasa todo sin tocar tests, pero añade un valor;
  con la regla de `versionRequired` ya no hace falta.
- Un contador de conexión con el append recordando su valor: equivale al booleano y añade un
  campo al documento.
- Cambiar solo la guarda a `sync.kind !== "offline"`: pasa el test del bug y rompe dos tests
  existentes (`reconnect.test.ts` "does not stay offline with a healthy connection" y
  `schedules.test.ts:45`), que fijan que un append que falla durante una lectura **por la misma
  conexión** sí lleva el documento a offline.

---

## 2. Una sola forma para la respuesta de un append

**Estado:** hecho

**El problema hoy**

La respuesta de un append tiene `kind`: `ok`, `outOfSequence` o `expired`
(`src/contracts/connection.ts:270-282`, `src/store/storageRules.ts:108-117`), y el cliente tiene
un camino por tipo (`D:1890-1912`). Los tres caminos acaban igual: anotar lo que el store tiene
del autor, y leer si algo del lote sigue pendiente.

**La propuesta**

Una sola forma, `{ receipt | null, sweptIndex, headVersion }`, y una sola regla en el cliente:

```txt
anotar el recibo y el sweptIndex
dar por aterrizado lo que el recibo cubre
si algún tx del lote sigue pendiente -> leer
enviar lo siguiente
```

Lo que la hace segura: un tx del lote sigue pendiente justo cuando va por delante del cursor,
está fuera de secuencia o ha expirado, y la clasificación que se hace al llegar al final del log
ya distingue esos tres casos (`src/doc/outbox.ts:707, 732`).

Hay que conservar la diferencia entre "no se preguntó por el autor" y "el store dice que no
tiene recibo" (`null`), y que `sweptIndex` solo avance.

**Qué quita.** 3 tipos de respuesta pasan a 1, un campo del protocolo, y una de las 5 ramas del
camino de éxito. Sin coste en viajes: todos los caminos que no eran `ok` ya leían.

**Evidencia.** Ejecutado por el subagente con el cliente ignorando `kind`: 1960 de 1960, con
fuzz. Conviene un test de planificación dirigido además de la suite.

---

## 3. Código muerto y estado derivable

**Estado:** hecho

Cambios sin contrapartida:

| Qué | Dónde | Por qué sobra |
| --- | --- | --- |
| `HeadRetry.failed` | `D:102, 1382-1384` | Ahorra como mucho 3 descargas de un head que sigue fallando. Ninguna prueba toma esa rama; borrarlo pasa 1960 de 1960. Se conserva `HeadRetry.fetched` |
| Comprobación de `headChunks === null` | `src/doc/commits.ts:358`, `D:997` | Con estado, `startFrom` y `adoptHead` siempre lo ponen (`src/doc/canon.ts:188, 364`) |
| `said === null` en `startFrom` | `D:1041-1042` | El sync que trajo el head siempre dejó los recibos de esa versión (`D:1172-1180`) |
| `if (reading.next !== "live")` en `readEnded` | `D:1490` | `readEnded` sin error solo se llama desde `D:1255`, cuando `next` ya es `live` |
| `lastIndex` del store en memoria | `src/store/StateSyncLogMemoryStoreStorage.ts:38-40` | Es `through + entries.length` |

Las ramas muertas salen de dos ejecuciones con cobertura (agy y el subagente): de las 698 ramas
de `StateSyncLogDoc.ts`, unas 60 no las toma ningún test.

---

## 4. Anular una lectura es empezar otra

**Estado:** hecho

**El problema hoy**

Una lectura en curso lleva `next`: `live`, `again` o `restart` (`D:113`). `restart` es una marca
que pone `voidAnswers` (`D:775-780`) para que el manejador de la respuesta la descarte cuando
llegue y pregunte otra vez. Pero el código ya tiene el mecanismo que la hace innecesaria: todo
manejador descarta una respuesta cuya `Reading` ya no es la que está en curso (`D:1465-1466`).

**La propuesta**

Anular una lectura es crear una `Reading` nueva y preguntar al momento. `next` queda en dos
valores (un booleano `again`).

```txt
hoy:      resync() -> next = "restart" -> espera la respuesta del sync 1 -> la descarta -> sync 2
después:  resync() -> Reading nueva -> sync 2 al momento; la respuesta del sync 1 se descarta
          por identidad cuando llegue
```

De paso, un `resync()` deja de esperar a un sync colgado hasta su tiempo límite.

**La condición: suscribirse cuando el disco ha respondido**

Sin esto el cambio pierde datos, y la suite no lo detecta (pasó entera sin él). La traza, que
codex y el subagente escribieron como test que falla:

```txt
1. una sesión anterior dejó en disco un edit sin enviar
2. el documento carga: se suscribe a la conexión (D:414) y pide la copia local (D:421), con la
   respuesta del disco guardada por la Reading 0
3. llega un "behind" antes de que el disco responda -> Reading 1 sustituye a la Reading 0
4. el disco responde -> se descarta por identidad -> el outbox no se hereda
5. el documento carga sin el edit
```

El arreglo acordado: **suscribirse a la conexión cuando el disco ha respondido**, no antes (sin
copia local, al momento, como hoy). No se pierde nada, porque antes de eso no hay ninguna
llamada en vuelo y a la carga del disco siempre le sigue una lectura al servidor. Un `dispose()`
durante la carga del disco se ahorra además una suscripción.

**Qué quita.** `Reading.next` de 3 valores a 2, las tres ramas que miran `restart`
(`D:1099-1102, 1117-1120, 1211`), y el caso "anulada por un push" de la tabla de respuestas
tardías de la sección 8 de [algorithm.md](algorithm.md), que pasa a ser el caso de la fila de
arriba.

**Coste.** Dos `sync` pueden solaparse en el cable, y una descarga de head en curso cuando llega
la anulación se abandona (hoy se termina y se aprovecha). Solo anulan una lectura los eventos
raros (`behind`, `resync()`, otra encarnación, un push de versión): los pushes normales siguen
poniendo `again`, así que una lectura no se queda sin avanzar por pushes continuos.

**Evidencia.** Ejecutado por el subagente con el movimiento de la suscripción y el test nuevo:
1960 de 1960. Controles: convertir `again` en anulación rompe 2 tests; no anular nunca rompe 3.

---

## 5. Banderas que se derivan de otro estado

**Estado:** hecho

| Bandera | Cómo se quita | Evidencia |
| --- | --- | --- |
| `ending` (`D:236`) | Solo difiere de `life.kind === "ended"` dentro de `end()` (`D:1993-2001`). Se asigna `life` antes de avisar al observador efímero | Ejecutado: 1960 de 1960 |
| `fenced` (`src/doc/localCopy.ts:71`) | `fence()` solo se llama después de que el documento terminó por borrado o por historia reemplazada (`D:1328-1329, 1349-1350`): se deriva del motivo de parada. Las escrituras locales pasan de 6 estados a 5 | Sin ejecutar |
| `replaying`, `revisedInReplay`, `fixWaiting` (`D:265-269`) | Una etapa en el tx revisable (`revising`, `fixing` con su `final`, `fixed`) y "hay un final sin fijar" se calcula del outbox. Hay que conservar la colocación durante el replay (`D:1723-1747`). Solo afecta a undo; prioridad baja | Sin ejecutar |

---

## 6. Rechazos que traen el dato que falta

**Estado:** hecho

**El problema hoy**

Tres banderas existen porque un rechazo no dice lo suficiente y el cliente tiene que acordarse
de que lo recibió para interpretar lo que venga después:

- `refusedForHistory` (`D:245`): un `historyMismatch` no dice cuál es la historia real.
- `refusedForSize` (`D:238`): un `tooLarge` no dice cuál es el límite; la bandera evita un bucle.
- `Commits.Host.answered` (`src/doc/commits.ts:64, 459`): acompaña a las anteriores.

Son independientes entre sí y de `permission`, así que multiplican las combinaciones.

**La propuesta**

- `historyMismatch` lleva la historia real (`generation` e `incarnation`), que `checkHistory` ya
  tiene (`src/store/storageRules.ts:47-52`). Si difiere de la del cliente, el documento termina
  por historia reemplazada al momento. Si es igual o no viene (un binding del servidor con una
  encarnación en caché, `src/protocol/server.ts:897-900`), se espera y se lee otra vez.
- `tooLarge` lleva `maxEntryBytes`. Si alguna entrada del lote rechazado lo supera, el cliente lo
  anota y lee; si no, se detiene. Rechazo por tamaño de una entrada y por tamaño del lote siguen siendo distintos
  (`src/store/storeConnection.ts:147-151`).
- `permission` pasa de `write | denied | refused` a un booleano. Regla nueva del contrato: una
  conexión que rechaza escrituras con `unauthorized` también dice `readOnly: true` en `sync`
  (el store ya lo hace, `src/store/storeConnection.ts:119`). Y una lectura más vieja que el
  rechazo no puede deshacerlo (`D:1423-1425, 1933-1935`).

**Qué quita.** 3 campos y sus ramas (6 según agy), un valor de `permission` y 2 ramas más. De
paso ahorra un viaje en una restauración no vista y con un servidor que rechaza por tamaño.

**Coste.** Dos campos opcionales en el mensaje de error. Hay que adaptar los simulacros que
rechazan `append` sin tocar `sync.readOnly` (`doc.test.ts:532`, `dx.test.ts:130`).

**Evidencia.** Sin ejecutar por nadie: confianza media. Cada parte necesita su propia ejecución.

**Alternativa descartada.** Tratar `historyMismatch` como cualquier fallo: quita solo una de las
banderas y añade una espera de 500 ms y un `offline` antes de terminar.

---

## 7. El head sin claves

**Estado:** hecho, también el paso de "Después" (quitar `Commits.own`)

**El problema hoy**

Cuando otro cliente hace un commit fuera de paso por detrás del cursor de este, el cliente adopta
ese head sin tener sus chunks: `headChunks` queda como `{ root, keys: null }`
(`src/doc/canon.ts:322-325`). Ese tercer estado obliga a una submáquina aparte:
`Commits.loadHeadKeys()` (`src/doc/commits.ts:304-341`), que descarga las claves cuando este
cliente va a hacer su propio commit, y `Commits.missedOf` (`src/doc/commits.ts:99`), por si el
head se retiró entre tanto. Además ese head no se puede guardar en la copia local.

**La propuesta**

En `takeHead`, un head fuera de paso por detrás del cursor **se descarga al recibirlo** (solo los
chunks que difieren de los que el cliente tiene) y se adopta **sin rebobinar ni el estado ni el
cursor**. Solo en la rama que hoy adopta sin claves; el rebobinado se conserva para divergencia
real y para upgrades.

**Qué quita.** Uno de los tres estados de `headChunks`, `missedOf`, `loadHeadKeys`,
`headKeysAre`, y 12 ramas según agy. El head pasa a poder guardarse siempre.

**Lo que no cambia.** La descarga verifica los bytes contra la raíz, no que la historia de este
cliente coincida con ese head. La adopción sin claves de hoy tampoco comprueba nada, así que es
exactamente tan sólido como hoy, no más.

**Coste.** Hoy paga un cliente, de forma perezosa, cuando hace su siguiente commit. Después,
todo cliente que esté por delante de un head fuera de paso hace una descarga de diferencias
durante el `sync`, aunque nunca haga commit. Esos heads salen de commits por inactividad o
forzados que compiten con una escritura.

**A fijar con un test.** Si esa descarga falla, el reintento no debe convertirse en un
rebobinado (`D:1081`).

**Después.** Con esto hecho se puede quitar `Commits.own` (`src/doc/commits.ts:35`), a cambio de
algo más de trabajo de chunks en una carrera rara. Prioridad baja.

**Evidencia.** Sin ejecutar. **Alternativa descartada:** empezar de nuevo desde ese head
(reinicia la vista y oculta los pendientes anteriores al head; rompe
`test/commit/offStrideHead.test.ts`).

---

## 8. Combinaciones que los tipos no deberían permitir

**Estado:** hecho en parte: hechos el handle de un tx, `lagging` del servidor de protocolo, `sweep` del store y la unión de colocación de un tx (con una variante `outdated` aparte; `hiddenTxs` se sigue contando a mano porque `test/doc/outboxCost.test.ts` lo exige); del ciclo de vida, solo la carga: vive en la lectura que la hace (`Reading.load`), y lo que la liquida después del fin, en `Ended.loadSettle`. No se hizo la variante `active` con `history`, `canon` y `optimistic` no nulos por tipo: desproporcionado (unos 90 sitios), y la historia se conoce antes que el estado, así que son tres combinaciones alcanzables, no dos

Cambios solo de tipos, sin cambio de comportamiento. No reducen lo alcanzable: hacen que lo
inalcanzable no se pueda escribir, y quitan comprobaciones defensivas.

**Vale la pena**

- **Ciclo de vida.** Hoy `loading`, `hasState`, `history` y `life` son campos sueltos: según agy
  los tipos permiten unas 80 combinaciones y son alcanzables unas 12 (por ejemplo, no existe
  `live` con `loading !== null`, ni estado con `history === null`; `{ settle: null }` significa
  tanto "sin empezar" como "falló"). Una unión externa:

  ```ts
  type Life =
    | { kind: "idle" }
    | { kind: "loading"; settle: ...; step: { kind: "disk" } | { kind: "server"; found: LocalData | null } }
    | { kind: "active"; session: ActiveSession } // history, canon y optimistic no nulos por tipo
    | { kind: "ended"; connection: ...; stopped: StateSyncLogStop | null; disposed: boolean }
  ```

  Según agy, 23 de las 63 ramas sin cubrir de `StateSyncLogDoc.ts` son comprobaciones defensivas
  de este tipo. Mejor después de las mejoras 4, 5 y 6, que quitan campos que entrarían en ella.

- **Colocación de un tx** (`src/doc/outbox.ts:120-139`). `unresolved`, `lastShown`, `failure` y
  los campos de colocación pueden contradecirse, y `unplaced` hace `undefined as never`
  (`:768-769`). Una unión `unplaced | hidden{lastShown?} | applied{...} | failed{...}`, y
  `hiddenTxs` deja de mantenerse a mano.

**Barato y correcto**

- El handle de un tx como `pendiente con esperas | decidido | parado` (`src/doc/outbox.ts:26-56`).
- `laggingTimer` y `laggingDocIds` del servidor de protocolo como un solo objeto opcional
  (`src/protocol/server.ts:155-157`); lo mismo con `sweepTimer` y `sweepOwed` del store
  (`src/store/StateSyncLogStore.ts:162-164`).

---

## 9. Protocolo: latidos, cierre y bindings ociosos

**Estado:** hecho

- **Latido del cliente** (`src/protocol/client.ts:405-423`). `heard` y `pinged` dan 4 pares, y
  los dos con `heard` tienen la misma transición: un solo campo `quiet | pinged | heard`, de 4 a 3.
- **Silencio en el servidor** (`src/protocol/server.ts:673-688`). `heard` más un contador 0 a 2
  son 6 combinaciones: un solo contador que un mensaje recibido pone a −1, de 6 a 4.
- **Cierre del cliente** (`src/protocol/client.ts:106-107`). `closed` y `state` dan 6
  combinaciones y 4 alcanzables: un solo `state` con `open | connecting | closed | disposed`.
- **Bindings ociosos del servidor** (`src/protocol/server.ts:293-334`). Un binding sin llamadas,
  suscripción, documento deseado ni joins se libera al momento: se borran `subscribed` y la
  expulsión de la caché de ociosos. Un documento normal se suscribe antes de su primer `sync`,
  así que su binding sigue fijado toda su vida. Coste: en un documento que solo recibe llamadas
  sin suscribirse, `access` se evalúa otra vez por llamada.

**Evidencia.** Los dos latidos ejecutados por codex (804 tests en verde junto con otro cambio).
La liberación de bindings rompe un test que mide la caché
(`test/protocol/serverLimits.test.ts:282`), con una invocación más de `access`.

---

## 10. Los recibos del head

**Estado:** hecho

**El problema hoy**

Una fila del outbox que está por detrás del head (heredada de otra sesión o de otra pestaña) se
decide al cargar offline con dos fuentes: los recibos del `sync` que trajo el head, guardados en
el registro del head (`LocalHead.receipts`) y en memoria (`D.headReceipts`, `D:208`), y la lista
`uncovered`. Son nueve casos, contados por el subagente y por agy (`D:869-878`,
`src/doc/outbox.ts:388-444`):

| Head | Autor | Evidencia | Resultado |
| --- | --- | --- | --- |
| Con recibos | Preguntado | El recibo cubre la fila y su índice está alcanzado | Se borra |
| Con recibos | Preguntado | El recibo cubre la fila y su índice va por delante | Oculta |
| Con recibos | Preguntado | La fila es posterior al recibo | Se muestra |
| Con recibos | Preguntado | Recibo nulo, base en `sweptIndex` o después | Se muestra |
| Con recibos | Preguntado | Recibo nulo, base antes de `sweptIndex` | Oculta |
| Con recibos | No preguntado | En `uncovered` | Se muestra |
| Con recibos | No preguntado | No está | Oculta |
| Sin recibos | | En `uncovered` | Se muestra |
| Sin recibos | | No está | Oculta |

Y hay dos comportamientos según cómo consiguió la sesión su último head: uno traído por un
`sync` lleva recibos; uno tomado de la respuesta de un commit propio, o cuya versión no coincide
(`D:1011`), no. Un test solo llega a uno u otro dirigiendo eso.

**La propuesta**

Borrar `D.headReceipts` y `LocalHead.receipts`. Los recibos del `sync` se pasan como argumento
por `takeHead`, `startFrom` y `hideCovered`, y al cargar queda una sola regla para todos los
heads:

```txt
la fila está en uncovered  -> se muestra
si no                      -> oculta hasta el siguiente sync
```

Dos condiciones:

- `settleLanded` corre antes de escribir el head, también en el camino de `adoptInPlace`, para
  que las filas aterrizadas que la sesión conoce se borren **en el mismo lote de disco** que el
  head.
- Ese lote sigue siendo atómico: por eso la fase `scheduled` de las escrituras locales se queda
  (está en [Descartado](#descartado)).

**Qué quita.** 2 campos (uno de memoria, uno del formato de disco), unas 15 ramas, las
comprobaciones de que la versión de los recibos coincide con la del head, y la regla que aplica
recibos guardados a las filas al cargar. Los casos de carga pasan de 9 a 2 y queda un solo
comportamiento para todos los heads.

**Qué cambia para el usuario**

Nada se pierde ni se muestra dos veces. Cambia lo que se ve al recargar **offline** con **varias
pestañas** que comparten la copia local, para una fila de otra pestaña que esta sesión nunca
tuvo. Dos trazas, las dos sin ningún fallo ni corte:

```txt
Fila aterrizada (traza de codex, ejecutada)
1. la pestaña A, offline, guarda c:1
2. la pestaña B abre offline y hereda c:1
3. A guarda c:2; B solo conoce c:1
4. A reconecta, las dos entradas aterrizan, y A se cierra
5. otro dispositivo hace commit hasta el índice 2
6. B reconecta, pregunta por c, recibe el recibo (2,2), borra c:1 y guarda el head;
   en el disco sigue c:2
7. recarga offline:  hoy pendientes/ocultos 0/0;  después 1/1 hasta el siguiente sync
```

```txt
Fila sin cubrir (traza del subagente, razonada)
1. A pregunta por el cliente de B, recibe el recibo seq 1, guarda el head T y borra la fila 1
2. B, por detrás de T, escribe la fila 2; las dos se cierran
3. recarga offline:  hoy la fila 2 se muestra;  después queda oculta hasta el siguiente sync
```

Con una sola pestaña no cambia nada. Los heads tomados de un commit propio ya se comportan así
hoy.

**Cómo se cerró.** En las rondas 2 a 5, agy y el subagente estaban a favor y codex en contra
("un usuario offline que reabre un documento compartido debe ver al momento todo lo
recuperable"). En la sexta, con el recuento de casos delante y el objetivo de esta nota, codex
cedió: los tres eligen borrar. Como alternativa aceptan dejarlo como está, y rechazan la opción
intermedia.

**Evidencia.** Ejecutado por agy y por el subagente: solo fallan los 3 tests de
`test/localPersistence/outboxBehindHead.test.ts` que prueban el campo mismo (uno escribe los
recibos en el registro a mano), que habría que reescribir o borrar.

**Lo que se probó y no vale**

- La opción intermedia (conservar el campo en disco y borrar solo el de memoria) no quita ningún
  caso, y además pierde la evidencia: `persistHead(null)` reescribe el registro entero en un
  cambio de permisos o de límites (`D:1420, 1432`), así que haría falta guardar los recibos en
  memoria (lo que se quería borrar) o leer el registro antes de escribirlo. Codex lo ejecutó:
  la suite pasa, y un test nuevo de reescritura de metadatos falla.
- Arreglarlo dentro de `uncovered` (un suelo por cliente preguntado más `sweptIndex`) son los
  recibos con otro nombre.

**Opcional, sin ejecutar.** Si el primer caso importa: que el borrado de filas aterrizadas en
disco sea por rango (`client` y hasta qué `seq`) en lugar de por las filas que la sesión tiene.
La traza de codex acabaría entonces en 0/0 como hoy, sin recibos guardados. Lo propuso el
subagente; los otros dos no lo han valorado.

---

## Descartado

Para no volver a proponerlo. Cada punto lo cerraron los tres.

| Propuesta | Por qué no |
| --- | --- |
| Quitar la fase `scheduled` de las escrituras locales (empezar la primera escritura al momento) | El lote de la microtarea es lo que mantiene en una sola transacción el head y el borrado del outbox (`D:1039` y `D:1051` son dos `persist` distintos). Sin él, un corte entre las dos deja el head viejo con el tx ya borrado. Lo retiró codex, que lo había propuesto, con su propio test fallido |
| Un solo temporizador para `heartbeat` y `lifeSignal` | Con un latido de 120 s y joins activos, la detección de un servidor que no responde pasaría a 30 s. Mantener los dos plazos exactos dentro de un temporizador no ahorra estado |
| Quitar el eco (que el autor reciba sus propios bytes en el push) | Medido: unos 300 KB de descarga frente a un presupuesto de menos de 200 bytes en `test/protocol/appendAnswer.test.ts:182-197` |
| Informar `offline` en `Ended.connection` | Solo cambia lo que dice el estado; no quita ninguna rama y rompe un test |
| Fundir `readWaiters` en `syncedWaiters` | Sigue siendo una lista con una condición: mueve una comprobación |
| `LocalCopy.writes` dentro de las variantes de la fase; unión de esquema en `Canon` | Solo mueven comprobaciones; un upgrade sin migración sigue necesitando `raw` nulo |
| Un solo camino de ingesta para disco y red (que la copia local responda con forma de `sync`) | La carga de disco se para en huecos, tolera heads inservibles, traga fallos de migración y no clasifica al final del log. Fundirlas mete una bandera disco/red en 6 métodos. Como mucho, compartir primitivas |
| Quitar optimizaciones: `Canon.snapshots`, el turno de commit, `LocalHead.uncovered`, `PendingTx.sent`, `inDoubt` del store, `HeadRetry.fetched`, el camino rápido del replay | Varias son observables: quitar el camino rápido rompe 8 tests (notificaciones), quitar `sent` rompe 2 (uno da un "expired" falso). Las demás evitan tormentas de subidas o de lecturas, o que un documento grande no termine nunca de bajar un head |
| Convertir todo `again` en una anulación de la lectura | Con pushes continuos una lectura podría descartar todas sus páginas; rompe 2 tests |
