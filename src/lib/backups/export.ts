import { dialectOf, listColumnNames, listTableNames, quoteIdentifier } from "@/db/introspect";
import type { DatabaseDialect } from "@/db/dialect";
import type { BackupPaging, RestoreOptions, RestoreResult, BackupTableGroupId, DatabaseBackupDocument, DatabaseBackupTable, DatabaseRecord } from "./types";
import { mergeLegacyMessageBodies } from "./utils";
import { BACKUP_TABLE_GROUPS, getSelectedBackupTables } from "./table-groups";

export const BACKUP_TABLES: DatabaseBackupTable[] = ["users", "user_compose_preferences", "domains", "domain_tracking_hosts", "mailboxes", "mailbox_access", "contacts", "folders", "api_keys", "messages", "message_attachments", "shared_attachment_links", "outbound_jobs", "message_tracking", "message_opens", "follow_ups", "routing_rules", "webhooks", "webhook_deliveries", "sessions", "audit_logs", "backup_settings", "backups", "app_settings", "license_settings", "email_templates", "calendar_events", "booking_events", "auto_reply_deliveries", "spam_token_stats", "spam_reputation", "spam_feedback", "mailbox_aliases", "password_reset_tokens", "mfa_recovery_codes", "login_challenges", "mailbox_agent_settings", "agent_conversations", "agent_chat_messages", "agent_jobs", "agent_draft_metadata", "agent_send_approvals", "mcp_key_mailboxes", "oauth_clients", "ai_usage", "drive_items", "drive_upload_parts", "drive_shares"];
// Cmail dropped license_settings in 0068 and recreated it in 0078. Full
// backups made in between are valid even though the table is absent.
const LATER_MIGRATION_TABLES: DatabaseBackupTable[] = ["domain_tracking_hosts", "message_tracking", "message_opens", "follow_ups", "user_compose_preferences", "license_settings", "oauth_clients"];
// Tables common to all full backups. Tables added later may be absent from older documents.
const REQUIRED_BACKUP_TABLES: DatabaseBackupTable[] = ["users", "domains", "mailboxes", "mailbox_access", "contacts", "folders", "api_keys", "messages", "message_attachments", "outbound_jobs", "routing_rules", "webhooks", "webhook_deliveries", "sessions", "audit_logs", "backup_settings", "backups", "app_settings"];

// Each batch is one D1 request. Cap both the number of statements and their UTF-8 payload.
const INSERT_BATCH_STATEMENTS = 500;
const INSERT_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_BOUND_PARAMETERS = 100;
const utf8 = new TextEncoder();
const approximateRowBytes = (row: DatabaseRecord) => Object.values(row).reduce<number>((total, value) => total + (typeof value === "string" ? utf8.encode(value).byteLength : 8), 0);
function insertBatches(rows: DatabaseRecord[]): DatabaseRecord[][] {
	const batches: DatabaseRecord[][] = [];
	let current: DatabaseRecord[] = [];
	let bytes = 0;
	for (const row of rows) {
		const size = approximateRowBytes(row);
		if (current.length && (current.length >= INSERT_BATCH_STATEMENTS || bytes + size > INSERT_BATCH_BYTES)) {
			batches.push(current);
			current = [];
			bytes = 0;
		}
		current.push(row);
		bytes += size;
	}
	if (current.length) batches.push(current);
	return batches;
}

export function getBackupConfigurationStatus() {
	return { configured: true, missing: [] };
}

/**
 * Tables D1 manages itself, which are intentionally absent from BACKUP_TABLES.
 */
export const INTERNAL_TABLE_PATTERNS = ["sqlite_%", "_cf%", "messages_fts%"];
const matchesPattern = (name: string, pattern: string) => name.startsWith(pattern.replace(/%$/, ""));
/**
 * The search index is derived data: its triggers repopulate it as messages are
 * restored, so it is neither exported nor part of the coverage check.
 */
