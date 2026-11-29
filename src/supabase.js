/**
 * supabase.js
 * ---------------------------------------------------------------------------
 * Cliente único de Supabase para todo el backend (bot e indexador).
 * Usa la service role key, que omite RLS. NUNCA debe usarse en un cliente
 * que se distribuya al navegador o a terceros.
 * ---------------------------------------------------------------------------
 */
import { createClient } from '@supabase/supabase-js';
import { config } from './config.js';

if (!config.usingServiceRole) {
  console.warn(
    '[supabase] ⚠️  Estás usando SUPABASE_ANON_KEY. Con RLS activado el bot no ' +
      'podrá leer document_chunks y responderá siempre "No encuentro...". ' +
      'Configura SUPABASE_SERVICE_ROLE_KEY.'
  );
}

export const supabase = createClient(config.supabaseUrl, config.supabaseKey, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
});
