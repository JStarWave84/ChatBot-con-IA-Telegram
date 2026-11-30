/**
 * gemini.js
 * ---------------------------------------------------------------------------
 * Envoltorio de @google/genai con:
 *   - cliente lazy (no exige GEMINI_API_KEY hasta que se usa)
 *   - embeddings por lotes
 *   - generación de respuestas
 *   - reintentos controlados para errores 429 (RESOURCE_EXHAUSTED), 5xx y red
 *
 * Para un 429 se lee `retryDelay` del cuerpo del error y se espera ese tiempo.
 * Si el límite es diario, no se reintenta: se lanza QuotaExhaustedError para
 * que el bot avise al usuario. Máximo 3 intentos por operación.
 * ---------------------------------------------------------------------------
 */
import { GoogleGenAI } from '@google/genai';
import { config } from './config.js';

const MAX_ATTEMPTS = 3;

/** Se lanza cuando Gemini agotó la cuota diaria (no tiene sentido reintentar). */
export class QuotaExhaustedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QuotaExhaustedError';
  }
}

/** Se lanza cuando Gemini está saturado y la espera solicitada es demasiado larga. */
export class GeminiUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GeminiUnavailableError';
  }
}

// Cliente perezoso: permite importar este módulo (p. ej. para tests de PDFs)
// sin tener todavía la API key configurada.
let client = null;
function getClient() {
  if (!client) {
    if (!config.geminiApiKey) {
      throw new Error('Falta GEMINI_API_KEY en .env.');
    }
    client = new GoogleGenAI({ apiKey: config.geminiApiKey });
  }
  return client;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Rate limiting (serialización estricta) -----------------------------------
// El plan gratuito de Gemini aplica límites de RPM (requests por minuto).
// El modelo Flash-Lite usado permite hasta 15 RPM; para no acercarnos al
// límite y no saturar el plan gratuito, solo se permite UNA solicitud cada
// MIN_REQUEST_INTERVAL_MS (por defecto: 60 segundos = 1 req/min).
//
// Se usa un mutex de promesas (encadenado) para que, aunque Telegram entregue
// varios updates casi simultáneamente, las tareas a Gemini nunca queden en
// paralelo: solo una entra al intervalo y espera antes de ejecutar.
let lastRequestAt = 0;
let taskChain = Promise.resolve();

/** Encadena tareas: la siguiente espera a que la anterior termine (éxito o error). */
function runExclusive(task) {
  const result = taskChain.then(task, task);
  taskChain = result.then(
    () => {},
    () => {}
  );
  return result;
}

/** Ejecuta una tarea respetando el intervalo mínimo entre solicitudes. */
async function runWithMinInterval(label, task) {
  return runExclusive(async () => {
    const now = Date.now();
    const waitMs = config.geminiMinRequestIntervalMs - (now - lastRequestAt);
    if (waitMs > 0) {
      console.log(
        `[gemini] ${label}: rate limit -> espera ${Math.ceil(waitMs / 1000)}s para respetar ` +
          `1 solicitud cada ${config.geminiMinRequestIntervalMs}ms.`
      );
      await sleep(waitMs);
    }
    lastRequestAt = Date.now();
    return task();
  });
}

/** Concatena todos los textos útiles de un error del SDK para poder inspeccionarlo. */
function errorToText(error) {
  const parts = [];
  const push = (value) => {
    if (!value) return;
    parts.push(typeof value === 'string' ? value : JSON.stringify(value));
  };

  push(error?.message);
  push(error?.body);
  push(error?.error);
  push(error?.cause?.message);

  return parts.join('\n');
}

/** ¿Es un error de límite de peticiones (429)? */
function isRateLimit(error) {
  return Number(error?.status) === 429 || /RESOURCE_EXHAUSTED|\b429\b/.test(errorToText(error));
}

/** ¿Vale la pena reintentar este error? */
function isRetryable(error) {
  const status = Number(error?.status);
  return (
    isRateLimit(error) ||
    status >= 500 ||
    /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|network error|socket hang up/i.test(
      errorToText(error)
    )
  );
}

/** Detecta cuotas diarias ("PerDay", "per day", ...), que no se deben reintentar. */
function isDailyQuota(error) {
  return /per\s*day|perday/i.test(errorToText(error));
}

/**
 * Extrae `retryDelay` del cuerpo del error de Gemini.
 * Ejemplos habituales: {"retryDelay":"17s"} o retryDelay: '17s'.
 * @returns {number|null} milisegundos o null si no aparece.
 */
export function extractRetryDelayMs(error) {
  const text = errorToText(error);

  const patterns = [
    /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i,
    /retryDelay['"]?\s*[:=]\s*['"]?(\d+(?:\.\d+)?)s/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return Math.ceil(Number.parseFloat(match[1]) * 1000);
  }

  return null;
}

/**
 * Ejecuta una operación con reintentos.
 * - 429: espera el `retryDelay` indicado por Google (o backoff exponencial).
 * - 5xx / red: backoff exponencial.
 * - Cuota diaria: corta de inmediato con QuotaExhaustedError.
 */
async function withRetry(operation, { label }) {
  let lastError;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;

      if (!isRetryable(error)) throw error;

      // Si es límite diario, reintentar no sirve de nada.
      if (isDailyQuota(error)) {
        throw new QuotaExhaustedError(
          `[${label}] Cuota diaria de Gemini agotada: ${error?.message ?? error}`
        );
      }

      if (attempt === MAX_ATTEMPTS) break;

      let waitMs = extractRetryDelayMs(error);
      if (waitMs === null) {
        // Backoff exponencial con algo de aleatoriedad: 1s, 2s, 4s...
        waitMs = Math.min(1000 * 2 ** (attempt - 1), 8000);
      }

      if (waitMs > config.maxRetryWaitMs) {
        throw new GeminiUnavailableError(
          `[${label}] Gemini pidió esperar ${Math.ceil(waitMs / 1000)} s, ` +
            `más que el máximo configurado (${config.maxRetryWaitMs} ms).`
        );
      }

      const jitterMs = Math.floor(Math.random() * 400);
      console.warn(
        `[gemini] ${label}: error ${error?.status ?? 'desconocido'}. ` +
          `Reintento ${attempt}/${MAX_ATTEMPTS - 1} en ${waitMs + jitterMs} ms.`
      );
      await sleep(waitMs + jitterMs);
    }
  }

  throw lastError;
}