export const INTERNAL_TABLES = [
	"d1_migrations",
	// The migration ledger of PostgreSQL and MySQL databases.
	"cmail_migrations",
	// JMAP state counters, also derived: the jmap_messages_* triggers on
	// `messages` insert and bump a row per mailbox as messages are restored.
	// Exporting it would make restore fail, since the triggers recreate these
	// primary keys before the table's own rows would be inserted.
	"jmap_mailbox_revisions",
	// The JMAP change log is derived the same way (jmap_changes_* triggers);
	// after a restore clients resync because their states no longer apply.
	"jmap_changes",
	"jmap_change_floor",
	// Push registrations are re-sent by each app on launch.
	"push_devices",
	// Web-push subscriptions are saved again by each client whenever it resolves
	// its push state, and they reference sessions whose rows a restore replaces.
	"push_subscriptions",
	// OAuth codes and tokens are short-lived secrets. After a restore a connected app signs in again
	// with its restored client registration, and a grant without tokens is pruned.
	"oauth_tokens",
	// Import jobs are transient progress records tied to staged objects that a backup does not carry.
	"import_jobs",
];

/**
 * Groups a document of this format version was expected to cover. Format 1
 * writers could not have known the drive group, so restoring one only
 * requires the groups that existed when it was written.
 */
function groupsForDocumentVersion(version: DatabaseBackupDocument["version"]): typeof BACKUP_TABLE_GROUPS {
	return version === 2 ? BACKUP_TABLE_GROUPS : BACKUP_TABLE_GROUPS.filter((group) => group.id !== "drive");
}

/**
 * Fails the backup when the database contains a table BACKUP_TABLES does not
 * list. Without this, a migration that adds a table silently produces backups
 * that omit it, and the omission only surfaces during a restore.
 */
export async function assertBackupTablesCoverDatabase(db: D1Database): Promise<Set<string>> {
	const names = [...(await listTableNames(db))].filter((name) => !INTERNAL_TABLE_PATTERNS.some((pattern) => matchesPattern(name, pattern)) && !INTERNAL_TABLES.includes(name));
	const covered = new Set<string>(BACKUP_TABLES);
	const unlisted = names.filter((name) => !covered.has(name));
	if (unlisted.length) throw new Error(`Backup aborted: ${unlisted.join(", ")} not listed in BACKUP_TABLES. Add new tables to src/lib/backups/export.ts and assign each to a group in table-groups.ts.`);
	const assigned = BACKUP_TABLE_GROUPS.flatMap((group) => group.tables);
	const ungrouped = BACKUP_TABLES.filter((table) => assigned.filter((item) => item === table).length !== 1);
	const unknown = assigned.filter((table) => !covered.has(table));
	if (ungrouped.length || unknown.length) throw new Error(`Backup aborted: table groups are out of sync (${[...ungrouped, ...unknown].join(", ")}). Update src/lib/backups/table-groups.ts.`);
	return new Set(names);
}

/** Rows per query for ordinary tables. */
const EXPORT_PAGE_ROWS = 500;
// D1 rows can hold entire messages or outbound payloads. Page through an
// index of text/blob sizes first, then fetch ranges that fit the byte budget.
const EXPORT_INDEX_ROWS = 2000;
const EXPORT_PAGE_BYTES = 4 * 1024 * 1024;
const TEXT_TYPE = /TEXT|CHAR|CLOB|BLOB|^$/i;
/** Text and blob columns of every table, in one query; PRAGMA table_info per table if the table-valued form is refused. */
async function textColumnsByTable(db: D1Database, tables: string[]): Promise<{ columns: Map<string, string[]>; queries: number }> {
	const columns = new Map<string, string[]>();
	const add = (table: string, column: string, type: string) => {
		if (TEXT_TYPE.test(type)) columns.set(table, [...(columns.get(table) ?? []), column]);
	};
	let queries = 1;
	try {
		const rows = (await db.prepare("SELECT m.name AS tbl, p.name AS col, p.type AS type FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table'").all<{ tbl: string; col: string; type: string }>()).results;
		for (const row of rows) add(row.tbl, row.col, row.type ?? "");
	} catch {
		for (const table of tables) {
			queries += 1;
			for (const row of (await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string; type: string }>()).results) add(table, row.name, row.type ?? "");
		}
	}
	return { columns, queries };
}
const rowBytesSql = (columns: string[]) => columns.map((column) => `COALESCE(LENGTH(CAST(${quoteIdentifier("sqlite", column)} AS BLOB)), 0)`).join(" + ");

/**
 * Upper bound of the D1 queries `writeDatabaseBackup` will use on this database, from a batch of table counts and sizes. `own` is what the estimate itself cost. D1/SQLite only.
 */
