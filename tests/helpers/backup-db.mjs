import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { loadApp } from "./real-db.mjs";

const { app } = await loadApp("backup-db", 'export * from "./src/lib/backups/export.ts";');
export const { exportDatabaseRecords, restoreDatabaseRecords, writeDatabaseBackup } = app;

// Share only a pristine copy of the migrated schema. Each test owns its data and transaction state.
const template = new app.SqliteDatabase(":memory:");
await app.applyMigrations(template, fileURLToPath(new URL("../../drizzle/migrations/", import.meta.url)));
const schema = template.db.serialize();
template.db.close();

export function newBackupDatabase() {
	const sqlite = new Database(schema);
	sqlite.pragma("foreign_keys = ON");
	sqlite.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'u1@example.test', 'U', 'x', 1)").run();
	return sqlite;
}
