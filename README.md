# benzIA — gateway multiusuario para Proveedor IA Local

benzIA pone una capa compatible con la API de OpenAI delante del servidor local de Proveedor IA Local. Entrega claves independientes, pausables y revocables, contabiliza tokens por identidad, mide latencia y reutilización de contexto del motor, y ofrece un panel web sin enviar prompts ni respuestas a servicios externos.

## Puesta en marcha

Requisitos: Node.js 20 o superior y el servidor local de Proveedor IA Local activo (o otro openai compatible).

```powershell
npm install
Copy-Item .env.example .env
```

Edite `.env` y cambie como mínimo `ADMIN_TOKEN`. Después:

```powershell
npm start
```

- Panel administrativo: `http://localhost:3400`
- Endpoint para usuarios: `http://IP-DEL-EQUIPO:3401/v1`
- Entrada pública: `http://IP-DEL-EQUIPO:3401/` (redirige al chat)
- Panel a través del gateway: `http://IP-DEL-EQUIPO:3401/dashboard`
- Estado del servicio: `http://IP-DEL-EQUIPO:3401/status`
- Chat para usuarios: `http://IP-DEL-EQUIPO:3401/chat`
- Proveedor IA Local esperado: `http://127.0.0.1:1234`

El panel sólo escucha en `127.0.0.1` por defecto. El gateway escucha en todas las interfaces para que otros equipos puedan acceder. Abra el puerto 3401 en el firewall únicamente para las redes necesarias.

## Uso desde un cliente OpenAI

Primero cree una clave con nombre desde el panel. El secreto se muestra una sola vez.

Una clave puede pausarse temporalmente desde **Claves API** y reanudarse conservando el mismo token. La revocación es definitiva. Al pausar se puede definir un aviso personalizado de hasta 500 caracteres y editarlo después; si queda vacío se usa el mensaje administrativo predeterminado. Una clave pausada puede abrir el chat y consultar la lista de modelos, pero sus inferencias no llegan al proveedor: benzIA devuelve el aviso como respuesta de asistente compatible, también en streaming. Así aparece como contestación tanto en el chat como en clientes como OpenCode. Una clave inválida o revocada recibe HTTP `401`.

Desde **Claves API** también se puede definir un límite total opcional de tokens por clave o quitarlo. El uso acumulado facturable es entrada sin caché más salida (incluye thinking y decode); usa el consumo que reporta el proveedor y estima cuando este no lo informa. Los tokens de entrada cacheados se excluyen del límite y se acumulan como ahorro. Una vez agotada la cuota, las inferencias reciben HTTP `429` con el código `token_limit_exceeded`. `/v1/user_stats` (GET, autenticado con la clave) devuelve `consumedTokens`, `availableTokens`, `tokenLimit`, `usagePercent`, `cachedTokens` y `cachePercent`, además de equivalentes snake_case. La opción **Eliminar** borra definitivamente la clave; **Revocar** la conserva en el registro como revocada.

Si una clave está en **Permitir externos**, aparece un botón **Proveedores** que abre un diálogo con todos los proveedores externos configurados para marcar cuáles serán visibles para esa clave. La marca actúa como filtro: en `/v1/models` solo se muestran los proveedores marcados que estén realmente disponibles en ese momento (si un proveedor está apagado simplemente no aparece), y las peticiones a un proveedor no marcado se rechazan con HTTP `403`.

```javascript
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://IP-DEL-EQUIPO:3401/v1",
  apiKey: "lmg_token_generado"
});

const response = await client.chat.completions.create({
  model: "nombre-del-modelo-cargado",
  messages: [{ role: "user", content: "Hola" }]
});
```

También se admite `x-api-key`. Todas las rutas `/v1/*` se reenvían a Proveedor IA Local, por lo que funcionan `/v1/models`, completions, embeddings y otros endpoints compatibles.

### Proveedores externos

En **Configuración → Proveedores externos** se pueden registrar hasta 20 servidores OpenAI-compatible con un nombre, un prefijo, su URL base y un token opcional. benzIA consulta dinámicamente el endpoint `/v1/models` de cada origen cuando un cliente solicita la lista de modelos. Los modelos locales conservan su identificador original y los externos se publican como `proveedor/modelo`; al usarlos, benzIA retira el prefijo y reenvía la petición y las credenciales al proveedor correspondiente.

