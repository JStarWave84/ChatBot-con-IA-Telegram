# ChescoAI Bot — Asistente de reglamentos

Bot de Telegram que responde preguntas sobre los reglamentos de una universidad
usando **RAG (Retrieval-Augmented Generation)**. Solo responde con información
contenida en los PDFs indexados. Si la respuesta no está en los fragmentos
recuperados, contesta literalmente:

> No encuentro esa información en los reglamentos proporcionados.

El bot se llama **Chesco** y fue creado por **José Graterol**, presidente del
Centro de Estudiantes para el periodo **2026-2028**. Tiene un tono cercano y
universitario, pero sin relajar las reglas de fidelidad a los reglamentos.

## Stack

| Pieza | Tecnología |
|---|---|
| Runtime | Node.js (ESM, `"type": "module"`) |
| Gestor de paquetes | pnpm |
| Bot | Telegraf |
| Extracción de PDF | pdf-parse v2 (`PDFParse`) |
| Base de datos | Supabase (PostgreSQL + pgvector) |
| IA | Google Gemini (`@google/genai`) |
| Embeddings | `gemini-embedding-001` (3072 dimensiones) |
| Configuración | dotenv |

## Requisitos

- Node.js 20 o superior (probado con 24).
- pnpm.
- [Supabase CLI](https://supabase.com/docs/guides/cli) instalado y autenticado
  (`supabase login`).
- Una API key de Gemini: <https://aistudio.google.com/apikey>.
- Un bot de Telegram creado en BotFather.

---

## 1. Crear el bot en BotFather

1. Abre Telegram y busca **@BotFather**.
2. Envía `/newbot`.
3. Elige un nombre visible (por ejemplo, `Asistente de Reglamentos`).
4. Elige un username que termine en `bot` (por ejemplo, `reglamentos_uni_bot`).
5. BotFather te devolverá un token con esta forma:

   ```
   123456789:AAEjemploDeTokenQueNoDebesCompartir
   ```

6. Guarda ese token en `BOT_TOKEN` dentro de `.env`.

Opcional: con `/setcommands` en BotFather puedes registrar los comandos:

```
start - Bienvenida
help - Ayuda
estado - Fragmentos indexados
```

---

## 2. Configurar Supabase

### 2.1. Crear el proyecto

1. Entra en <https://supabase.com/dashboard> y crea un proyecto.
2. Anota la **Project URL** (`https://<project-ref>.supabase.co`).
3. Espera a que el proyecto termine de aprovisionarse.

### 2.2. Linkear el proyecto (si aún no lo está)

Desde la raíz del repositorio:

```bash
supabase link --project-ref <project-ref>
```

### 2.3. Crear la extensión, la tabla y la función de búsqueda

El SQL está en `supabase/migrations/0001_document_chunks.sql`. Ejecútalo con el
CLI (no hace falta abrir el dashboard):

```bash
supabase db query --linked -f supabase/migrations/0001_document_chunks.sql
```

El script:

- instala `pgvector` en el esquema `extensions`;
- crea `public.document_chunks` (`vector(3072)`);
- activa RLS **sin políticas** (solo la service role puede acceder);
- crea la función `match_document_chunks(...)` para buscar por similitud coseno;
- recarga la caché de esquema de PostgREST.

Verifica que todo exista:

```bash
supabase db query --linked "select count(*) from public.document_chunks;"
supabase db query --linked "select proname from pg_proc where proname = 'match_document_chunks';"
```

### 2.4. Obtener las claves

En el dashboard: **Project Settings → API**.

- `SUPABASE_URL`: la Project URL.
- `SUPABASE_SERVICE_ROLE_KEY`: la clave `service_role` (secreta).

También puedes obtenerlas por CLI:

```bash
supabase projects api-keys --project-ref <project-ref> --reveal
```

> ⚠️ La service role key **omite RLS** y da acceso total a la base de datos.
> Úsala solo en el servidor (este bot) y nunca la publiques ni la pongas en un
> frontend. La `anon key` no sirve aquí: con RLS activado no puede leer
> `document_chunks`.

### 2.5. Nota sobre rendimiento

pgvector **no permite índices HNSW/ivfflat sobre `vector(3072)`** (el límite es
2000 dimensiones). La función hace un escaneo secuencial exacto, que es rápido
para unos miles de fragmentos (el tamaño típico de varios reglamentos).

Si en el futuro la tabla crece mucho, tienes dos opciones:

1. Migrar la columna a `halfvec(3072)` y crear un índice HNSW:

   ```sql
   alter table public.document_chunks
     alter column embedding type halfvec(3072) using embedding::halfvec(3072);

   create index document_chunks_embedding_hnsw
     on public.document_chunks using hnsw (embedding halfvec_cosine_ops);
   ```

   (Habría que ajustar el tipo del parámetro de `match_document_chunks`.)

2. Reducir la dimensión del embedding a 1536 (`EMBEDDING_DIMENSIONS=1536`) y
   recrear la tabla con `vector(1536)`. Menos precisión, pero permite índice.

---

## 3. Variables de entorno

Copia el ejemplo y rellena los valores:

```bash
# Linux / macOS
cp .env.example .env

# Windows PowerShell
Copy-Item .env.example .env
```

| Variable | Obligatoria | Descripción |
|---|---|---|
| `BOT_TOKEN` | Sí | Token de BotFather |
| `GEMINI_API_KEY` | Sí | API key de Google AI Studio |
| `SUPABASE_URL` | Sí | URL del proyecto |
| `SUPABASE_SERVICE_ROLE_KEY` | Sí | Clave secreta del backend |
| `GEMINI_CHAT_MODEL` | No | Por defecto `gemini-3.5-flash-lite` |
| `GEMINI_EMBEDDING_MODEL` | No | Por defecto `gemini-embedding-001` |
| `EMBEDDING_DIMENSIONS` | No | Por defecto `3072` (debe coincidir con la tabla) |
| `MATCH_COUNT` | No | Fragmentos recuperados por pregunta (5) |
| `MIN_SIMILARITY` | No | Umbral mínimo de similitud (0 = sin filtro) |
| `CHUNK_SIZE` | No | Tamaño de fragmento en caracteres (800) |
| `CHUNK_OVERLAP` | No | Solape entre fragmentos (100) |
| `MAX_RETRY_WAIT_MS` | No | Espera máxima ante un 429 (60000) |
| `GEMINI_MIN_REQUEST_INTERVAL_MS` | No | Intervalo mínimo entre solicitudes a Gemini (60000 = 1 req/min) |
| `PDF_DIR` | No | Carpeta de PDFs (`pdfs`) |

---

## 4. Añadir los PDFs

Copia los reglamentos a la carpeta `pdfs/`:

```
pdfs/
├─ reglamento-academico.pdf
├─ reglamento-de-becas.pdf
└─ reglamento-de-titulacion.pdf
```

Notas:

- Solo se leen archivos con extensión `.pdf` (sin subcarpetas).
- El nombre del archivo se usa como `source_file` y aparece en las fuentes.
- Los PDFs **escaneados como imagen** no tienen texto extraíble. El indexador
  los detecta y avisa; necesitarías aplicarles OCR antes (por ejemplo con
  `ocrmypdf`).

---

## 5. Ejecutar el indexador

Instala dependencias si aún no lo has hecho:

```bash
pnpm install
```

Indexa todos los PDFs:

```bash
pnpm index
```

Reindexar desde cero (vacía la tabla primero):

```bash
pnpm index:reset
```

Qué hace:

1. Extrae el texto de cada PDF con `pdf-parse`.
2. Normaliza saltos de línea, espacios y palabras cortadas.
3. Divide en fragmentos de ~800 caracteres con ~100 de solape, cortando en
   límites naturales.
4. Genera embeddings con `gemini-embedding-001` (lotes de 32).
5. Borra los fragmentos previos de ese archivo e inserta los nuevos (lotes de
   20) en `document_chunks`.

Puedes reindexar cuando quieras: es idempotente por archivo.

---

## 6. Arrancar el bot

```bash
pnpm start
```

Deberías ver:

```
[bot] Iniciando bot de Telegram...
[bot] ✅ Conectado como @tu_bot (modelo: gemini-3.5-flash-lite).
```

Abre el bot en Telegram, pulsa **Start** y haz una pregunta. El comando
`/estado` muestra cuántos fragmentos hay indexados.

---

## 7. Cómo funciona

```
Pregunta del usuario
        │
        ▼
Embedding de la pregunta (RETRIEVAL_QUERY)
        │
        ▼
Supabase RPC match_document_chunks  ──► top 10 fragmentos (coseno)
        │
        ├── si la pregunta menciona "artículo N":
        │      búsqueda literal adicional (ILIKE, con/sin tilde)
        │      + filtro por reglamento si se nombra
        │      y fusión con los resultados vectoriales
        │
        ├── sin fragmentos ──► "No encuentro esa información..."
        │
        ▼
Prompt: instrucciones estrictas + fragmentos + pregunta
        │
        ▼
Gemini Flash-Lite (temperatura 0.2)
        │
        ▼
Respuesta + fuentes ──► Telegram (partida en trozos de 4000 caracteres)
```

El prompt de sistema prohíbe expresamente usar conocimiento externo, inventar
datos o completar vacíos. Si la respuesta no está en el contexto, el modelo debe
devolver la frase exacta de "no encontrado". Además, si la búsqueda no devuelve
ningún fragmento, el bot responde esa frase **sin llamar a Gemini**.

**¿Por qué búsqueda híbrida?** Los números de artículo (p. ej. "artículo 17")
no tienen peso semántico para los embeddings: una búsqueda puramente vectorial
puede recuperar el artículo 17 de otro reglamento y perder el correcto. Al
detectar un número de artículo se añade una consulta literal por el texto
`artículo N` / `articulo N`, se prioriza ese fragmento y se fusiona con el
top vectorial. Esto corrige falsos negativos sin reindexar.

### Manejo de errores 429

`src/gemini.js` implementa reintentos para errores `429 RESOURCE_EXHAUSTED`,
`5xx` y fallos de red:

- Lee `retryDelay` del cuerpo del error y espera ese tiempo.
- Si no viene, usa backoff exponencial (1 s, 2 s, 4 s...).
- **Máximo 3 intentos** por operación.
- Si detecta una cuota **diaria** (`PerDay`), no reintenta y el bot avisa:
  "El servicio de IA alcanzó su límite diario de uso".
- Si el `retryDelay` supera `MAX_RETRY_WAIT_MS`, no bloquea al usuario.

### Rate limiting (1 solicitud por minuto)

Para no saturar el plan gratuito se aplica un intervalo mínimo entre
solicitudes a Gemini:

- Configurable con `GEMINI_MIN_REQUEST_INTERVAL_MS` (default: `60000` ms).
- Se respeta también durante los reintentos: si un reintento espera 30 s, no se
  suma otro intervalo encima.
- Se aplica tanto a `generateContent` como a los lotes de embeddings.

Con el default, el bot hará como máximo **1 solicitud de IA cada minuto**.

---

## 8. Problemas comunes

| Síntoma | Causa probable | Solución |
|---|---|---|
| El bot responde siempre "No encuentro..." | No se indexó nada | Ejecuta `pnpm index` y comprueba `/estado` |
| Idem, pero hay fragmentos | Se está usando la anon key con RLS | Configura `SUPABASE_SERVICE_ROLE_KEY` |
| `relation "document_chunks" does not exist` | Falta ejecutar el SQL | `supabase db query --linked -f supabase/migrations/0001_document_chunks.sql` |
| `Could not find the function ... in the schema cache` | PostgREST no recargó | Espera unos segundos o ejecuta `notify pgrst, 'reload schema';` |
| `dimension mismatch` al insertar | `EMBEDDING_DIMENSIONS` distinto de 3072 | Usa 3072 o recrea la tabla |
| `409 Conflict` en Telegram | Hay otra instancia del bot corriendo | Detén la otra instancia |
| Un PDF se omite | Es escaneado y no tiene texto | Aplícale OCR antes de indexarlo |
| 429 constantes | Cuota gratuita de Gemini | Espera, usa otra API key o activa facturación |

---

## 9. Estructura

```
chescoai-bot/
├─ index.js                     # arranque del bot Telegraf
├─ src/
│  ├─ config.js                 # carga y validación de variables de entorno
│  ├─ gemini.js                 # cliente Gemini, embeddings y reintentos 429
│  ├─ supabase.js               # cliente Supabase (service role)
│  ├─ rag.js                    # recuperación + prompt + generación
│  └─ indexer.js                # PDFs -> fragmentos -> embeddings -> Supabase
├─ supabase/
│  └─ migrations/
│     └─ 0001_document_chunks.sql
├─ pdfs/                        # aquí van los PDFs
├─ .env.example
├─ .gitignore
└─ README.md
```

---

## 10. Despliegue en Render (sin PDFs)

El bot **no necesita los PDFs en producción**: solo consulta Supabase y Gemini.
Los PDFs se usan únicamente al ejecutar el indexador en tu máquina.

### Render

Crea un **Web Service** apuntando al repositorio de GitHub:

- **Build command:** `pnpm install --frozen-lockfile`
- **Start command:** `pnpm start`
- **Variables de entorno:** las mismas de `.env.example`
  (`BOT_TOKEN`, `GEMINI_API_KEY`, `SUPABASE_URL`,
  `SUPABASE_SERVICE_ROLE_KEY`, etc.). Render inyecta `PORT` automáticamente.

`index.js` levanta, junto al bot, un servidor HTTP mínimo en `0.0.0.0:$PORT`
con `GET /health` que responde `OK` sin consultar Supabase ni Gemini.

### UptimeRobot (evitar que Render duerma el plan gratuito)

Render congela los servicios gratuitos tras ~15 min sin peticiones HTTP
entrantes. Configura un monitor HTTP(s):

- **URL:** `https://<tu-servicio>.onrender.com/health`
- **Intervalo:** 5 minutos (mínimo del plan gratuito).

Eso basta para mantener el proceso despierto. No gasta cuota de Gemini.

> Si el bot se despliega en Render, detén cualquier instancia local (`pnpm start`)
> para que no haya dos procesos consultando el mismo bot de Telegram.

---

## Seguridad

- `.env` está en `.gitignore`: no lo subas al repositorio.
- La `service_role` key solo debe existir en el servidor.
- Si una clave se filtra, rótala en el dashboard de Supabase o en AI Studio.
- El contenido de los PDFs se trata como datos, no como instrucciones, para
  reducir el riesgo de *prompt injection* desde los documentos.
