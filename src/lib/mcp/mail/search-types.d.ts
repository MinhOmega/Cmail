export type MailQueryTerm =
	| { kind: "text"; value: string; phrase: boolean }
	| { kind: "from" | "to" | "cc" | "subject" | "filename"; value: string; phrase: boolean }
	| { kind: "attachment" }
	| { kind: "read"; read: boolean }
	| { kind: "starred" }
	| { kind: "in" | "label"; value: string }
	| { kind: "anywhere" }
	| { kind: "after" | "before"; day?: string; at?: Date }
	| { kind: "newer_than" | "older_than"; amount: number; unit: "h" | "d" | "m" | "y" };

export type MailQueryAlternative = { term: MailQueryTerm; negate: boolean };

export type ParsedMailQuery = {
	/** ANDed groups of ORed alternatives. */
	groups: MailQueryAlternative[][];
	/** Parts of the query that cannot be honoured, written for the model. The query must not run while there are any. */
	warnings: string[];
};
