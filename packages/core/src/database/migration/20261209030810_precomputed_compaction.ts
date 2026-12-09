import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261209030810_precomputed_compaction",
  statements: [`ALTER TABLE \`session_v2\` ADD \`precomputed_compaction\` text;`],
}

export default migration
