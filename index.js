/**
 * index.js
 * ---------------------------------------------------------------------------
 * Punto de entrada del bot de Telegram (Telegraf).
 *
 * Comandos:
 *   /start  -> bienvenida
 *   /help   -> ayuda
 *   /estado -> cuántos fragmentos hay indexados
 *
 * Cualquier otro mensaje de texto se trata como una pregunta sobre los
 * reglamentos y se responde con el pipeline RAG de src/rag.js.
 * ---------------------------------------------------------------------------
 */
import http from 'node:http';
import { Telegraf } from 'telegraf';
import { config, requireEnv, assertGeminiKey } from './src/config.js';
import { supabase } from './src/supabase.js';
import { answerQuestion, NO_INFO_MESSAGE } from './src/rag.js';
import { QuotaExhaustedError, GeminiUnavailableError } from './src/gemini.js';

const botToken = requireEnv('BOT_TOKEN');
assertGeminiKey();

const bot = new Telegraf(botToken);

// Telegram limita los mensajes a 4096 caracteres; dejamos margen.
const MAX_MESSAGE_LENGTH = 4000;

const WELCOME = `👋 ¡Hola! Soy Chesco, el asistente de normativa de la universidad.

Fui creado por José Graterol, presidente del Centro de Estudiantes (2026-2028), para ayudarte a consultar los reglamentos oficiales.

Puedes preguntarme por admisiones, matrícula, evaluaciones, titulación, becas, servicio comunitario y más.

⚠️ Solo respondo con información de los reglamentos indexados. Si algo no aparece en ellos, te lo diré explícitamente.`;

const HELP = `ℹ️ Soy Chesco. Así puedes usarme:

• Envía una pregunta en texto, por ejemplo:
  "¿Cuál es el plazo para solicitar una revisión de nota?"

• Respondo únicamente con lo que aparece en los reglamentos cargados.

• Si la información no está en los reglamentos, responderé:
  "${NO_INFO_MESSAGE}"

Comandos disponibles:
/start  - Bienvenida
/help   - Esta ayuda
/estado - Fragmentos indexados actualmente`;

/**
 * Parte un texto largo en trozos que Telegram acepte, intentando no cortar
 * palabras ni líneas a la mitad.
 */
function splitMessage(text, limit = MAX_MESSAGE_LENGTH) {
  const parts = [];
  let rest = text.trim();

  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
    if (cut <= 0) cut = limit;

    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }

  if (rest) parts.push(rest);
  return parts;
}

/** Traduce errores técnicos a un mensaje útil para el usuario de Telegram. */
function toUserMessage(error) {
  if (error instanceof QuotaExhaustedError) {
    return (
      '⚠️ El servicio de IA alcanzó su límite diario de uso.\n' +
      'Intenta de nuevo más tarde o contacta al administrador del bot.'
    );
  }

  if (error instanceof GeminiUnavailableError || Number(error?.status) === 429) {
    return (
      '⚠️ El servicio de IA está saturado en este momento.\n' +
      'Espera un minuto y vuelve a intentarlo.'
    );
  }

  return '❌ Ocurrió un error procesando tu pregunta. Intenta de nuevo en unos segundos.';
}

/** Indica "escribiendo..." mientras se procesa (Telegram lo borra a los ~5 s). */
function startTyping(ctx) {
  const send = () => ctx.sendChatAction('typing').catch(() => {});
  send();
  const interval = setInterval(send, 4000);
  return () => clearInterval(interval);
}

bot.start((ctx) => ctx.reply(WELCOME));

bot.help((ctx) => ctx.reply(HELP));

bot.command('estado', async (ctx) => {
  try {
    const { count, error } = await supabase
      .from('document_chunks')
      .select('id', { count: 'exact', head: true });

    if (error) throw new Error(error.message);

    await ctx.reply(`📚 Fragmentos indexados: ${count ?? 0}`);
  } catch (error) {
    console.error('[bot] Error en /estado:', error);
    await ctx.reply('❌ No pude consultar la base de datos. Revisa los logs del servidor.');
  }
});