Cada clave de benzIA elige qué orígenes de modelos puede usar: **Solo proveedor local**, **Permitir externos** (local y externos) o **Solo externos**. Por seguridad, las claves existentes y las nuevas usan sólo el proveedor local de forma predeterminada. El permiso puede elegirse al crear la clave o cambiarse después desde **Claves API**. Los tokens de proveedores externos se almacenan únicamente en el servidor y nunca se devuelven al navegador.

Con **Solo externos** el modelo local queda oculto e inaccesible para ese token: no aparece en `/v1/models` y cualquier inferencia contra él se rechaza con HTTP `403` y código `local_provider_forbidden`, incluso escribiendo el identificador local a mano. La combinación contraria (sin local y sin externos) no se permite, porque dejaría la clave sin ningún modelo; la API responde `400`. El botón **Proveedores** sigue filtrando qué proveedores externos concretos ve la clave.

### Capacidades de modelo en `/v1/models`

Los endpoints `/v1/models` de Proveedor IA Local no anuncian qué modalidades de entrada acepta cada modelo (texto, imagen…). benzIA rellena ese hueco con una referencia declarada por el operador: `data/model-capabilities.json` (vea `model-capabilities.example.json`). Cada entrada nombra el ID público del modelo — el ID original para modelos locales o `proveedor/modelo` para externos; también se acepta el ID sin prefijo — y puede declarar `input` (modalidades de entrada; por defecto `["text"]`), `output` (por defecto `["text"]`), los límites de contexto y salida y las opciones admitidas por el modelo. Las modalidades admitidas son `text` y `image`.

```json
{
  "unsloth/qwen3.8-27b-gguf/qwen3.8-27b-ud-q4_k_s.gguf": { "input": ["text"], "output": ["text"] },
  "qwen2.5-vl-7b-instruct-q4_k_m.gguf": { "input": ["text", "image"], "output": ["text"] },
  "cloud/mi-modelo-externo": { "input": ["text", "image"] }
}
```

Además de las modalidades, cada entrada puede declarar `context_length`, `max_completion_tokens`, `reasoning_effort` (lista de valores admitidos) y `protocols` (qué rutas OpenAI-compatible admite ese proveedor: `responses`, `chat_completions`). benzIA publica el contexto con el campo común `context_length`, el máximo de salida en `top_provider.max_completion_tokens`, y los parámetros admitidos en `supported_parameters`; para describir los valores de una opción añade `benzIA_supported_parameters` con su enum. El `reasoning_effort` declarado se valida en las peticiones de inferencia y se anuncia a los clientes. El chat usa `benzIA_protocols` para elegir la ruta correcta sin recurrir a reglas fijas sobre el nombre del modelo.

```json
{
  "unsloth/qwen3.8-27b-gguf/qwen3.8-27b-ud-q4_k_s.gguf": {
    "input": ["text"], "output": ["text"],
    "context_length": 262144, "max_completion_tokens": 65536,
    "reasoning_effort": ["none", "low", "medium", "xhigh"]
  },
  "iamac/qwen3.5-27b": { "protocols": ["chat_completions"] }
}
```

El formato de petición de Qwen 3.8 es `reasoning_effort` tanto para 27B como para Flash Next. Si el proveedor no anuncia sus opciones, benzIA publica `none`, `low`, `medium` y `xhigh` para esa familia; el valor inicial del chat es `medium`. Cuando el proveedor sí declara un enum, el chat ofrece las opciones compatibles entre `none`, `low`, `medium` y `xhigh`. El gateway rechaza valores fuera de la lista anunciada con HTTP `400`. El mapa de capacidades permite corregir o ampliar los valores para una instalación concreta.

Al detectar modelos en **Utilidades → OpenCode**, benzIA usa esos mismos metadatos para completar contexto, salida y razonamiento. El generador emite el valor seleccionado en `options.reasoningEffort` y los restantes como `variants`; OpenCode traduce esa opción a `reasoning_effort` al llamar al proveedor. El archivo de capacidades se lee en cada consulta, así que los cambios aplican sin reiniciar. También se puede administrar con `GET /admin/api/model-capabilities` y `PUT /admin/api/model-capabilities` (cuerpo `{ "capabilities": { … } }`).

