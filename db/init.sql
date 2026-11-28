-- Idempotent schema for chat2pdf. Run with `npm run db:init`.
-- Works on Amazon RDS for PostgreSQL 15+ (pgvector is a supported extension) or any Postgres with pgvector.

CREATE EXTENSION IF NOT EXISTS vector;

DO $$ BEGIN
    CREATE TYPE "userEnum" AS ENUM ('assistant', 'user');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    CREATE TYPE chat_status AS ENUM ('pending', 'processing', 'ready', 'failed');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS users (
    id            varchar(64) PRIMARY KEY,
    email         varchar(320) NOT NULL UNIQUE,
    password_hash text NOT NULL,
    created_at    timestamp NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chats (
    id         serial PRIMARY KEY,
    pdf_name   text NOT NULL,
    pdf_url    text NOT NULL,
    created_at timestamp NOT NULL DEFAULT now(),
    "userId"   varchar(256) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    file_key   text NOT NULL
);
-- the sidebar lists a user's chats newest first
CREATE INDEX IF NOT EXISTS chats_user_created_idx ON chats ("userId", created_at DESC);
DROP INDEX IF EXISTS chats_user_id_idx;

-- PDF processing queue state (added after the first schema; safe to re-run)
ALTER TABLE chats ADD COLUMN IF NOT EXISTS status chat_status NOT NULL DEFAULT 'pending';
ALTER TABLE chats ADD COLUMN IF NOT EXISTS error text;
ALTER TABLE chats ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN IF NOT EXISTS locked_at timestamp;
ALTER TABLE chats ADD COLUMN IF NOT EXISTS next_attempt_at timestamp NOT NULL DEFAULT now();
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'chats' AND column_name = 'processed') THEN
        UPDATE chats SET status = 'ready' WHERE processed;
        ALTER TABLE chats DROP COLUMN processed;
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS chats_queue_idx ON chats (status, next_attempt_at);
-- a name the user gave the chat; the sidebar falls back to pdf_name
ALTER TABLE chats ADD COLUMN IF NOT EXISTS title text;
-- SHA-256 of the PDF (plus the chunker version), so a re-upload of the same
-- file can copy existing chunks and embeddings instead of embedding again
ALTER TABLE chats ADD COLUMN IF NOT EXISTS content_hash text;
CREATE INDEX IF NOT EXISTS chats_content_hash_idx ON chats (content_hash) WHERE status = 'ready';

CREATE TABLE IF NOT EXISTS messages (
    id         serial PRIMARY KEY,
    chat_id    integer NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    content    text NOT NULL,
    created_at timestamp NOT NULL DEFAULT now(),
    role       "userEnum" NOT NULL
);
-- messages are always read per chat in id order (history, recent turns)
CREATE INDEX IF NOT EXISTS messages_chat_id_id_idx ON messages (chat_id, id);
DROP INDEX IF EXISTS messages_chat_id_idx;

CREATE TABLE IF NOT EXISTS document_chunks (
    id        serial PRIMARY KEY,
    chat_id   integer NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    content   text NOT NULL,
    metadata  jsonb NOT NULL DEFAULT '{}',
    embedding vector(1536) NOT NULL
);
CREATE INDEX IF NOT EXISTS document_chunks_chat_id_idx ON document_chunks (chat_id);
-- full-text search over chunks, combined with vector search (see src/lib/vector-store.ts);
-- generated, so existing rows are filled in when the column is added
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS content_tsv tsvector
    GENERATED ALWAYS AS (to_tsvector('english', content)) STORED;
CREATE INDEX IF NOT EXISTS document_chunks_tsv_idx ON document_chunks USING gin (content_tsv);

-- Fixed-window rate limit counters (shared by all app instances)
CREATE TABLE IF NOT EXISTS rate_limits (
    key          text PRIMARY KEY,
    window_start timestamptz NOT NULL DEFAULT now(),
    count        integer NOT NULL DEFAULT 0
);

-- Email verification and password reset
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at timestamp;
-- bumped on password reset; sessions carrying an older version are rejected
ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version integer NOT NULL DEFAULT 0;

DO $$ BEGIN
    CREATE TYPE auth_token_type AS ENUM ('verify_email', 'reset_password');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS auth_tokens (
    id         serial PRIMARY KEY,
    user_id    varchar(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type       auth_token_type NOT NULL,
    token_hash text NOT NULL UNIQUE,
    expires_at timestamp NOT NULL,
    used_at    timestamp,
    created_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_tokens_user_idx ON auth_tokens (user_id, type);

-- OpenAI token usage per user, for cost tracking and the daily chat budget
CREATE TABLE IF NOT EXISTS openai_usage (
    id                bigserial PRIMARY KEY,
    user_id           varchar(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_id           integer REFERENCES chats(id) ON DELETE SET NULL,
    kind              text NOT NULL,          -- 'answer', 'rewrite' or 'embedding'
    model             text NOT NULL,
    prompt_tokens     integer NOT NULL DEFAULT 0,
    completion_tokens integer NOT NULL DEFAULT 0,
    created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS openai_usage_user_time_idx ON openai_usage (user_id, created_at);
