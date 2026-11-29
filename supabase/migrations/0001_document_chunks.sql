-- ============================================================================
-- 0001_document_chunks.sql
-- Esquema RAG para el bot de reglamentos (Supabase + pgvector).
--
-- Ejecutar con el CLI de Supabase:
--   supabase db query --linked -f supabase/migrations/0001_document_chunks.sql
--
-- El script es idempotente: se puede ejecutar varias veces sin romper nada.
-- ============================================================================

-- pgvector vive en el esquema `extensions` (convención de Supabase).
create extension if not exists vector with schema extensions;

-- ----------------------------------------------------------------------------
-- Tabla de fragmentos
-- ----------------------------------------------------------------------------
create table if not exists public.document_chunks (
  id          bigint generated always as identity primary key,
  content     text         not null,
  embedding   vector(3072) not null, -- gemini-embedding-001, 3072 dimensiones
  source_file text         not null,
  chunk_index integer      not null,
  created_at  timestamptz  not null default now(),
  constraint document_chunks_source_chunk_unique unique (source_file, chunk_index)
);

comment on table public.document_chunks is
  'Fragmentos de los reglamentos con su embedding (gemini-embedding-001, 3072 dims)';

comment on column public.document_chunks.source_file is
  'Nombre del PDF de origen (solo el nombre, sin ruta)';

-- RLS activado SIN políticas: solo la service_role (que omite RLS) puede
-- leer y escribir. El bot usa la service role key en el servidor.
alter table public.document_chunks enable row level security;

-- Búsqueda por archivo (reindexación y depuración).
create index if not exists document_chunks_source_file_idx
  on public.document_chunks (source_file);

-- NOTA sobre rendimiento:
-- pgvector no permite índices HNSW/ivfflat sobre vector(3072) (límite: 2000
-- dimensiones). La búsqueda es un escaneo secuencial exacto, suficiente para
-- miles de fragmentos. Si el volumen crece mucho, migrar la columna a
-- halfvec(3072) y crear un índice HNSW (ver README).

-- ----------------------------------------------------------------------------
-- Búsqueda por similitud coseno (top-N)
-- ----------------------------------------------------------------------------
create or replace function public.match_document_chunks(
  query_embedding vector(3072),
  match_count     integer default 5,
  match_threshold double precision default 0
)
returns table (
  id          bigint,
  content     text,
  source_file text,
  chunk_index integer,
  similarity  double precision
)
language sql
stable
security invoker
set search_path = public, extensions
as $$
  select
    dc.id,
    dc.content,
    dc.source_file,
    dc.chunk_index,
    1 - (dc.embedding <=> query_embedding) as similarity
  from public.document_chunks dc
  where 1 - (dc.embedding <=> query_embedding) >= match_threshold
  order by dc.embedding <=> query_embedding
  limit least(greatest(match_count, 1), 50);
$$;

comment on function public.match_document_chunks(vector, integer, double precision) is
  'Devuelve los fragmentos más similares a un embedding (similitud coseno).';

-- Solo el backend (service_role) puede ejecutar la función.
revoke all on function public.match_document_chunks(vector, integer, double precision) from public;
grant execute on function public.match_document_chunks(vector, integer, double precision) to service_role;

-- Permisos explícitos para la service_role (omite RLS, pero necesita grants).
grant select, insert, update, delete on public.document_chunks to service_role;
grant usage, select on sequence public.document_chunks_id_seq to service_role;

-- Recarga la caché de esquema de PostgREST para que la tabla y la RPC
-- estén disponibles de inmediato vía supabase-js.
notify pgrst, 'reload schema';