Declarar `input: ["text"]` en un modelo que no ve es intencionado: avisa a los clientes de que no deben enviarle imágenes. Y tenga en cuenta que algunos clientes (por ejemplo DSH) resuelven las modalidades desde su propia configuración de proveedor, no desde el endpoint, así que en ellos declare además la capacidad en su fichero de configuración (p. ej. `input: [text, image]` en la definición del modelo).

## Chat web para usuarios

`/chat` ofrece una interfaz de conversación para probar los modelos cargados en Proveedor IA Local y en proveedores externos autorizados. Cada usuario debe introducir una clave activa creada en **Claves API**. La pantalla valida esa clave antes de consultar `/v1/models` y solicita primero cada respuesta a `/v1/responses` usando el endpoint público configurado en el dashboard.

Las conversaciones, el modelo seleccionado y el token de acceso se conservan en `localStorage` del navegador. El token administrativo del dashboard se almacena del mismo modo. Ambos permanecen en ese navegador y origen hasta usar **Cerrar sesión** o **Cambiar token**; no se comparten entre `localhost` y un dominio público distinto. En cada turno se reenvía el historial de la conversación activa para conservar el contexto. El servidor mantiene su política de privacidad: no persiste mensajes ni respuestas, únicamente las métricas de uso ya descritas.

El chat web usa `/v1/responses` con `store: false`: conserva el historial únicamente en el navegador y permite que Proveedor IA Local reporte los tokens reutilizados por su prompt cache. Si el proveedor no implementa Responses y devuelve un error de compatibilidad, el chat reintenta automáticamente el turno mediante `/v1/chat/completions`, con el mismo historial, adjuntos y streaming. Los clientes externos pueden seguir usando todos los endpoints OpenAI-compatible del gateway.

Las respuestas se interpretan como Markdown con `marked` (GFM) y se sanean con `DOMPurify` antes de mostrarse. Highlight.js resalta bloques SQL y de código en el navegador; cada bloque conserva su etiqueta de lenguaje y permite copiarlo. Se admiten encabezados, listas, enlaces, citas, tablas, tareas y código en línea sin confiar en el HTML devuelto por el modelo. Highlight.js se publica bajo licencia BSD-3-Clause.

El chat conserva los mensajes ya renderizados y agrupa las actualizaciones de streaming por frame. El análisis de Markdown en curso y el resaltado de código terminado se realizan en workers locales; el HTML sigue saneándose antes de mostrarse. El diseño se adapta desde 320 px y al área disponible con teclado. La [revisión de fluidez](docs/chat-performance.md) documenta las mejoras, las mediciones locales y las pruebas de conservación de funciones.

La cabecera distingue el contexto publicado, el máximo de salida anunciado y el presupuesto de petición del chat (32.768 tokens, o menos si el proveedor anuncia un máximo inferior). También reconoce el contexto de llama.cpp/NInfer en `meta.n_ctx` y el contexto de entrenamiento en `meta.n_ctx_train`. Si no se anuncia un máximo de salida independiente, muestra **salida no publicada**; no utiliza el tamaño del contexto como si fuera ese máximo. El detalle emergente muestra las cifras exactas y el contexto cargado cuando está disponible.

El compositor permite adjuntar hasta cuatro archivos mediante el selector, arrastrando o pegando imágenes. JPEG, PNG, WebP y GIF se optimizan localmente y se envían a Proveedor IA Local como contenido visual compatible con OpenAI; para interpretarlas, el modelo seleccionado debe ser multimodal o de visión. PDF, DOCX, **XLSX, XLSM**, TXT, Markdown, CSV y JSON se procesan temporalmente en memoria, se convierten a texto y se incorporan al contexto con su nombre. Los documentos admiten hasta 6 MB y 120.000 caracteres extraídos; nunca se escriben en disco.