async function estimateBackupQueries(db: D1Database, existing: Set<string>): Promise<{ queries: number; own: number }> {
	const tables = BACKUP_TABLES.filter((table) => existing.has(table));
	const { columns, queries: schemaQueries } = await textColumnsByTable(db, tables);
	// D1 limits a compound SELECT to five terms. A batch can read all tables in one request.
	const stats = await db.batch<{ n: number; b: number }>(tables.map((table) => {
		const names = columns.get(table);
		const bytes = names?.length ? `COALESCE(SUM(${rowBytesSql(names)}), 0)` : "0";
		return db.prepare(`SELECT COUNT(*) AS n, ${bytes} AS b FROM ${table}`);
	}));
	// The backup run itself: the table list and the schema read, then per table the reads counted below.
	let queries = 1 + schemaQueries;
	for (const [index, result] of stats.entries()) {
		const { n, b } = result.results[0];
		const rows = Number(n);
		if (columns.get(tables[index])?.length) {
			const pages = Math.floor(rows / EXPORT_INDEX_ROWS) + 1;
			queries += pages + (rows ? Math.ceil(rows / EXPORT_INDEX_ROWS) + Math.floor(Number(b) / EXPORT_PAGE_BYTES) : 0);
		} else queries += Math.floor(rows / EXPORT_PAGE_ROWS) + 1;
	}
	return { queries, own: 1 + schemaQueries };
}
/** R2 multipart parts must all be the same size (5 MiB minimum) except the last. */
const UPLOAD_PART_BYTES = 8 * 1024 * 1024;

/**
 * Yields the backup document as JSON text in pieces, one table page at a time, so the whole database never sits in
 * memory. D1/SQLite is read by `rowid` keyset pages; PostgreSQL and MySQL (self-hosted, with ordinary memory) read
 * one table per query and emit it in pieces.
 */
async function* backupDocumentPieces(db: D1Database, excludedGroups: BackupTableGroupId[], paging: BackupPaging = {}): AsyncGenerator<string> {
	const dialect = dialectOf(db);
	const databaseTables = await assertBackupTablesCoverDatabase(db);
	const selected = getSelectedBackupTables(excludedGroups);
	const includedTables = BACKUP_TABLES.filter((table) => selected.has(table));
	if (!includedTables.length) throw new Error("Select at least one backup table group");
	yield `{"format":"cmail-database-backup","version":2,"createdAt":${JSON.stringify(new Date().toISOString())},"includedTables":${JSON.stringify(includedTables)},"tables":{`;
	const textColumns = dialect === "sqlite" ? (await textColumnsByTable(db, includedTables)).columns : new Map<string, string[]>();
	let firstTable = true;
	for (const table of includedTables) {
		yield `${firstTable ? "" : ","}${JSON.stringify(table)}:[`;
		firstTable = false;
		if ((table === "shared_attachment_links" || table === "booking_events" || table.startsWith("drive_") || LATER_MIGRATION_TABLES.includes(table)) && !databaseTables.has(table)) {
			yield "]";
			continue;
		}
		const limit = paging.pageSize ?? EXPORT_PAGE_ROWS;
		// Backups hold SQLite-style values whichever database wrote them, so they restore anywhere.
		const toRow = (record: DatabaseRecord) => dialect === "sqlite" ? record : toPortableRecord(record);
		let first = true;
		const emit = (rows: DatabaseRecord[]) => {
			const text = rows.map((row) => JSON.stringify(toRow(row))).join(",");
			const piece = text && !first ? `,${text}` : text;
			if (text) first = false;
			return piece;
		};
		const sizeColumns = textColumns.get(table);
		if (sizeColumns?.length) {
			const bytesSql = rowBytesSql(sizeColumns);
			const pageBytes = paging.pageBytes ?? EXPORT_PAGE_BYTES;
			const indexRows = paging.indexRows ?? EXPORT_INDEX_ROWS;
			let after = Number.MIN_SAFE_INTEGER;
			for (;;) {
				const index = (await db.prepare(`SELECT rowid AS r, ${bytesSql} AS bytes FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`).bind(after, indexRows).all<{ r: number; bytes: number }>()).results;
				if (!index.length) break;
				// Cut the index page into rowid ranges of about pageBytes; a single larger message is its own range.
				let rangeStart = after;
				let rangeBytes = 0;
				for (let position = 0; position < index.length; position += 1) {
					rangeBytes += Number(index[position].bytes);
					if (rangeBytes < pageBytes && position < index.length - 1) continue;
					const rangeEnd = Number(index[position].r);
					const rows = (await db.prepare(`SELECT * FROM ${table} WHERE rowid > ? AND rowid <= ? ORDER BY rowid`).bind(rangeStart, rangeEnd).all<DatabaseRecord>()).results;
					const piece = emit(rows);
					if (piece) yield piece;
					rangeStart = rangeEnd;
					rangeBytes = 0;
				}
				after = Number(index[index.length - 1].r);
				if (index.length < indexRows) break;
			}
		} else if (dialect === "sqlite") {
			let after = Number.MIN_SAFE_INTEGER;
			for (;;) {
				const result = await db.prepare(`SELECT rowid AS __rowid, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`).bind(after, limit).all<DatabaseRecord & { __rowid: number }>();
				if (!result.results.length) break;
				after = Number(result.results[result.results.length - 1].__rowid);
				for (const row of result.results) Reflect.deleteProperty(row, "__rowid");
				const piece = emit(result.results);
				if (piece) yield piece;
				if (result.results.length < limit) break;
			}
		} else {
			const rows = (await db.prepare(`SELECT * FROM ${table}`).all<DatabaseRecord>()).results;
			for (let index = 0; index < rows.length; index += limit) {
				const piece = emit(rows.slice(index, index + limit));
				if (piece) yield piece;
			}
		}
		yield "]";
	}
	yield "}}";
}

