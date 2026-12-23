# Para más adelante

Cosas que no entran en lo construido ([docs](docs/README.md)) y que se pueden añadir después
con las mismas piezas, sin cambiar el algoritmo.

## Permisos

- **Permisos que cambian con la sesión abierta.** El cliente sabe si es lector porque la conexión
  lo dice junto al head, y lo vuelve a mirar al reconectar. Si el servidor cambia el permiso sin
  cortar el socket, un lector no se entera de que ya puede escribir hasta la siguiente reconexión
  o `resync()` (un escritor al que se lo quitan sí: su siguiente append falla). Un aviso de
  "permisos cambiados" por la conexión lo haría inmediato.
- **Alta y borrado pasan por el servidor de la aplicación.** El store no sabe de usuarios, así
  que quién es dueño de qué documento es un mapa de la aplicación que hay que mantener a la par.

## Servidor con varios procesos

Los almacenamientos (memoria, SQLite, IndexedDB) sirven a un proceso. Con varios procesos sobre
una misma base de datos falta repartir los avisos entre ellos, y una implementación de
`StateSyncLogStoreStorage` sobre una base de datos de red con un almacén de blobs. La batería
`test/storeStorageContract.ts` sirve para probarla.

## Persistencia local

- **Recargar justo después de editar.** `emit` vuelve antes de que el tx esté en disco. En un
  Chrome real, recargar la página en los milisegundos siguientes pierde ese tx (el test del
  ejemplo lo vio). `whenPersisted()` lo cubre para quien pueda esperar; un aviso en
  `beforeunload` mientras haya escrituras en curso sería cosa de la aplicación.
- **Código nuevo sin red.** El estado que dejó en disco una versión anterior de las reglas no
  sirve a la nueva: abrir tras actualizar necesita el servidor una vez. Los tx pendientes sí se
  conservan.
- **El adaptador de ficheros** hace un `fdatasync` por lote y uno por chunk nuevo. Un primer
  snapshot de miles de chunks puede ser lento; una opción para no sincronizar lo arreglaría. No
  está probado en Windows ni con cortes de corriente reales.

## Listas por clave

- **Por posición salvo que se pida.** `draft.tasks[2].title = "x"` y `draft.tasks.find(...)`
  generan ops posicionales; solo `keyedList` las genera por clave. Es a propósito: una opción
  global (`itemKey: "id"` en `load`) lo haría implícito, y se prefiere que se vea en el código
  qué ediciones van por clave.
- **Sin índice clave → posición.** Resolver una clave recorre la lista: unos 3 µs de media con
  3000 elementos. Un índice cacheado por lista cuesta unos 37 µs de construir y se pierde cada vez
  que un tx cambia la lista (es otra lista), así que solo compensaría con más de una docena de
  búsquedas sobre la misma lista sin cambios. Mantenerlo al día entre tx obligaría a actualizarlo
  op a op, y un fallo ahí haría que un cliente resolviera otro elemento que los demás.
- **Espejos tras un salto.** El espejo de MobX y el binding de keystone siguen emparejando las
  listas por posición cuando el estado salta. Con la clave declarada podrían emparejar por ella.

## Espejo de MobX

- **Listas tras un salto.** Cuando el estado salta (sin ops), las listas se emparejan posición a
  posición: tras una inserción al principio, el objeto que tenías en `tasks[0]` pasa a mostrar
  la tarea nueva en vez de seguir a la suya. Los valores son correctos y las reacciones se
  avisan; lo que se pierde es la identidad. Hacerlo por clave (`id`) pediría que la aplicación
  dijera cuál es.
- **Nodos de lo leído.** Por cada objeto o lista leído alguna vez queda un nodo pequeño (proxy
  y enlace al inmutable) mientras siga en el documento, aunque ya nadie lo observe. Es mucho
  menos que una copia, pero no se libera hasta que ese objeto se reemplaza o se borra.
- **`isObservable` y `toJS` de MobX** no lo reconocen (MobX no deja registrar observables
  propios): están `isStateSyncLogObservable` y `snapshotOf`.
- **Otros motores.** Vue, valtio o Solid podrían usar el mismo esquema (proxy de lectura sobre el
  inmutable y señales por clave); hoy vive dentro del paquete de MobX, y lo único de MobX que
  usa es el átomo.

## Binding con mobx-keystone

- **El árbol decide con datos que no están en el JSON.** Un valor por defecto vive en el árbol
  antes de llegar al documento. Si una regla lo lee y no es determinista (un id aleatorio, una
  fecha), dos clientes deciden distinto sobre el mismo tx. Lo mismo con el estado volátil de un
  modelo. Por eso `validateTree` debe leer solo props y computados sobre props, y los valores
  por defecto deben ser constantes. No hay forma de comprobarlo desde el binding.