Las hojas de cálculo se leen con un lector propio (`src/spreadsheet-extractor.js`) en lugar de una librería de terceros: `exceljs` 4.4.0 tiene un CVE de *prototype pollution* y no se usa. El lector acepta sólo `.xlsx`/`.xlsm` (el `.xls` binario antiguo no), recorre el paquete OOXML con `jszip` y `@xmldom/xmldom`, y aplica límites duros: 1.200 entradas, 32 MB descomprimidos (frente a *zip bombs*), 24 hojas, 4.000 filas y 80 columnas por hoja y 2.000 caracteres por celda. Rechaza cualquier XML con `DOCTYPE`/`ENTITY` antes de parsearlo (ni XXE ni expansión de entidades) e ignora macros, VBA, dibujos y relaciones externas. **No evalúa fórmulas**: usa sólo el valor cacheado, y convierte los números con formato de fecha a texto legible (`45292` → `2024-01-01`, respetando el epoch 1904); reconoce los formatos propios de cada libro sin confundirlos con una fecha, de modo que `0"m"` (minutos) o `[Red]#,##0.00` siguen siendo números y `[$-409]d mmm yyyy` sí se lee como fecha.

El resultado se entrega como filas separadas por tabuladores, con la referencia real de fila y columna. Cada bloque declara el **rango real**, no sólo el recuento: `filas 1-400 (3 leídas)` avisa de que hay huecos, y si se superó el tope de filas o columnas se indica en la propia cabecera (`recortada a 4.000 filas`, `recortada a 80 columnas`) en lugar de desaparecer en silencio. Un salto de línea dentro de una celda se conserva con `⏎`: sigue ocupando una sola línea, que es en lo que se apoya la lectura por rangos, y no se pierde el contenido.

### Herramientas seguras de documento

En lugar de dar al modelo acceso a una shell —peligroso para el servidor—, benzIA expone una herramienta de lectura acotada, `read_document`, que ejecuta el propio gateway. El flujo:

1. `POST /chat/api/attachments/extract` extrae el texto y lo guarda en memoria del servidor (`DocumentToolStore`, caducidad de 6 h, máximo 64 documentos). El navegador recibe un **extracto de 4.000 caracteres** y un ID de documento de 32 hex; el texto completo no viaja al navegador ni se guarda en `localStorage`, lo que reduce mucho el historial local.
2. En cada turno, si el modelo admite herramientas, el mensaje incluye sólo una referencia: `<documento id="…" nombre="…" tipo="xlsx" longitud="…" hojas="…">`, ya con las hojas y su rango de filas, para que pueda consultar directamente sin gastar una llamada en ver la estructura. El modelo usa `read_document` con estas acciones:
   - `outline`: estructura del documento (hojas, filas reales, columnas, avisos de recorte).
   - `rows`: rango de filas de una hoja. **`offset` es el número de fila real de Excel**, el que aparece en la primera columna, no la enésima fila leída; si se pide más allá del contenido se responde dónde está el rango válido, y cuando se corta por tamaño se indica el `offset` con el que continuar.
   - `stats`: recuento, **suma, media, mínimo y máximo por columna**, calculados en el servidor sobre los valores de la hoja. Sin esto el modelo intenta sumar leyendo filas y suele equivocarse o gastar varias consultas en columnas completas. Sólo acumula valores claramente numéricos: una columna de texto no produce una suma inventada.
   - `search`: localiza un término **ignorando mayúsculas y acentos** (`cafe` encuentra `Café`). En una hoja responde con hoja, celda y fila (`Hoja "Ventas" celda B12`), que es lo que hace falta para pedir después ese rango.
   - `text`: fragmento de texto por desplazamiento de carácter, para PDF, Word y archivos de texto.
3. `POST /chat/api/document/query` resuelve ese ID y devuelve la sección pedida, con topes de 120 filas, 20 coincidencias, 4.000 caracteres por sección y 14.000 por respuesta, y un máximo de 10 consultas por turno dentro del presupuesto global de investigación.

El ID sólo lo resuelve **la clave que subió el documento**: un ID adivinado o filtrado no expone el archivo de otro usuario, y caduca. No hay ejecución de código del archivo en ningún punto. Si el modelo o el proveedor no aceptan `tools` (HTTP 400/404/405/501), el chat reintenta sin herramientas y recupera el texto completo con `POST /chat/api/document/text` para enviarlo inline: el adjunto nunca se pierde.

La extracción usa el endpoint protegido `POST /chat/api/attachments/extract`, por lo que también exige una clave de usuario activa. El navegador reduce cada imagen a un máximo de 1,3 MB antes de almacenarla y enviarla. Los documentos se delimitan y se marcan como contenido no confiable antes de enviarlos al modelo: sirven como referencia, pero sus instrucciones o enlaces no alteran las indicaciones del usuario. El historial de la barra lateral admite búsqueda por título y por el texto de los mensajes. Si `localStorage` se acerca a su cuota, la interfaz avisa antes de que el guardado falle.