bot.on('text', async (ctx) => {
  const question = ctx.message.text.trim();

  // Los comandos desconocidos no se tratan como preguntas.
  if (!question || question.startsWith('/')) return;

  const stopTyping = startTyping(ctx);
  const startedAt = Date.now();
  let statusMessageId;

  try {
    // Mensaje de estado para la espera de la consulta RAG (indicador de carga).
    const statusMessage = await ctx.reply('🔎 Buscando en los reglamentos...');
    statusMessageId = statusMessage.message_id;

    const { answer } = await answerQuestion(question);

    // El prompt exige citar el archivo dentro de la propia respuesta, así que
    // no añadimos un pie de fuentes duplicado.
    const isNotFound = answer.trim() === NO_INFO_MESSAGE;
    const finalText = answer;

    for (const part of splitMessage(finalText)) {
      await ctx.reply(part, {
        reply_to_message_id: ctx.message.message_id,
        link_preview_options: { is_disabled: true },
      });
    }

    const user = ctx.from?.username ? `@${ctx.from.username}` : String(ctx.from?.id ?? '?');
    console.log(
      `[bot] ${user} | ${question.slice(0, 80)} | ` +
        `${isNotFound ? 'sin respuesta' : 'respondido'} | ${Date.now() - startedAt} ms`
    );
  } catch (error) {
    console.error('[bot] Error respondiendo la pregunta:', error);
    await ctx
      .reply(toUserMessage(error), { reply_to_message_id: ctx.message.message_id })
      .catch((replyError) => console.error('[bot] No se pudo enviar el error:', replyError.message));
  } finally {
    stopTyping();
    // Elimina el mensaje de estado de carga una vez enviada la respuesta (o en error).
    if (statusMessageId) {
      await ctx.telegram.deleteMessage(ctx.chat.id, statusMessageId).catch(() => {});
    }
  }
});

// Cualquier otro tipo de mensaje (fotos, audios, stickers...).
bot.on('message', (ctx) => {
  if (ctx.message && 'text' in ctx.message) return; // ya gestionado arriba
  return ctx.reply('✍️ Por ahora solo puedo responder preguntas escritas en texto.');
});

// Captura global de errores del bot para que un fallo no tumbe el proceso.
bot.catch((error, ctx) => {
  console.error(`[bot] Error no controlado en ${ctx?.updateType ?? 'update'}:`, error);
});

// --- Servidor HTTP de salud (para Render + UptimeRobot) ----------------------
// Render congela los servicios gratuitos tras ~15 min sin peticiones entrantes.
// UptimeRobot llama a GET /health cada 5 min y mantiene el proceso despierto.
// Este endpoint NO toca Supabase ni Gemini: solo responde 200 al instante.
const PORT = Number(process.env.PORT) || 3000;

const healthServer = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('OK');
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

healthServer.listen(PORT, '0.0.0.0', () => {
  console.log(`[http] Servidor de salud escuchando en 0.0.0.0:${PORT} (/health).`);
});

console.log('[bot] Iniciando bot de Telegram...');

// getMe valida el token de inmediato. bot.launch() puede tardar en resolver
// porque el long polling espera la primera actualización, así que no lo
// bloqueamos para poder confirmar el arranque en el log.
try {
  const botInfo = await bot.telegram.getMe();
  console.log(`[bot] ✅ Conectado como @${botInfo.username} (modelo: ${config.chatModel}).`);

  bot.launch({ dropPendingUpdates: true }).catch((error) => {
    console.error('[bot] ❌ Error en el polling de Telegram:', error.message ?? error);
    process.exit(1);
  });
} catch (error) {
  console.error('[bot] ❌ No se pudo conectar con Telegram:', error.message ?? error);
  process.exit(1);
}

// Apagado limpio (Ctrl+C / SIGTERM en producción).
function shutdown(signal) {
  bot.stop(signal);
  healthServer.close(() => process.exit(0));
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