export async function exportDatabaseRecords(db: D1Database, excludedGroups: BackupTableGroupId[] = []): Promise<Uint8Array> {
	let text = "";
	for await (const piece of backupDocumentPieces(db, excludedGroups)) text += piece;
	return utf8.encode(text);
}

/**
 * Writes the backup document to `key` without holding it whole: pieces are cut into equal parts of a multipart
 * upload, so memory stays near one part plus one page of rows. A document smaller than one part is a plain put.
 * Returns the stored size.
 */
export async function writeDatabaseBackup(
	db: D1Database,
	bucket: R2Bucket,
	key: string,
	excludedGroups: BackupTableGroupId[],
	options: { customMetadata?: Record<string, string>; partSize?: number } & BackupPaging = {},
): Promise<number> {
	const partSize = options.partSize ?? UPLOAD_PART_BYTES;
	const putOptions = { httpMetadata: { contentType: "application/json" }, customMetadata: options.customMetadata };
	const pending: Uint8Array[] = [];
	let totalBytes = 0;
	let pendingBytes = 0;
	let upload: R2MultipartUpload | null = null;
	const parts: R2UploadedPart[] = [];
	// Takes exactly `size` bytes off the front of the pending chunks.
	const take = (size: number) => {
		const out = new Uint8Array(size);
		let offset = 0;
		while (offset < size) {
			const chunk = pending[0];
			const used = Math.min(chunk.length, size - offset);
			out.set(chunk.subarray(0, used), offset);
			offset += used;
			if (used === chunk.length) pending.shift();
			else pending[0] = chunk.subarray(used);
		}
		pendingBytes -= size;
		return out.buffer as ArrayBuffer;
	};
	try {
		for await (const piece of backupDocumentPieces(db, excludedGroups, options)) {
			const bytes = utf8.encode(piece);
			pending.push(bytes);
			pendingBytes += bytes.length;
			totalBytes += bytes.length;
			while (pendingBytes >= partSize) {
				upload ??= await bucket.createMultipartUpload(key, putOptions);
				parts.push(await upload.uploadPart(parts.length + 1, take(partSize)));
			}
		}
		if (upload && pendingBytes) parts.push(await upload.uploadPart(parts.length + 1, take(pendingBytes)));
		const saved = upload ? await upload.complete(parts) : await bucket.put(key, take(pendingBytes), putOptions);
		if (saved.size !== totalBytes) throw new Error("Stored backup size does not match the bytes written");
		return saved.size;
	} catch (error) {
		await upload?.abort().catch(() => undefined);
		throw error;
	}
}

/** Where the copy of the current database goes before a restore wipes it. Not under `backups/database/`, which holds the listed backups. */
export const PRE_RESTORE_BACKUP_PREFIX = "backups/pre-restore";

/**
 * Validate every row, check the D1 request budget, and write a safety copy before replacing any data.
 * Small SQLite restores run in one transaction. Larger restores can fail on constraints after an earlier
 * batch committed, so errors always name the safety copy.
 */
