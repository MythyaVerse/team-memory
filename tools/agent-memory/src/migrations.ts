import type { Pool, PoolClient } from "pg";
import { migrateMemoryTags } from "./migrations-memory-tags";
import { migrateMemoryHealth } from "./memory-health";
import { migrateRecallQuality } from "./recall-quality";
import { migrateQualityFeedback } from "./quality-feedback";
import { migrateChangeEvents } from "./quality-changes";
import { migrateRecallEval } from "./recall-eval";
import { migrateMemoryMisfiled } from "./memory-misfiled";
import type { ProjectBackfillConfig } from "./config";

const MIGRATE_LOCK_KEY = "7240915316";

function onClient(pool: Pool, client: PoolClient): Pool {
  return new Proxy(pool, {
    get(target, property) {
      if (property === "query") return client.query.bind(client);
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

export interface MigrateOptions {
  embeddingModel?: string;
}

export async function migrate(pool: Pool, embeddingDim: number, projectBackfill: ProjectBackfillConfig = {}, options: MigrateOptions = {}): Promise<void> {
  if (typeof pool.connect !== "function") return migrateUnlocked(pool, embeddingDim, projectBackfill, options);
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [MIGRATE_LOCK_KEY]);
    await migrateUnlocked(pool.options?.max === 1 ? onClient(pool, client) : pool, embeddingDim, projectBackfill, options);
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1::bigint)", [MIGRATE_LOCK_KEY]);
    } catch {
      broken = true;
    }
    client.release(broken);
  }
}

