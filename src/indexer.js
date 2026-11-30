/**
 * indexer.js
 * ---------------------------------------------------------------------------
 * Script de indexación (se ejecuta cuando cambian los PDFs):
 *
 *   pnpm index          -> indexa todos los PDFs de ./pdfs
 *   pnpm index:reset    -> vacía la tabla y vuelve a indexar todo
 *
 * Flujo por archivo:
 *   PDF -> texto -> normalización -> fragmentos (800/100) -> embeddings -> Supabase
 *
 * Es idempotente por archivo: antes de insertar borra los fragmentos previos
 * de ese mismo `source_file`, así se puede reindexar sin duplicados.
 * ---------------------------------------------------------------------------
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFParse } from 'pdf-parse';
import { config } from './config.js';
import { supabase } from './supabase.js';
import { embedTexts } from './gemini.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PDF_DIR = path.resolve(PROJECT_ROOT, config.pdfDir);

const INSERT_BATCH_SIZE = 20; // ~20 vectores de 3072 dims por petición
const MIN_CHUNK_LENGTH = 50;
const RESET = process.argv.includes('--reset');

// Permite reindexar un solo PDF: pnpm index -- --file=NOMBRE.pdf
const fileArg = process.argv.find((arg) => arg.startsWith('--file='));
const ONLY_FILE = fileArg ? fileArg.slice('--file='.length).trim() : null;

/**
 * Normaliza el texto extraído del PDF:
 * - unifica saltos de línea
 * - elimina guiones blandos
 * - une palabras partidas al final de línea ("regla-\nmiento")
 * - colapsa espacios y líneas vacías repetidas
 */
export function normalizeText(raw) {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/^-- \d+ of \d+ --$/gm, '') // marcadores de página que añade pdf-parse
    .replace(/\u00ad/g, '') // guion blando invisible
    .replace(/-\n(?=[a-záéíóúüñ])/gi, '') // palabra cortada por salto de línea
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Divide el texto en fragmentos de ~`size` caracteres con `overlap` de solape.
 * Intenta cortar en un límite natural (párrafo > frase > línea > espacio)
 * para no partir palabras ni ideas a la mitad.
 */
export function chunkText(text, size = config.chunkSize, overlap = config.chunkOverlap) {
  if (!text) return [];
  if (text.length <= size) return text.trim() ? [text.trim()] : [];

  const chunks = [];
  let start = 0;

  while (start < text.length) {
    let end = Math.min(start + size, text.length);

    if (end < text.length) {
      // Busca el mejor punto de corte en el último ~40% del fragmento.
      const searchFrom = start + Math.floor(size * 0.6);
      const window = text.slice(searchFrom, end);

      const candidates = [
        window.lastIndexOf('\n\n'),
        window.lastIndexOf('. '),
        window.lastIndexOf('\n'),
        window.lastIndexOf(' '),
      ].filter((index) => index > 0);

      if (candidates.length > 0) {
        // El corte más tardío posible: fragmentos cercanos a `size` sin partir palabras.
        end = searchFrom + Math.max(...candidates) + 1;
      }
    }

    const chunk = text.slice(start, end).trim();
    if (chunk.length >= MIN_CHUNK_LENGTH) chunks.push(chunk);

    if (end >= text.length) break;

    // Solape con el fragmento anterior, garantizando avance.
    start = Math.max(end - overlap, start + 1);
  }

  return chunks;
}

/** Extrae el texto de un PDF con pdf-parse v2. */
export async function extractPdf(filePath) {
  const buffer = await readFile(filePath);
  const parser = new PDFParse({ data: buffer });

  try {
    const result = await parser.getText();
    return result?.text ?? '';
  } finally {
    // Libera los recursos de pdf.js aunque getText falle.
    await parser.destroy().catch(() => {});
  }
}

/** Traduce errores típicos de Supabase a mensajes accionables. */
function explainSupabaseError(error) {
  if (error?.code === '42P01') {
    return 'La tabla document_chunks no existe. Ejecuta primero el SQL de supabase/migrations/0001_document_chunks.sql.';
  }
  if (error?.code === 'PGRST205' || /schema cache/i.test(error?.message ?? '')) {
    return 'PostgREST no encuentra la tabla. Espera unos segundos o ejecuta: notify pgrst, \'reload schema\';';
  }
  return error?.message ?? String(error);
}

/** Vacía la tabla completa (solo con --reset). */
async function resetTable() {
  console.log('[indexer] 🗑️  --reset: vaciando document_chunks...');
  const { error } = await supabase.from('document_chunks').delete().gt('id', 0);
  if (error) {
    throw new Error(`No se pudo vaciar la tabla: ${explainSupabaseError(error)}`);
  }
  console.log('[indexer] Tabla vaciada.');
}