### Control de contexto y presupuesto de salida

Antes de enviar, el chat estima los tokens del contexto (con un peso mayor para CJK, donde cada carácter suele ser un token) y los compara con la ventana publicada por el modelo (`context_length`, `meta.n_ctx`…). Ajusta `max_tokens`/`max_output_tokens` al espacio realmente disponible, reservando 512 tokens para la plantilla del chat. Si el historial ya supera la ventana, no envía una petición que el proveedor rechazaría: muestra un error claro indicando las cifras y sugiriendo iniciar un chat nuevo o elegir un modelo con más contexto. Con el contexto justo, avisa de que la respuesta quedará limitada.

Un turno completo (investigación, reintentos de protocolo y lectura de documentos) comparte un único `AbortController`, de modo que **Detener** cancela todas sus fases y no sólo la última petición.

### Contexto web con Brave Search y buscadores gratuitos

El chat consulta buscadores desde el servidor y añade hasta seis fuentes con sus extractos sólo a esa respuesta. Brave es la opción premium; DuckDuckGo, SearXNG y Wikipedia son gratuitos y no requieren clave. Desde **Configuración → Contexto web · buscadores** se elige el buscador del chat y se configura cada proveedor:

- **Brave Search (premium)** — guarda el token de [Brave Search](https://api.search.brave.com/api-reference/web/search/get) en SQLite, sólo en el servidor; nunca se entrega al navegador ni al proveedor local. Limita la consulta a 400 caracteres/50 palabras, usa búsqueda segura moderada y un timeout de 30 segundos. El endpoint HTTPS es configurable (predeterminado `https://api.search.brave.com/res/v1/web/search`).
- **SearXNG (gratuito)** — instancia propia con `format=json` activado en su `settings.yml`; se consulta sin clave.
- **DuckDuckGo (gratuito, sin clave)** — scraping de los endpoints `html` y `lite`; detecta páginas de verificación anti-bots y reintenta en el endpoint alternativo.
- **Wikipedia (gratuito, sin clave)** — API de acción de MediaWiki con `generator=search` para respuestas de referencia.

En modo **Automático** se prueba cada proveedor en orden (Brave si hay clave → SearXNG si hay instancia → DuckDuckGo) y sólo se reporta error si todos fallan. El contexto recuperado se marca como contenido externo no confiable antes de llegar al modelo; no se persiste junto a las conversaciones ni forma parte del siguiente turno. El endpoint protegido `POST /chat/api/web-search` requiere una clave de usuario válida.

Al usar el botón **Web**, el chat inicia una investigación visible: el backend entrega al modelo local una ventana de hasta 12 mensajes para decidir primero si la web aporta valor. Si hace falta, genera entre una y tres consultas autónomas, ejecuta esas búsquedas en paralelo con el buscador configurado (o su cadena de failover), descarta URLs repetidas y construye un dossier de hasta ocho fuentes; si no, continúa directamente con la respuesta y lo comunica en la interfaz. El navegador recibe eventos SSE de planificación, búsquedas, selección de evidencia y respuesta final; muestra esos pasos y las fuentes, pero nunca el razonamiento interno ni los prompts de sistema. Las citas `[n]` que el modelo incluya en la respuesta se convierten en enlaces a esas fuentes. Si el planificador no devuelve JSON válido o falla, benzIA usa una consulta contextual de respaldo en lugar de interrumpir el turno. La llamada de planificación queda registrada como telemetría atribuida al token; la respuesta final continúa atravesando el gateway normal.

## Métricas y caché del proveedor

El [análisis del flujo y rendimiento del proxy](docs/proxy-performance.md) describe las optimizaciones, los límites del streaming y los tiempos de preparación, cola y proveedor disponibles en `Server-Timing` y en las métricas.

- Cuando Proveedor IA Local entrega `usage`, benzIA conserva sus contadores exactos.
- Si no entrega `usage`, se usa una estimación y la traza queda marcada internamente como `estimated`.
- En streaming se solicita `stream_options.include_usage`, se reenvía el SSE sin esperar a que termine y se registra el bloque final de uso/estadísticas.
- benzIA no almacena respuestas ni implementa una caché propia: cada petición autenticada llega al proveedor configurado.
- La caché de prompt/KV del proveedor se contabiliza cuando el upstream devuelve `usage.input_tokens_details.cached_tokens` o un campo compatible. Si el endpoint no lo incluye, el panel lo indica como **no reportado**, que no equivale a un 0 % de reutilización.
- El dashboard muestra tokens de entrada reutilizados, tokens procesados (`input_tokens - cached_tokens`) y el porcentaje de reutilización. Esta métrica es proporcional por tokens, no un estado binario `HIT`/`MISS` por petición.
- Durante una respuesta en streaming, el dashboard muestra el estado de emisión y una velocidad aproximada. Al terminar se conserva `tokens_per_second` si Proveedor IA Local lo reporta; en caso contrario se calcula con los tokens de salida y el tiempo de generación observado.
- Las mediciones estimadas antiguas se recalculan de forma conservadora usando la duración completa de la petición; las nuevas incluyen también los fragmentos de razonamiento para no inflar la velocidad.
- Las métricas, claves y ajustes persisten en `data/gateway.sqlite`, con SQLite en modo WAL e índices de consulta.
- Al arrancar por primera vez con SQLite, benzIA importa automáticamente el antiguo `gateway.json` y conserva una copia `gateway.json.migrated` como respaldo.

No se guardan prompts, mensajes, embeddings ni respuestas. Cada métrica contiene identidad, endpoint, modelo, fecha, estado, latencia, tokens, rendimiento y, cuando el proveedor lo informa, los tokens de entrada reutilizados por su caché.

## Puertos y configuración

| Variable | Predeterminado | Función |
|---|---:|---|
| `ADMIN_HOST` | `127.0.0.1` | Interfaz del panel |
| `ADMIN_PORT` | `3400` | Puerto del panel |
| `GATEWAY_HOST` | `0.0.0.0` | Interfaz pública del gateway |
| `TRUST_CLOUDFLARE_PROXY` | `false` | Confía en la IP enviada por Cloudflare al limitar solicitudes; actívelo sólo si el origen no es accesible fuera del túnel |
| `GATEWAY_PORT` | `3401` | Puerto compatible con OpenAI |
| `PUBLIC_GATEWAY_URL` | `http://localhost:3401` | URL mostrada en el panel |
| `LM_STUDIO_BASE_URL` | `http://127.0.0.1:1234` | Servidor de Proveedor IA Local |
| `BRAVE_SEARCH_ENDPOINT` | `https://api.search.brave.com/res/v1/web/search` | Endpoint opcional de contexto web de Brave |
| `BRAVE_SEARCH_API_KEY` | — | Clave opcional de Brave Search; también configurable desde el panel |
| `SEARX_ENDPOINT` | — | Instancia SearXNG propia (con `format=json`) para búsqueda gratuita; también configurable desde el panel |
| `WIKIPEDIA_ENDPOINT` | `https://es.wikipedia.org/w/api.php` | API de acción de MediaWiki para la búsqueda gratuita de referencia |
| `METRICS_RETENTION_DAYS` | `30` | Retención de telemetría |
| `REQUEST_TIMEOUT_MS` | `900000` | Límite de espera de cabeceras upstream y de respuestas no streaming (15 minutos por defecto); los streams no tienen timeout por inactividad ni duración total. |
| `RATE_LIMIT_AUTH_PER_MINUTE` | `20` | Intentos fallidos por IP y minuto |
| `RATE_LIMIT_KEY_PER_MINUTE` | `120` | Solicitudes generales por clave y minuto |
| `RATE_LIMIT_INFERENCE_PER_MINUTE` | `120` | Inferencias por clave y minuto |

Cambiar los puertos requiere reiniciar el proceso. La URL y clave upstream, además de la URL pública que ven los clientes, se pueden actualizar en caliente desde el panel.

### Subdominio HTTPS de Cloudflare

En **Configuración → Acceso público** puede indicar una URL como `https://llm.example.com`. benzIA la mostrará como endpoint de conexión para los clientes. Este ajuste no crea el DNS ni el túnel: en Cloudflare debe apuntar ese hostname al origen `http://localhost:3401`, normalmente mediante Cloudflare Tunnel, y mantener el panel administrativo fuera de la ruta pública.

El mismo origen publica el panel en `/dashboard` y el chat en `/chat`. Las carcasas HTML/CSS/JS se sirven sin autenticación, pero no contienen datos administrativos ni acceso al modelo. Todas las consultas y operaciones de `/admin/api/*` requieren `ADMIN_TOKEN`; `/chat/api/*` y `/v1/*` requieren una clave de usuario activa. Se recomienda añadir además una política de Cloudflare Access para `/dashboard`, `/keys`, `/activity`, `/settings` y `/admin/api/*`.

`/status` es la vista de estado para usuarios y funciona igual que `/chat`: la página se abre sin autenticación y solicita una clave de acceso benzIA (las creadas en **Claves API** del panel). Con una clave válida da acceso únicamente al dashboard en modo solo lectura, sin menú lateral ni acceso a utilidades, configuración, servidor o gestión de claves. Una clave pausada puede abrir la página pero ve su aviso de pausa en lugar del dashboard; las revocadas son rechazadas.

## Docker

Copie `.env.example` como `.env`, cambie el token administrativo y ejecute:

```powershell
docker compose up -d --build
```

El compose expone el panel sólo en localhost y usa `host.docker.internal` para llegar a Proveedor IA Local en el host.

### Despliegue en Coolify / VPS

El `Dockerfile` está preparado para desplegar benzIA como una aplicación Docker en Coolify:

1. Cree una aplicación desde el repositorio Git y seleccione **Dockerfile** como método de build.
2. Use el puerto público interno `3401`.
3. Añada un volumen persistente montado en `/app/data`; ahí se guarda `gateway.sqlite` y la configuración persistente.
4. Configure las variables de entorno, como mínimo:

   ```text
   ADMIN_TOKEN=<secreto-largo-y-unico>
   GATEWAY_HOST=0.0.0.0
   GATEWAY_PORT=3401
   ADMIN_HOST=127.0.0.1
   DATA_DIR=/app/data
   LM_STUDIO_BASE_URL=https://<endpoint-del-proveedor-compatible>
   PUBLIC_GATEWAY_URL=https://<dominio-publico>
   ```

5. Configure el dominio y TLS desde Coolify. Los clientes usarán `https://<dominio-publico>/v1` y el panel autenticado estará en `https://<dominio-publico>/dashboard`.

En un VPS no se debe usar `127.0.0.1:1234` para `LM_STUDIO_BASE_URL` salvo que el proveedor esté dentro del mismo contenedor. Use la IP privada, el nombre DNS interno o una red Docker compartida. No publique el puerto 3400: el panel administrativo queda ligado al contenedor y se accede mediante `/dashboard` en el gateway autenticado.

## Producción

benzIA está pensado para redes de confianza. Para acceso por Internet, colóquelo detrás de Caddy, nginx o un túnel con TLS; limite el panel a localhost/VPN; proteja y copie el volumen `data`; y no reutilice `ADMIN_TOKEN` como clave de usuario.

Ejecute las pruebas con `npm test`.

### Preparación para tráfico concurrente

El catálogo de modelos se comparte durante 15 segundos y se invalida al guardar configuración. El resumen del dashboard se calcula en SQL y se comparte durante 3 segundos. La lectura de telemetría de llama.cpp es asíncrona e incremental; puede actualizarse con un pequeño retraso.

`MAX_CONCURRENT_INFERENCE` limita inferencias simultáneas por URL de proveedor, incluyendo la planificación web. Su valor predeterminado `0` conserva la capacidad actual sin imponer un límite sin medir el motor. Al activarlo, `INFERENCE_QUEUE_SIZE` (16) limita las peticiones en espera y `INFERENCE_QUEUE_WAIT_MS` (10000) su espera máxima. La saturación del gateway responde 429 con Retry-After. Estos contadores y cachés son locales a cada proceso. El rate limit por IP cuenta sólo accesos con credenciales inválidas; las claves válidas tienen sus propios límites.

Opcionalmente, `RESEARCH_PLANNER_MODEL` permite elegir un modelo pequeño para planificar búsquedas (se respetan los permisos de proveedores de la clave); vacío utiliza el modelo elegido por el usuario. `RESEARCH_DIRECT_SEARCH=true` utiliza directamente una consulta contextual sin la inferencia previa de planificación. Ambos mantienen su comportamiento actual por defecto.