export async function restoreDatabaseRecords(db: D1Database, content: ArrayBuffer, options: RestoreOptions): Promise<RestoreResult> {
	const document = parseDatabaseBackup(content);
	// Format 1 predates the drive group, so its writers could not have named its
	// tables in includedTables; only format 2 documents must cover every group.
	if (document.includedTables && !groupsForDocumentVersion(document.version).every((group) => group.tables.some((table) => document.includedTables?.includes(table)))) throw new Error("This backup contains selected table groups only. Restore requires a backup that includes every table group.");
	if (!REQUIRED_BACKUP_TABLES.every((table) => Array.isArray(document.tables[table]) && (!document.includedTables || document.includedTables.includes(table)))) throw new Error("This backup is missing required tables. Nothing was changed.");
	mergeLegacyMessageBodies(document);
	validateDatabaseBackup(document);
	fillMissingBackupTables(document);
	const dialect = dialectOf(db);
	const existing = await listTableNames(db);
	const sharedLinksTable = existing.has("shared_attachment_links");
	if (!sharedLinksTable && document.tables.shared_attachment_links?.length) throw new Error("Apply pending database migrations before restoring shared attachment links.");
	const bookingTable = existing.has("booking_events");
	if (!bookingTable && document.tables.booking_events?.length) throw new Error("Apply pending database migrations before restoring booking events.");
	// Drive migrations ship later than the backup format, so an installation can have a database without them yet.
	const driveTableNames = ["drive_items", "drive_upload_parts", "drive_shares"].filter((table) => existing.has(table));
	if (["drive_items", "drive_upload_parts", "drive_shares"].some((table) => document.tables[table]?.length) && driveTableNames.length !== 3) throw new Error("Apply pending database migrations before restoring the Drive tables.");
	const laterTableNames = LATER_MIGRATION_TABLES.filter((table) => existing.has(table));
	const unmigrated = LATER_MIGRATION_TABLES.filter((table) => document.tables[table]?.length && !laterTableNames.includes(table));
	if (unmigrated.length) throw new Error(`Apply pending database migrations before restoring ${unmigrated.join(", ")}.`);
	const restoreTables = BACKUP_TABLES.filter((table) => (table !== "shared_attachment_links" || sharedLinksTable) && (table !== "booking_events" || bookingTable) && (!table.startsWith("drive_") || driveTableNames.includes(table)) && (!LATER_MIGRATION_TABLES.includes(table) || laterTableNames.includes(table)));
	// Use the live schema for non-empty tables. Newer backups can contain columns
	// from pending migrations which cannot be inserted on this installation.
	const columns = new Map<DatabaseBackupTable, Set<string>>();
	for (const table of restoreTables) {
		const rows = document.tables[table] ?? [];
		if (!rows.length) continue;
		const names = await listColumnNames(db, table);
		columns.set(table, names);
		for (const row of rows) createInsertStatement(db, dialect, table, row, names);
	}
	// Small SQLite/D1 restores can commit the entire replacement atomically.
	const statementCount = restoreTables.reduce((count, table) => count + (document.tables[table]?.length ?? 0), restoreTables.length);
	const oneBatch = dialect === "sqlite" && statementCount <= INSERT_BATCH_STATEMENTS && content.byteLength <= INSERT_BATCH_BYTES;
	if (options.maxQueries !== undefined) {
		const safety = await estimateBackupQueries(db, existing);
		const inserts = oneBatch ? 1 : restoreTables.reduce((total, table) => total + insertBatches(document.tables[table] ?? []).length, 0);
		const teardown = oneBatch ? 0 : restoreTables.length;
		// Table and column lookups above, the estimate itself and a margin for the audit entry that follows.
		const total = 8 + columns.size + safety.own + safety.queries + teardown + inserts;
		if (total > options.maxQueries) throw new Error(`Restore refused: it needs about ${total} database queries (safety backup ${safety.queries}, teardown ${teardown}, inserts ${inserts}) and at most ${options.maxQueries} are allowed per request. Nothing was changed.`);
	}
	const safetyBackupKey = `${PRE_RESTORE_BACKUP_PREFIX}/${(options.now ?? new Date()).toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID()}.json`;
	try {
		await writeDatabaseBackup(db, options.bucket, safetyBackupKey, [], { customMetadata: { kind: "pre-restore" } });
	} catch (error) {
		throw new Error(`Restore not started: the safety backup of the current data could not be written (${error instanceof Error ? error.message : String(error)}). Nothing was changed.`);
	}
	try {
		const deletes = [...restoreTables].reverse().map((table) => db.prepare(`DELETE FROM ${table}`));
		if (oneBatch) {
			const inserts = [...columns].flatMap(([table, names]) => (document.tables[table] ?? []).map((row) => createInsertStatement(db, dialect, table, row, names)));
			await db.batch([...deletes, ...inserts]);
			return { safetyBackupKey };
		}
		for (const statement of deletes) await statement.run();
		for (const table of restoreTables) {
			const rows = document.tables[table] ?? [];
			const names = columns.get(table);
			if (!names) continue;
			for (const chunk of insertBatches(rows)) {
				const statements = chunk.map((row) => createInsertStatement(db, dialect, table, row, names));
				// MySQL checks foreign keys per statement, so the batch suspends them for its own connection.
				if (statements.length > 0) await db.batch(dialect === "mysql" ? [db.prepare("SET FOREIGN_KEY_CHECKS = 0"), ...statements, db.prepare("SET FOREIGN_KEY_CHECKS = 1")] : statements);
			}
		}
	} catch (error) {
		console.error("Backup restore failed", { safetyBackupKey, error });
		if (oneBatch) throw new Error(`Restore batch failed. The safety copy is ${safetyBackupKey}.`);
		throw new Error(`${error instanceof Error ? error.message : String(error)}. The database may be partly restored. Restore the safety backup ${safetyBackupKey} to recover the previous data.`);
	}
	return { safetyBackupKey };
}

