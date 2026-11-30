/**
 * config.js
 * ---------------------------------------------------------------------------
 * Carga las variables de entorno desde .env y las valida una sola vez.
 * Si falta algo crítico, el proceso termina con un mensaje claro en lugar de
 * fallar más tarde con un error confuso.
 * ---------------------------------------------------------------------------
 */
import 'dotenv/config';

/** Muestra un error de configuración y detiene el proceso. */
function fail(message) {
  console.error(`\n[config] ❌ ${message}\n`);
  process.exit(1);
}

/** Devuelve una variable obligatoria o termina el proceso. */
export function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    fail(`Falta la variable de entorno ${name}. Copia .env.example a .env y complétala.`);
  }
  return value;
}

/** Lee una variable numérica opcional, con valor por defecto. */
export function optionalNumber(name, fallback) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;

  const value = Number(raw);
  if (!Number.isFinite(value)) {
    fail(`La variable ${name} debe ser numérica (valor recibido: "${raw}").`);
  }
  return value;
}

// --- Supabase ---------------------------------------------------------------
// El bot corre en el servidor, así que debe usar la service role key:
// con RLS activado, la anon key no puede leer document_chunks.
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
const anonKey = process.env.SUPABASE_ANON_KEY?.trim();
const supabaseKey = serviceRoleKey || anonKey;

if (!supabaseKey) {
  fail('Falta SUPABASE_SERVICE_ROLE_KEY (recomendado) o SUPABASE_ANON_KEY en .env.');
}

const chunkSize = optionalNumber('CHUNK_SIZE', 800);
const chunkOverlap = optionalNumber('CHUNK_OVERLAP', 100);

if (chunkOverlap >= chunkSize) {
  fail('CHUNK_OVERLAP debe ser menor que CHUNK_SIZE.');
}

export const config = {
  // --- Supabase ---
  supabaseUrl: requireEnv('SUPABASE_URL'),
  supabaseKey,
  usingServiceRole: Boolean(serviceRoleKey),

  // --- Gemini ---
  // Se valida al arrancar el bot con assertGeminiKey() para permitir
  // tareas que no usan IA (por ejemplo, probar la extracción de PDFs).
  geminiApiKey: process.env.GEMINI_API_KEY?.trim() ?? '',
  chatModel: process.env.GEMINI_CHAT_MODEL?.trim() || 'gemini-3.5-flash-lite',
  embeddingModel: process.env.GEMINI_EMBEDDING_MODEL?.trim() || 'gemini-embedding-001',
  // Si el modelo principal agota su cuota, se usa este para los embeddings.
  embeddingFallbackModel:
    process.env.GEMINI_EMBEDDING_FALLBACK_MODEL?.trim() || 'gemini-embedding-2',
  embeddingDimensions: optionalNumber('EMBEDDING_DIMENSIONS', 3072),

  // --- RAG ---
  // Se subió a 10 para que preguntas similares al Art. 71 de elecciones
  // estén dentro del margen. Con la limitación de RPM activa solo se harán
  // solicitudes cada minuto.
  matchCount: optionalNumber('MATCH_COUNT', 10),
  minSimilarity: optionalNumber('MIN_SIMILARITY', 0),

  // --- Reintentos de Gemini ---
  maxRetryWaitMs: optionalNumber('MAX_RETRY_WAIT_MS', 60_000),

  // --- Rate limiting de Gemini ---
  // El plan gratuito tiene límites de RPM; se aplica mínimo intervalo entre
  // solicitudes para no saturar.
  geminiMinRequestIntervalMs: optionalNumber('GEMINI_MIN_REQUEST_INTERVAL_MS', 60_000),

  // --- Indexación ---
  chunkSize,
  chunkOverlap,
  pdfDir: process.env.PDF_DIR?.trim() || 'pdfs',
};

/** Falla con un mensaje claro si no hay API key de Gemini. */
export function assertGeminiKey() {
  if (!config.geminiApiKey) {
    fail('Falta GEMINI_API_KEY en .env. Consíguela en https://aistudio.google.com/apikey');
  }
}
