import type { MailQueryAlternative, MailQueryTerm, ParsedMailQuery } from "./search-types";

/** Operators that filter on a value; the rest of Gmail's list is refused by name. */
const TEXT_OPERATORS = new Set(["from", "to", "cc", "subject", "filename"]);
const ALIASES: Record<string, string> = { newer: "after", older: "before", title: "subject" };
const HINTS: Record<string, string> = {
	category: "Cmail has no inbox categories",
	larger: "Cmail cannot filter by message size",
	smaller: "Cmail cannot filter by message size",
	size: "Cmail cannot filter by message size",
	bcc: "use to:, cc: or in:sent",
};

/** Bounds the SQL: each term becomes its own condition, and D1 allows 100 bound parameters per statement. */
export const MAX_QUERY_TERMS = 25;

export const SUPPORTED_OPERATORS = "from: to: cc: subject: filename: has:attachment is:unread is:read is:starred in: label: after: before: newer_than: older_than:, OR between two terms, \"exact phrase\", and - in front of a term to exclude it";

type Token = { negate: boolean; operator: string | null; value: string; quoted: boolean; raw: string };

function tokenize(query: string, warnings: string[]): Token[] {
	const tokens: Token[] = [];
	const pattern = /(-?)(?:([A-Za-z][A-Za-z_-]*):(?!\/\/))?(?:"([^"]*)"|([^\s"]*))(?=\s|$)/y;
	let position = 0;
	while (position < query.length) {
		if (/\s/.test(query[position])) {
			position += 1;
			continue;
		}
		pattern.lastIndex = position;
		const match = pattern.exec(query);
		if (!match || !match[0]) {
			warnings.push(`the quotation marks near "${query.slice(position, position + 40)}" are not balanced or touch another word`);
			return tokens;
		}
		tokens.push({ negate: match[1] === "-", operator: match[2]?.toLowerCase() ?? null, value: (match[3] ?? match[4] ?? "").trim(), quoted: match[3] !== undefined, raw: match[0] });
		position = pattern.lastIndex;
	}
	return tokens;
}

/** Text the search index can match. Punctuation alone matches nothing and must not turn into "no filter". */
const hasWord = (value: string) => /[\p{L}\p{N}]/u.test(value);

function toTerm(token: Token): MailQueryTerm | string {
	const { value, quoted, raw } = token;
	if (!token.operator) {
		// Forms the search box accepts too.
		if (!quoted && /^:(un)?read$/i.test(value)) return { kind: "read", read: value.toLowerCase() === ":read" };
		if (!quoted && /^[({]|[)}]$/.test(value)) return `grouping with ( ) or { } in "${raw}" is not supported; repeat the operator and use OR, for example from:a OR from:b`;
		if (!hasWord(value)) return `"${raw}" contains nothing to search for`;
		return { kind: "text", value, phrase: quoted };
	}
	const operator = ALIASES[token.operator] ?? token.operator;
	if (!value) return `${token.operator}: needs a value right after the colon`;
	if (!quoted && /^[({]/.test(value)) return `grouping with ( ) or { } in "${raw}" is not supported; repeat the operator and use OR, for example from:a OR from:b`;
	if (TEXT_OPERATORS.has(operator)) {
		if (!hasWord(value)) return `"${raw}" contains nothing to search for`;
		if (operator !== "subject" && operator !== "filename" && value.toLowerCase() === "me") return `${operator}:me is not supported; use in:sent, or the mailbox's own address`;
		return { kind: operator as "from" | "to" | "cc" | "subject" | "filename", value, phrase: quoted };
	}
	switch (operator) {
		case "has":
			return /^attachments?$/i.test(value) ? { kind: "attachment" } : `has:${value} is not supported (only has:attachment)`;
		case "is":
			if (/^unread$/i.test(value)) return { kind: "read", read: false };
			if (/^read$/i.test(value)) return { kind: "read", read: true };
			if (/^starred$/i.test(value)) return { kind: "starred" };
			return `is:${value} is not supported (only is:unread, is:read and is:starred)`;
		case "in":
			return /^anywhere$/i.test(value) ? (token.negate ? "-in:anywhere would match nothing" : { kind: "anywhere" }) : { kind: "in", value };
		case "label":
			return { kind: "label", value };
		case "after":
		case "before": {
			if (/^\d{9,11}$/.test(value)) return { kind: operator, at: new Date(Number(value) * 1000) };
			return /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(value) ? { kind: operator, day: value } : `${raw} is not a date; write it as YYYY-MM-DD`;
		}
		case "newer_than":
		case "older_than": {
			const match = /^(\d{1,4})([hdmy])$/i.exec(value);
			return match && Number(match[1]) > 0
				? { kind: operator, amount: Number(match[1]), unit: match[2].toLowerCase() as "h" | "d" | "m" | "y" }
				: `${raw} is not a period; use a number and d, m or y, for example ${operator}:7d`;
		}
	}
	const hint = HINTS[operator];
	return `${token.operator}: is not a supported operator${hint ? ` (${hint})` : `; to search for that text, put it in quotation marks: "${token.operator}:${value}"`}`;
}

/**
 * Gmail search syntax, as groups that are ANDed; each group holds alternatives joined by OR.
 * Whatever cannot be honoured is named in `warnings`. Callers must not run the query then: with a
 * filter missing it matches more mail than was asked for, and a bulk change would touch it.
 */
export function parseMailQuery(query: string | null | undefined): ParsedMailQuery {
	const warnings: string[] = [];
	const groups: MailQueryAlternative[][] = [];
	let joinNext = false;
	let terms = 0;
	for (const token of tokenize(query ?? "", warnings)) {
		if (!token.quoted && !token.operator && !token.negate && (token.value === "OR" || token.value === "|")) {
			if (!groups.length || joinNext) warnings.push("OR needs a term on both sides");
			joinNext = true;
			continue;
		}
		if (!token.quoted && !token.operator && !token.negate && token.value === "AND") continue;
		const term = toTerm(token);
		terms += 1;
		if (typeof term === "string") {
			warnings.push(term);
			joinNext = false;
			continue;
		}
		if (joinNext && groups.length) groups[groups.length - 1].push({ term, negate: token.negate });
		else groups.push([{ term, negate: token.negate }]);
		joinNext = false;
	}
	if (joinNext) warnings.push("OR needs a term on both sides");
	if (terms > MAX_QUERY_TERMS) warnings.push(`the query has ${terms} terms; use at most ${MAX_QUERY_TERMS}`);
	return { groups, warnings: [...new Set(warnings)] };
}

/** Start of a relative period, counted back from `now`. Months and years are calendar months and years. */
export function periodStart(now: Date, amount: number, unit: "h" | "d" | "m" | "y"): Date {
	const date = new Date(now);
	if (unit === "h") date.setTime(date.getTime() - amount * 3_600_000);
	else if (unit === "d") date.setTime(date.getTime() - amount * 86_400_000);
	else {
		const day = date.getUTCDate();
		date.setUTCDate(1);
		date.setUTCMonth(date.getUTCMonth() - amount * (unit === "y" ? 12 : 1));
		// 31 March minus one month is the last day of February, not 3 March.
		const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
		date.setUTCDate(Math.min(day, lastDay));
	}
	return date;
}