function parseDatabaseBackup(content: ArrayBuffer): DatabaseBackupDocument {
	let value: unknown;
	try { value = JSON.parse(new TextDecoder().decode(content)); } catch { throw new Error("The selected file is not a valid Cmail backup"); }
	// Version 1 and the earliest version 2 exports predate the Cmail rename.
	if (value && typeof value === "object" && "format" in value && value.format === "mailflare-database-backup") value.format = "cmail-database-backup";
	if (!isDatabaseBackupDocument(value)) throw new Error("The selected file is not a valid Cmail backup");
	return value;
}

function isDatabaseBackupDocument(value: unknown): value is DatabaseBackupDocument {
	if (!value || typeof value !== "object") return false;
	const document = value as Partial<DatabaseBackupDocument>;
	if (document.format !== "cmail-database-backup" || typeof document.version !== "number" || ![1, 2].includes(document.version) || !document.tables) return false;
	if (document.includedTables) {
		if (!Array.isArray(document.includedTables) || !document.includedTables.length || new Set(document.includedTables).size !== document.includedTables.length) return false;
		if (!document.includedTables.every((table) => BACKUP_TABLES.includes(table) && Array.isArray(document.tables?.[table]))) return false;
	}
	return BACKUP_TABLES.every((table) => {
		const rows = document.tables?.[table];
		return rows === undefined || Array.isArray(rows);
	});
}

function createInsertStatement(db: D1Database, dialect: DatabaseDialect, table: DatabaseBackupTable, row: DatabaseRecord, availableColumns: Set<string>) {
	const columns = Object.keys(row).filter((column) => availableColumns.has(column));
	if (columns.length === 0 || columns.length > MAX_BOUND_PARAMETERS) throw new Error(`Backup contains an invalid ${table} record`);
	const placeholders = columns.map(() => "?").join(", ");
	const identifiers = columns.map((column) => quoteIdentifier(dialect, column)).join(", ");
	return db.prepare(`INSERT INTO ${table} (${identifiers}) VALUES (${placeholders})`).bind(...columns.map((column) => row[column]));
}

/** Backups written before a table joined BACKUP_TABLES simply omit it. */
function fillMissingBackupTables(document: DatabaseBackupDocument): void {
	for (const table of BACKUP_TABLES) {
		if (!document.tables[table]) document.tables[table] = [];
	}
	for (const row of document.tables.booking_events ?? []) {
		if (row.slug === undefined && typeof row.id === "string") row.slug = Array.from(new TextEncoder().encode(row.id)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
	}
}

function validateDatabaseBackup(document: DatabaseBackupDocument): void {
	for (const table of BACKUP_TABLES) {
		for (const row of document.tables[table] ?? []) {
			if (!row || typeof row !== "object" || Array.isArray(row) || Object.values(row).some((value) => value !== null && typeof value !== "string" && !Number.isFinite(value))) {
				throw new Error(`Backup contains an invalid ${table} record`);
			}
		}
	}
}

function toPortableRecord(row: DatabaseRecord): DatabaseRecord {
	return Object.fromEntries(Object.entries(row).map(([column, value]) => [column, typeof value === "boolean" ? (value ? 1 : 0) : value])) as DatabaseRecord;
}
