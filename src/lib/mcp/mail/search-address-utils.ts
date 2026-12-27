import { eq, or, sql } from "drizzle-orm";
import type { AnyColumn, SQL } from "drizzle-orm";
import { schemaDialect } from "@/db/dialect";
import { charIndex, concatText } from "@/db/sql";
import { getEmailAddress } from "@/lib/email/address";

const mysql = schemaDialect() === "mysql";
/** A constant containing backslashes; only MySQL treats them as escapes in a string literal. */
const literal = (text: string) => sql.raw(`'${mysql ? text.replace(/\\/g, "\\\\") : text}'`);
/** MySQL compares text without regard to accents, and "änn@" is not "ann@"; bytes are compared there instead. */
const exactText = (value: SQL) => (mysql ? sql`cast(${value} as binary)` : value);
const lengthInDatabase = (value: string) => (mysql ? new TextEncoder().encode(value).length : [...value].length);

const lowered = (columns: AnyColumn[]) => sql`lower(${concatText(...columns.flatMap((column, index) => [...(index ? [","] : []), sql`coalesce(${column}, '')`]))})`;

/** The lower-case address when a search value is a complete one, alone or as `Name <address>`; null for a name or a domain. */
export function completeAddress(value: string): string | null {
	const address = getEmailAddress(value).toLowerCase();
	return /^[^\s@<>",;\\]+@[^\s@<>",;\\]+\.[^\s@<>",;\\.]+$/.test(address) ? address : null;
}

/** The address of a single `"Name" <address>` or bare header. The name is the sender's to choose, so only the end counts. */
export function isAddress(column: AnyColumn, address: string): SQL {
	const header = exactText(sql`lower(trim(${column}))`);
	const ending = `<${address}>`;
	const length = sql.raw(String(lengthInDatabase(ending)));
	const end = schemaDialect() === "postgres" ? sql`right(${header}, ${length})` : sql`substr(${header}, -${length})`;
	return or(eq(header, address), eq(end, ending))!;
}

/**
 * One entry of comma-separated address lists. Display names are quoted, and may hold commas and
 * addresses made to look like entries, so a match counts only outside quotation marks.
 *
 * Only the first occurrence of each spelling is examined: a list that repeats the address without a
 * name after a quoted imitation of that same spelling is not recognised.
 */
export function listsAddress(columns: AnyColumn[], address: string): SQL {
	// Without escaped characters, every quotation mark left opens or closes a name.
	const plain = sql`replace(replace(${lowered(columns)}, ${literal("\\\\")}, ''), ${literal("\\\"")}, '')`;
	const entries = exactText(concatText(",", sql`replace(replace(replace(${plain}, ';', ','), ', ', ','), ' ,', ',')`, ","));
	const outsideName = (entry: string) => {
		const position = charIndex(entries, entry);
		const before = sql`substr(${entries}, 1, ${position} - 1)`;
		return sql`(${position} > 0 and (length(${before}) - length(replace(${before}, '"', ''))) % 2 = 0)`;
	};
	return or(
		// The mark before the space closes a name: names are stored trimmed.
		sql`${charIndex(entries, `" <${address}>,`)} > 0`,
		outsideName(`<${address}>,`),
		outsideName(`,${address},`),
	)!;
}