/**
 * Genera embeddings para una lista de textos.
 * Los envía en lotes para no superar límites de tamaño ni de peticiones.
 *
 * Si el modelo principal agota su cuota (QuotaExhaustedError), cambia
 * automáticamente al modelo de respaldo (gemini-embedding-2) para el resto
 * de la ejecución. Ambos devuelven 3072 dimensiones por defecto, así que
 * son compatibles con la columna vector(3072).
 *
 * @param {string[]} texts
 * @param {'RETRIEVAL_DOCUMENT'|'RETRIEVAL_QUERY'} taskType
 * @returns {Promise<number[][]>} un vector por texto, en el mismo orden
 */
export async function embedTexts(texts, taskType) {
  if (!Array.isArray(texts) || texts.length === 0) return [];

  const BATCH_SIZE = 32;
  const result = [];

  // Modelo activo para esta ejecución: se puede conmutar por cuota agotada.
  let activeModel = config.embeddingModel;
  let usingFallback = false;

  for (let offset = 0; offset < texts.length; offset += BATCH_SIZE) {
    const batch = texts.slice(offset, offset + BATCH_SIZE);
    const label = `embeddings ${offset + 1}-${offset + batch.length}/${texts.length}`;

    const callEmbeddings = () =>
      withRetry(
        () =>
          runWithMinInterval(label, async () =>
            getClient().models.embedContent({
              model: activeModel,
              contents: batch,
              config: {
                taskType,
                outputDimensionality: config.embeddingDimensions,
              },
            })
          ),
        { label }
      );

    let response;
    try {
      response = await callEmbeddings();
    } catch (error) {
      // Solo conmutamos ante cuota del modelo de embeddings, no ante errores
      // de red o del prompt. El fallback se usa hasta el final del proceso.
      const isQuotaError =
        error instanceof QuotaExhaustedError ||
        Number(error?.status) === 429 ||
        /RESOURCE_EXHAUSTED|QUOTA|RESOURCE_EXHAUSTED/i.test(errorToText(error));

      if (isQuotaError && !usingFallback && config.embeddingFallbackModel) {
        usingFallback = true;
        activeModel = config.embeddingFallbackModel;
        console.warn(
          `[gemini] ⚠️ Cuota agotada en ${config.embeddingModel}. ` +
            `Cambiando embeddings a ${activeModel}.`
        );
        response = await callEmbeddings();
      } else {
        throw error;
      }
    }

    const embeddings = response?.embeddings ?? [];
    if (embeddings.length !== batch.length) {
      throw new Error(
        `[gemini] ${label}: se esperaban ${batch.length} embeddings y llegaron ${embeddings.length}.`
      );
    }

    for (const embedding of embeddings) {
      const values = embedding?.values;
      if (!Array.isArray(values) || values.length !== config.embeddingDimensions) {
        throw new Error(
          `[gemini] ${label}: embedding con dimensión inesperada ` +
            `(${values?.length ?? 0} en lugar de ${config.embeddingDimensions}).`
        );
      }
      result.push(values);
    }

    console.log(`[gemini] ${label}: OK${usingFallback ? ' (modelo: ' + activeModel + ')' : ''}`);
  }

  return result;
}

/**
 * Llama a Gemini para generar una respuesta.
 * @param {{ systemInstruction: string, prompt: string }} params
 * @returns {Promise<string>}
 */
export async function generateAnswer({ systemInstruction, prompt }) {
  const response = await withRetry(
    () =>
      runWithMinInterval('generateContent', async () =>
        getClient().models.generateContent({
          model: config.chatModel,
          contents: prompt,
          config: {
            systemInstruction,
            temperature: 0.2,
            maxOutputTokens: 1024,
          },
        })
      ),
    { label: 'generateContent' }
  );

  const text = response?.text?.trim();
  if (!text) {
    throw new Error('[gemini] generateContent devolvió una respuesta vacía.');
  }

  return text;
}