/** Indexa un único PDF. */
async function indexFile(fileName) {
  const filePath = path.join(PDF_DIR, fileName);
  console.log(`\n[indexer] 📄 ${fileName}: extrayendo texto...`);

  const rawText = await extractPdf(filePath);
  const text = normalizeText(rawText);

  if (text.length < 100) {
    console.warn(
      `[indexer] ⚠️  ${fileName}: no se extrajo texto suficiente ` +
        `(${text.length} caracteres). ¿Es un PDF escaneado sin OCR? Se omite.`
    );
    return { file: fileName, chunks: 0, skipped: true };
  }

  const chunks = chunkText(text);
  console.log(
    `[indexer] ${fileName}: ${text.length} caracteres -> ${chunks.length} fragmentos.`
  );

  if (chunks.length === 0) {
    return { file: fileName, chunks: 0, skipped: true };
  }

  console.log(`[indexer] ${fileName}: generando embeddings...`);
  const embeddings = await embedTexts(chunks, 'RETRIEVAL_DOCUMENT');

  // Borra los fragmentos anteriores de ESTE archivo (reindexación limpia).
  const { error: deleteError } = await supabase
    .from('document_chunks')
    .delete()
    .eq('source_file', fileName);

  if (deleteError) {
    throw new Error(
      `No se pudieron borrar los fragmentos previos de ${fileName}: ${explainSupabaseError(deleteError)}`
    );
  }

  for (let offset = 0; offset < chunks.length; offset += INSERT_BATCH_SIZE) {
    const rows = chunks.slice(offset, offset + INSERT_BATCH_SIZE).map((content, index) => ({
      content,
      embedding: embeddings[offset + index],
      source_file: fileName,
      chunk_index: offset + index,
    }));

    const { error: insertError } = await supabase.from('document_chunks').insert(rows);
    if (insertError) {
      throw new Error(
        `No se pudieron insertar los fragmentos de ${fileName}: ${explainSupabaseError(insertError)}`
      );
    }

    const inserted = Math.min(offset + INSERT_BATCH_SIZE, chunks.length);
    console.log(`[indexer] ${fileName}: insertados ${inserted}/${chunks.length}.`);
  }

  return { file: fileName, chunks: chunks.length, skipped: false };
}

async function main() {
  console.log('[indexer] Iniciando indexación de reglamentos.');
  console.log(`[indexer] Carpeta de PDFs: ${PDF_DIR}`);
  console.log(
    `[indexer] Configuración: ${config.chunkSize} caracteres, ` +
      `${config.chunkOverlap} de solape, ${config.embeddingDimensions} dimensiones.`
  );

  if (config.embeddingDimensions !== 3072) {
    throw new Error(
      `EMBEDDING_DIMENSIONS=${config.embeddingDimensions} no coincide con la columna ` +
        'vector(3072) de la tabla. Usa 3072 o cambia el esquema y la función RPC.'
    );
  }

  if (RESET) await resetTable();

  let files;
  try {
    files = (await readdir(PDF_DIR))
      .filter((name) => name.toLowerCase().endsWith('.pdf'))
      .sort();
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(
        `No existe la carpeta ${PDF_DIR}. Créala y coloca dentro los PDFs de los reglamentos.`
      );
    }
    throw error;
  }

  // Si se pidió un archivo concreto, se filtra la lista.
  if (ONLY_FILE) {
    const existe = files.includes(ONLY_FILE);
    if (!existe) {
      throw new Error(
        `No se encontró el archivo "${ONLY_FILE}" en ${PDF_DIR}. ` +
          `Archivos disponibles: ${files.join(', ') || '(ninguno)'}.`
      );
    }
    files = [ONLY_FILE];
    console.log(`[indexer] Modo archivo único: solo se indexará ${ONLY_FILE}.`);
  }

  if (files.length === 0) {
    console.warn('[indexer] ⚠️  No hay archivos .pdf en la carpeta. Nada que indexar.');
    return;
  }

  console.log(`[indexer] ${files.length} PDF(s) a procesar.`);

  const results = [];
  for (const file of files) {
    try {
      results.push(await indexFile(file));
    } catch (error) {
      console.error(`[indexer] ❌ Error indexando ${file}:`, error.message ?? error);
      results.push({ file, chunks: 0, skipped: true, failed: true });
    }
  }

  console.log('\n[indexer] ===== Resumen =====');
  for (const result of results) {
    const state = result.failed ? 'ERROR' : result.skipped ? 'OMITIDO' : 'OK';
    console.log(`[indexer] ${state.padEnd(8)} ${result.file} (${result.chunks} fragmentos)`);
  }

  const totalChunks = results.reduce((sum, result) => sum + result.chunks, 0);
  const failures = results.filter((result) => result.failed).length;
  console.log(`[indexer] Total indexado: ${totalChunks} fragmentos.`);
  console.log(`[indexer] Archivos con error: ${failures}.`);
  console.log('[indexer] ✅ Proceso terminado.');
}

// Solo ejecuta main() si se llama directamente (permite importar helpers en tests).
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((error) => {
    console.error('\n[indexer] ❌ Falló la indexación:', error.message ?? error);
    process.exitCode = 1;
  });
}
