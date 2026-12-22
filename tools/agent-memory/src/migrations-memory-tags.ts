import type { Pool } from "pg";

export async function migrateMemoryTags(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS memory_tags_vocab (
      tenant_id  text NOT NULL,
      id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      namespace  text NOT NULL,
      slug       text NOT NULL,
      label      text NOT NULL,
      status     text NOT NULL DEFAULT 'active',
      created_by text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT memory_tags_vocab_unique UNIQUE (tenant_id, namespace, slug),
      CONSTRAINT memory_tags_vocab_namespace_chk CHECK (namespace IN ('kind', 'client', 'product', 'team', 'topic')),
      CONSTRAINT memory_tags_vocab_slug_chk CHECK (slug ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
      CONSTRAINT memory_tags_vocab_label_chk CHECK (char_length(label) BETWEEN 1 AND 200),
      CONSTRAINT memory_tags_vocab_status_chk CHECK (status IN ('active', 'archived'))
    );

    CREATE TABLE IF NOT EXISTS memory_item_tags (
      tenant_id text NOT NULL,
      memory_id uuid NOT NULL REFERENCES memory_items (id) ON DELETE CASCADE,
      tag_id    uuid NOT NULL REFERENCES memory_tags_vocab (id) ON DELETE CASCADE,
      PRIMARY KEY (memory_id, tag_id)
    );
    CREATE INDEX IF NOT EXISTS memory_item_tags_tenant_tag_idx ON memory_item_tags (tenant_id, tag_id);
  `);
}