async function migrateUnlocked(pool: Pool, embeddingDim: number, projectBackfill: ProjectBackfillConfig, options: MigrateOptions = {}): Promise<void> {
  if (!Number.isInteger(embeddingDim) || embeddingDim < 1 || embeddingDim > 4096) {
    throw new Error("MEMORY_EMBEDDING_DIM must be between 1 and 4096");
  }

  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS vector;
    CREATE EXTENSION IF NOT EXISTS pgcrypto;

    CREATE TABLE IF NOT EXISTS memory_items (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL DEFAULT 'default',
      user_id text NOT NULL,
      project_id text NOT NULL,
      agent_id text,
      memory_type text NOT NULL CHECK (memory_type IN ('episodic', 'semantic', 'procedural')),
      content text NOT NULL,
      summary text,
      source text,
      importance double precision NOT NULL DEFAULT 0.5 CHECK (importance >= 0 AND importance <= 1),
      confidence double precision NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
      status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deleted', 'expired')),
      expires_at timestamptz,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      embedding vector(${embeddingDim}),
      embedding_model text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS episodic_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL DEFAULT 'default',
      user_id text NOT NULL,
      project_id text NOT NULL,
      event_time timestamptz NOT NULL DEFAULT now(),
      actor text NOT NULL,
      action text NOT NULL,
      context text,
      outcome text,
      importance double precision NOT NULL DEFAULT 0.5 CHECK (importance >= 0 AND importance <= 1),
      confidence double precision NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      embedding vector(${embeddingDim}),
      embedding_model text,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS procedural_documents (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL DEFAULT 'default',
      project_id text NOT NULL,
      title text NOT NULL,
      version integer NOT NULL DEFAULT 1,
      content text NOT NULL,
      source text,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      embedding vector(${embeddingDim}),
      embedding_model text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, project_id, title, version)
    );

    CREATE TABLE IF NOT EXISTS raw_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL DEFAULT 'default',
      user_id text,
      project_id text NOT NULL,
      session_id text,
      source text,
      content text NOT NULL,
      summary text,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS memory_relationships (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL DEFAULT 'default',
      project_id text NOT NULL,
      source_memory_id uuid NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
      target_memory_id uuid NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
      relationship_type text NOT NULL,
      confidence double precision NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (source_memory_id, target_memory_id, relationship_type)
    );

    CREATE TABLE IF NOT EXISTS consolidation_jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL DEFAULT 'default',
      status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
      source text,
      request jsonb NOT NULL DEFAULT '{}'::jsonb,
      result jsonb,
      error text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS memory_access_log (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL DEFAULT 'default',
      user_id text,
      agent_id text,
      project_id text,
      operation text NOT NULL,
      query text,
      result_count integer,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE OR REPLACE FUNCTION set_updated_at()
    RETURNS trigger AS $$
    BEGIN
      NEW.updated_at = now();
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS memory_items_set_updated_at ON memory_items;
    CREATE TRIGGER memory_items_set_updated_at
    BEFORE UPDATE ON memory_items
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

    DROP TRIGGER IF EXISTS procedural_documents_set_updated_at ON procedural_documents;
    CREATE TRIGGER procedural_documents_set_updated_at
    BEFORE UPDATE ON procedural_documents
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

    DROP TRIGGER IF EXISTS consolidation_jobs_set_updated_at ON consolidation_jobs;
    CREATE TRIGGER consolidation_jobs_set_updated_at
    BEFORE UPDATE ON consolidation_jobs
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

    CREATE INDEX IF NOT EXISTS memory_items_scope_idx
      ON memory_items (tenant_id, user_id, project_id, memory_type, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS memory_items_metadata_idx
      ON memory_items USING gin (metadata);
    CREATE INDEX IF NOT EXISTS memory_items_fts_idx
      ON memory_items USING gin (to_tsvector('english', coalesce(content, '') || ' ' || coalesce(summary, '')));
    CREATE INDEX IF NOT EXISTS memory_items_embedding_hnsw_idx
      ON memory_items USING hnsw (embedding vector_cosine_ops);

    CREATE INDEX IF NOT EXISTS episodic_events_scope_idx
      ON episodic_events (tenant_id, user_id, project_id, event_time DESC);
    CREATE INDEX IF NOT EXISTS episodic_events_metadata_idx
      ON episodic_events USING gin (metadata);
    CREATE INDEX IF NOT EXISTS episodic_events_embedding_hnsw_idx
      ON episodic_events USING hnsw (embedding vector_cosine_ops);

    CREATE INDEX IF NOT EXISTS raw_history_scope_idx
      ON raw_history (tenant_id, user_id, project_id, session_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS memory_relationships_target_idx
      ON memory_relationships (target_memory_id);
  `);

  await pool.query("ALTER TABLE memory_relationships ADD COLUMN IF NOT EXISTS project_id text");
  await pool.query("ALTER TABLE memory_access_log ADD COLUMN IF NOT EXISTS project_id text");
  await pool.query("ALTER TABLE memory_access_log ADD COLUMN IF NOT EXISTS client_id text");
  await pool.query("ALTER TABLE memory_access_log ADD COLUMN IF NOT EXISTS client_version text");
  await pool.query("ALTER TABLE memory_access_log ADD COLUMN IF NOT EXISTS synapse_version text");
  await pool.query(
    "CREATE INDEX IF NOT EXISTS memory_access_log_client_idx ON memory_access_log (tenant_id, client_id, created_at DESC)"
  );

  const targetProjectId = projectBackfill.targetProjectId?.trim();
  const legacyProjectId = projectBackfill.legacyProjectId?.trim();
  if (targetProjectId) {
    const memoryTables = ["memory_items", "episodic_events", "procedural_documents", "raw_history"];
    for (const table of memoryTables) {
      await pool.query(
        `
          UPDATE ${table}
          SET project_id = $1
          WHERE project_id IS NULL
             OR ($2::text IS NOT NULL AND project_id = $2)
  `,
        [targetProjectId, legacyProjectId || null]
      );
    }

    await pool.query(
      `
        UPDATE memory_relationships r
        SET project_id = m.project_id
        FROM memory_items m
        WHERE r.source_memory_id = m.id
          AND (r.project_id IS NULL OR ($1::text IS NOT NULL AND r.project_id = $1))
  `,
      [legacyProjectId || null]
    );

    await pool.query(
      `
        UPDATE memory_access_log
        SET project_id = $1
        WHERE project_id IS NULL
           OR ($2::text IS NOT NULL AND project_id = $2)
  `,
      [targetProjectId, legacyProjectId || null]
    );
  }

  const unscoped = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM memory_items WHERE project_id IS NULL) AS memory_items,
      (SELECT count(*)::int FROM episodic_events WHERE project_id IS NULL) AS episodic_events,
      (SELECT count(*)::int FROM procedural_documents WHERE project_id IS NULL) AS procedural_documents,
      (SELECT count(*)::int FROM raw_history WHERE project_id IS NULL) AS raw_history,
      (SELECT count(*)::int FROM memory_relationships WHERE project_id IS NULL) AS memory_relationships
  `);
  const row = unscoped.rows[0] as Record<string, number>;
  const remaining = Object.entries(row).filter(([, count]) => Number(count) > 0);
  if (remaining.length) {
    throw new Error(
      `Cannot enforce memory project scope; unscoped rows remain (${remaining
        .map(([table, count]) => `${table}=${count}`)
        .join(", ")}). Set MEMORY_PROJECT_BACKFILL_ID before migration.`
    );
  }

  await pool.query(`
    ALTER TABLE memory_items ALTER COLUMN project_id SET NOT NULL;
    ALTER TABLE episodic_events ALTER COLUMN project_id SET NOT NULL;
    ALTER TABLE procedural_documents ALTER COLUMN project_id SET NOT NULL;
    ALTER TABLE raw_history ALTER COLUMN project_id SET NOT NULL;
    ALTER TABLE memory_relationships ALTER COLUMN project_id SET NOT NULL;

    CREATE INDEX IF NOT EXISTS memory_relationships_scope_idx
      ON memory_relationships (tenant_id, project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS memory_access_log_scope_idx
      ON memory_access_log (tenant_id, user_id, project_id, created_at DESC);
  `);

  await pool.query(`
    ALTER TABLE memory_items
      ADD COLUMN IF NOT EXISTS effective_date    timestamptz DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS last_retrieved_at timestamptz DEFAULT NULL,
      ADD COLUMN IF NOT EXISTS salience          real        NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS deleted_at        timestamptz DEFAULT NULL;

    CREATE INDEX IF NOT EXISTS memory_items_deleted_at_idx
      ON memory_items (deleted_at)
      WHERE deleted_at IS NOT NULL;
  `);

  await pool.query(`
    ALTER TABLE memory_items
      ADD COLUMN IF NOT EXISTS scope_level text NOT NULL DEFAULT 'project';

    ALTER TABLE episodic_events
      ADD COLUMN IF NOT EXISTS scope_level text NOT NULL DEFAULT 'project';

    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid = 'memory_items'::regclass AND conname = 'memory_items_scope_level_chk'
      ) THEN
        ALTER TABLE memory_items
          ADD CONSTRAINT memory_items_scope_level_chk
          CHECK (scope_level IN ('company','project','session'));
      END IF;
    END $$;

    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid = 'episodic_events'::regclass AND conname = 'episodic_events_scope_level_chk'
      ) THEN
        ALTER TABLE episodic_events
          ADD CONSTRAINT episodic_events_scope_level_chk
          CHECK (scope_level IN ('company','project','session'));
      END IF;
    END $$;

    CREATE INDEX IF NOT EXISTS memory_items_scope_level_idx
      ON memory_items (tenant_id, scope_level, status, created_at DESC);

    CREATE INDEX IF NOT EXISTS episodic_events_scope_level_idx
      ON episodic_events (tenant_id, scope_level, event_time DESC);
  `);

  await pool.query(`
    ALTER TABLE memory_items    ADD COLUMN IF NOT EXISTS client_id text;
    ALTER TABLE episodic_events ADD COLUMN IF NOT EXISTS client_id text;

    ALTER TABLE memory_items    DROP CONSTRAINT IF EXISTS memory_items_scope_level_chk;
    ALTER TABLE episodic_events DROP CONSTRAINT IF EXISTS episodic_events_scope_level_chk;

    ALTER TABLE memory_items
      ADD CONSTRAINT memory_items_scope_level_chk
      CHECK (scope_level IN ('company','client','project','session','private','personal'));

    ALTER TABLE episodic_events
      ADD CONSTRAINT episodic_events_scope_level_chk
      CHECK (scope_level IN ('company','client','project','session','private','personal'));

    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid = 'memory_items'::regclass AND conname = 'memory_items_client_scope_chk'
      ) THEN
        ALTER TABLE memory_items
          ADD CONSTRAINT memory_items_client_scope_chk
          CHECK (scope_level <> 'client' OR client_id IS NOT NULL);
      END IF;
    END $$;

    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid = 'episodic_events'::regclass AND conname = 'episodic_events_client_scope_chk'
      ) THEN
        ALTER TABLE episodic_events
          ADD CONSTRAINT episodic_events_client_scope_chk
          CHECK (scope_level <> 'client' OR client_id IS NOT NULL);
      END IF;
    END $$;

    CREATE INDEX IF NOT EXISTS memory_items_client_scope_idx
      ON memory_items (tenant_id, client_id, scope_level, status, created_at DESC);

    CREATE INDEX IF NOT EXISTS episodic_events_client_scope_idx
      ON episodic_events (tenant_id, client_id, scope_level, event_time DESC);

    CREATE INDEX IF NOT EXISTS memory_items_private_scope_idx
      ON memory_items (tenant_id, user_id, scope_level, status, created_at DESC)
      WHERE scope_level = 'private';

    CREATE INDEX IF NOT EXISTS memory_items_personal_scope_idx
      ON memory_items (tenant_id, user_id, scope_level, status, created_at DESC)
      WHERE scope_level = 'personal';

    CREATE INDEX IF NOT EXISTS episodic_events_personal_scope_idx
      ON episodic_events (tenant_id, user_id, scope_level, created_at DESC)
      WHERE scope_level = 'personal';
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS clients (
      tenant_id   text NOT NULL,
      client_id   text NOT NULL,
      name        text NOT NULL,
      status      text NOT NULL DEFAULT 'active',
      notes       text,
      created_at  timestamptz NOT NULL DEFAULT now(),
      created_by  text,
      archived_at timestamptz,
      PRIMARY KEY (tenant_id, client_id),
      CONSTRAINT clients_id_shape_chk CHECK (client_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      CONSTRAINT clients_status_chk   CHECK (status IN ('active', 'archived'))
    );

    CREATE INDEX IF NOT EXISTS clients_tenant_status_idx
      ON clients (tenant_id, status, client_id);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS registered_projects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL, remote text, project_id text,
      profile text NOT NULL DEFAULT 'none', first_machine_id uuid,
      created_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now(),
      status text NOT NULL DEFAULT 'active',
      CONSTRAINT registered_projects_status_chk CHECK (status IN ('active', 'retired')),
      CONSTRAINT registered_projects_remote_chk CHECK (remote IS NULL OR char_length(remote) <= 200),
      CONSTRAINT registered_projects_id_chk CHECK (project_id IS NULL OR char_length(project_id) BETWEEN 1 AND 200),
      CONSTRAINT registered_projects_identity_chk CHECK (remote IS NOT NULL OR project_id IS NOT NULL)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS registered_projects_remote_idx
      ON registered_projects (tenant_id, remote) WHERE remote IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS registered_projects_project_idx
      ON registered_projects (tenant_id, project_id) WHERE project_id IS NOT NULL;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS worker_last_runs (
      tenant_id text NOT NULL, task text NOT NULL, last_run_at timestamptz NOT NULL,
      PRIMARY KEY (tenant_id, task)
    );
  `);

  await pool.query(`
    ALTER TABLE memory_items ADD COLUMN IF NOT EXISTS anchors text[];
    CREATE INDEX IF NOT EXISTS memory_items_anchors_idx ON memory_items USING gin (anchors);
  `);

  await pool.query(`
    ALTER TABLE raw_history ADD COLUMN IF NOT EXISTS actor_user_id text;
    CREATE INDEX IF NOT EXISTS raw_history_created_idx ON raw_history (created_at);
    CREATE TABLE IF NOT EXISTS distilled_sessions (
      tenant_id text NOT NULL, project_id text NOT NULL, user_id text NOT NULL DEFAULT '', session_id text NOT NULL,
      distilled_at timestamptz NOT NULL, facts integer NOT NULL DEFAULT 0, outcome text NOT NULL,
      errors integer NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant_id, project_id, user_id, session_id),
      CONSTRAINT distilled_sessions_outcome_chk CHECK (outcome IN ('claimed', 'written', 'none', 'invalid', 'budget', 'error'))
    );
    CREATE TABLE IF NOT EXISTS distill_budget (
      tenant_id text NOT NULL, day date NOT NULL, calls integer NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant_id, day)
    );
  `);

  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'distilled_sessions'::regclass AND contype = 'p' AND cardinality(conkey) = 3) THEN
        ALTER TABLE distilled_sessions ADD COLUMN IF NOT EXISTS user_id text NOT NULL DEFAULT '';
        ALTER TABLE distilled_sessions DROP CONSTRAINT distilled_sessions_pkey;
        ALTER TABLE distilled_sessions ADD PRIMARY KEY (tenant_id, project_id, user_id, session_id);
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'distilled_sessions'::regclass AND conname = 'distilled_sessions_outcome_chk' AND pg_get_constraintdef(oid) LIKE '%claimed%') THEN
        ALTER TABLE distilled_sessions DROP CONSTRAINT IF EXISTS distilled_sessions_outcome_chk;
        ALTER TABLE distilled_sessions ADD CONSTRAINT distilled_sessions_outcome_chk
          CHECK (outcome IN ('claimed', 'written', 'none', 'invalid', 'budget', 'error'));
      END IF;
    END $$;
  `);

  await pool.query(`ALTER TABLE memory_items ADD COLUMN IF NOT EXISTS retrieval_count integer NOT NULL DEFAULT 0;`);

  await pool.query(`
    DO $$
    DECLARE
      old_check record;
    BEGIN
      FOR old_check IN
        SELECT conname FROM pg_constraint
         WHERE conrelid = 'memory_items'::regclass AND contype = 'c'
           AND pg_get_constraintdef(oid) ~ '\\mstatus\\M'
           AND NOT (conname = 'memory_items_status_chk' AND pg_get_constraintdef(oid) LIKE '%archived%')
      LOOP
        EXECUTE format('ALTER TABLE memory_items DROP CONSTRAINT IF EXISTS %I', old_check.conname);
      END LOOP;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'memory_items'::regclass AND conname = 'memory_items_status_chk') THEN
        ALTER TABLE memory_items ADD CONSTRAINT memory_items_status_chk
          CHECK (status IN ('active', 'superseded', 'deleted', 'expired', 'archived')) NOT VALID;
      END IF;
    END $$;
  `);
  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'memory_items'::regclass AND conname = 'memory_items_status_chk' AND NOT convalidated) THEN
        ALTER TABLE memory_items VALIDATE CONSTRAINT memory_items_status_chk;
      END IF;
    END $$;
  `);

  await pool.query(`
    ALTER TABLE clients ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'client'
      CONSTRAINT clients_kind_chk CHECK (kind IN ('client', 'partner', 'internal', 'personal'));

    CREATE TABLE IF NOT EXISTS products (
      tenant_id text NOT NULL, product_id text NOT NULL, name text NOT NULL,
      owner_user_id text, client_id text,
      status text NOT NULL DEFAULT 'active', description text,
      created_by text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id, product_id),
      CONSTRAINT products_id_chk CHECK (product_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      CONSTRAINT products_name_chk CHECK (char_length(name) BETWEEN 1 AND 200),
      CONSTRAINT products_status_chk CHECK (status IN ('active', 'archived')),
      CONSTRAINT products_description_chk CHECK (description IS NULL OR char_length(description) <= 2000)
    );
    CREATE INDEX IF NOT EXISTS products_tenant_status_idx ON products (tenant_id, status, product_id);
    CREATE INDEX IF NOT EXISTS products_client_idx ON products (tenant_id, client_id);

    CREATE TABLE IF NOT EXISTS product_projects (
      tenant_id text NOT NULL, project_id text NOT NULL, product_id text NOT NULL,
      added_by text NOT NULL, added_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id, project_id),
      FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, product_id) ON DELETE CASCADE,
      CONSTRAINT product_projects_project_chk CHECK (char_length(project_id) BETWEEN 1 AND 200)
    );
    CREATE INDEX IF NOT EXISTS product_projects_product_idx ON product_projects (tenant_id, product_id, project_id);

    CREATE TABLE IF NOT EXISTS project_clients (
      tenant_id text NOT NULL, project_id text NOT NULL, client_id text NOT NULL,
      set_by text NOT NULL, set_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id, project_id)
    );
    CREATE INDEX IF NOT EXISTS project_clients_client_idx ON project_clients (tenant_id, client_id);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS people_profiles (
      tenant_id text NOT NULL, user_id text NOT NULL, display_name text,
      updated_by text, updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id, user_id)
    );
    ALTER TABLE clients ADD COLUMN IF NOT EXISTS domains text[] NOT NULL DEFAULT '{}';
  `);

  await pool.query(`
    ALTER TABLE people_profiles ADD COLUMN IF NOT EXISTS github_login text;
    CREATE UNIQUE INDEX IF NOT EXISTS people_profiles_github_login_unique
      ON people_profiles(tenant_id,lower(github_login)) WHERE github_login IS NOT NULL;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS migration_markers (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    );
    DO $$
    BEGIN
      INSERT INTO migration_markers (name) VALUES ('project_clients_backfill') ON CONFLICT (name) DO NOTHING;
      IF FOUND THEN
        INSERT INTO project_clients (tenant_id, project_id, client_id, set_by)
        SELECT tenant_id, project_id, min(client_id), 'backfill'
          FROM memory_items
         WHERE status = 'active' AND deleted_at IS NULL AND scope_level IN ('project', 'session')
         GROUP BY tenant_id, project_id
        HAVING count(*) = count(client_id) AND count(DISTINCT client_id) = 1
        ON CONFLICT (tenant_id, project_id) DO NOTHING;
      END IF;
    END $$;
  `);

  await pool.query(`
    ALTER TABLE clients ADD COLUMN IF NOT EXISTS stage text
      CONSTRAINT clients_stage_chk CHECK (stage IS NULL OR stage IN ('lead', 'proposal', 'live', 'maintenance', 'completed', 'not-converted'));
  `);

  await pool.query(`
    ALTER TABLE clients ADD COLUMN IF NOT EXISTS common_repo text
      CONSTRAINT clients_common_repo_chk CHECK (common_repo IS NULL OR common_repo ~ '^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$');
  `);
  await pool.query(`CREATE TABLE IF NOT EXISTS catalog_changes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('client', 'product', 'project')), item_id text NOT NULL,
    actor_user_id text NOT NULL, action text NOT NULL CHECK (action IN ('add', 'edit')),
    old_values jsonb NOT NULL, new_values jsonb NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX IF NOT EXISTS catalog_changes_item_idx ON catalog_changes (tenant_id, kind, item_id, at DESC);
  CREATE INDEX IF NOT EXISTS catalog_changes_tenant_idx ON catalog_changes (tenant_id, at DESC);
  `);

  await pool.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'catalog_changes'::regclass
      AND conname = 'catalog_changes_action_check' AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%''remove''%') THEN
      ALTER TABLE catalog_changes DROP CONSTRAINT IF EXISTS catalog_changes_action_check;
      ALTER TABLE catalog_changes ADD CONSTRAINT catalog_changes_action_check CHECK (action IN ('add', 'edit', 'remove'));
    END IF;
  END $$;
  `);

  await pool.query(`DO $$
    DECLARE r record;
    BEGIN
      FOR r IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'clients'::regclass AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%''proposal''%'
          AND pg_get_constraintdef(oid) LIKE '%''not-converted''%'
          AND pg_get_constraintdef(oid) NOT LIKE '%''lead''%'
      LOOP
        EXECUTE format('ALTER TABLE clients DROP CONSTRAINT %I', r.conname);
      END LOOP;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'clients'::regclass AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%''lead''%'
      ) THEN
        ALTER TABLE clients ADD CONSTRAINT clients_stage_chk
          CHECK (stage IS NULL OR stage IN ('lead', 'proposal', 'live', 'maintenance', 'completed', 'not-converted'));
      END IF;
    END $$;
  `);
  await migrateMemoryTags(pool);
  await migrateMemoryHealth(pool);
  await migrateRecallQuality(pool);
  await migrateQualityFeedback(pool);
  await migrateChangeEvents(pool);
  await migrateRecallEval(pool);
  await migrateMemoryMisfiled(pool);
  if (options.embeddingModel) await migrateEmbeddingModel(pool, embeddingDim, options.embeddingModel);
}

const EMBEDDING_COLUMNS: Array<[table: string, index: string | null]> = [
  ["memory_items", "memory_items_embedding_hnsw_idx"],
  ["episodic_events", "episodic_events_embedding_hnsw_idx"],
  ["procedural_documents", null]
];

export async function migrateEmbeddingModel(pool: Pool, embeddingDim: number, model: string): Promise<void> {
  if (!Number.isInteger(embeddingDim) || embeddingDim < 1 || embeddingDim > 4096 || !model) return;
  for (const [table, index] of EMBEDDING_COLUMNS) {
    const current = await pool.query<{ dim: number }>(
      "SELECT a.atttypmod AS dim FROM pg_attribute a WHERE a.attrelid = to_regclass($1) AND a.attname = 'embedding' AND NOT a.attisdropped",
      [table]
    );
    if (current.rows.length === 0) continue;
    if (Number(current.rows[0].dim) !== embeddingDim) {
      console.log(`[migrate] ${table}.embedding: ${current.rows[0].dim} numbers to ${embeddingDim}; rows are embedded again by the worker`);
      await pool.query([
        ...(index ? [`DROP INDEX IF EXISTS ${index}`] : []),
        `ALTER TABLE ${table} ALTER COLUMN embedding TYPE vector(${embeddingDim}) USING NULL`,
        ...(index ? [`CREATE INDEX IF NOT EXISTS ${index} ON ${table} USING hnsw (embedding vector_cosine_ops)`] : [])
      ].join(";\n"));
    }
    const cleared = await pool.query(
      `UPDATE ${table} SET embedding = NULL, embedding_model = NULL
        WHERE (embedding IS NOT NULL OR embedding_model IS NOT NULL)
          AND embedding_model IS DISTINCT FROM $1 AND embedding_model IS DISTINCT FROM 'client-supplied'
  `,
      [model]
    );
    if ((cleared.rowCount ?? 0) > 0) console.log(`[migrate] ${table}: ${cleared.rowCount} vectors of another model cleared`);
  }
}