- **Instancias con reglas sobre el JSON.** Con `validateSnapshot`, cuando llegan cambios con tx
  míos pendientes el árbol toma el estado final entero, y keystone solo conserva los modelos que
  siguen en su sitio. Con `validateTree` se conservan también los que se mueven o quedan dentro
  de un modelo creado de nuevo.
- **Pasos de un flow.** Un cambio rechazado se deshace antes de que ninguna reacción lo vea
  cuando viene de una acción raíz del árbol. Lo que cambia el árbol por otra vía (los pasos de un
  flow, una acción de otro árbol, `runUnprotected`) se emite en `onSnapshot`, y ahí otras
  reacciones pueden ver el cambio un instante.

## Motor de estado enchufable

`applyTx` deja que un espejo decida la validez. Queda como idea ir más lejos: que el motor sea
también el dueño del estado, y el core no guarde su propio JSON. Hoy el core necesita ese JSON
para los chunks, el hash del commit y la vista optimista, así que no es un añadido: pide
rediseñar esas tres cosas sobre una interfaz del motor.

## Versiones

- **Despliegue gradual de reglas.** Hoy el código nuevo anuncia su versión con su primera
  escritura, y eso para a quien siga en código viejo en ese documento. Un despliegue por cohortes
  de verdad pide que el código nuevo lleve también el validador anterior
  (`versions: { 1: v1, 2: v2 }`), decida con el que esté en vigor, y que anunciar sea una
  decisión aparte de la aplicación. Es más API y obliga a enviar validadores viejos, que hoy no
  hacen falta.

## Descartado

Mejoras que se miraron y se descartaron. Se anotan, con sus medidas, para que no se vuelvan a
proponer. Las rutas son de `packages/state-sync-log/`. Los límites aceptados del diseño están en
[algorithm.md, sección 11](algorithm.md#11-accepted-limits).

- **La persistencia local escribe unas cuatro veces los bytes de cada edición pequeña.** 400
  ediciones de 74 bytes escriben 123.729 bytes (309 por edición): la clave lleva la generación y
  el id de cliente, y una edición propia se escribe dos veces. Descartada por el dueño.
- **Los arrays anchos de poca entropía pierden los límites definidos por contenido.** Un array
  de booleanos o de enums pequeños cae a tramos fijos de 32, así que una inserción vuelve a
  subir todo desde ese punto. Medido con `json-murmur128-4`, cuyos tramos eran de 256: en un array de 10.000 booleanos, enums de 4 valores o
  dígitos, insertar al principio vuelve a subir el 100 %, y en medio el 50 %. Pero solo pasa con
  arrays sueltos de valores que se repiten y a los que se inserta o quita; un registro con id o
  con cualquier campo que varíe sube del 0,1 al 2 %, y esos arrays pesan poco (10.000 booleanos
  son 57 KB). Se probó decidir el límite con una ventana de 16 elementos: arregla el caso de
  100.000 (del 100 % al 0,2-6 %), pero deja los dígitos de 1.000 a 10.000 elementos en el 40-55
  %, porque esos grupos van dentro del chunk padre, y cambia el códec y los límites de las
  listas normales. Si un día aparece una aplicación con una lista así, hay que hacer a la vez la
  ventana y una regla de tamaño en bytes.
- **El conjunto de claves del head se recorre entero en cada commit** (`collectChunkKeys`).
  Medido: 1,3 ms con 50 MB de estado en las formas normales (6,6 ms en la peor) y entre 1 y 4 MB
  de memoria pasajera; del 1 al 9 % de un commit sin red. Recorrer las dos raíces a la vez es
  incorrecto cuando un chunk se comparte entre una rama quitada y una que no cambia; lo correcto
  serían contadores de referencias, y un fallo ahí suelta un blob vivo: pérdida de datos
  callada.
- **Una entrada con la forma antigua cuesta una migración completa y un diff posicional
  completo.** Se propuso hacer el diff de las listas con clave por su clave, pero no hay una
  clave declarada por la que hacerlo. El coste está dicho en `docs/09-versions.md`.
- **Un commit que llega una entrada tarde vuelve a empezar aunque la entrada tenga la forma
  nueva.** Ocurre una vez por migración y no compensa el riesgo.
- **Cambiar `readOnly` o el límite de entrada reescribe todo el snapshot local.** Se propuso
  guardarlos en un registro pequeño aparte. Es poco frecuente, y un segundo registro tendría que
  mantenerse coherente con el snapshot.
