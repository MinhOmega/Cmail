import type { McpScope } from "@/lib/oauth/scopes";

export type ConsentMailbox = { id: string; address: string };

export type ConsentProps = {
	/** The authorization request exactly as received; the server checks it again with the decision. */
	query: string;
	clientName: string;
	/** The MCP address the user must have entered in the app. */
	resource: string;
	redirectHost: string;
	/** The code goes to an app on the user's own machine. */
	loopback: boolean;
	/** The redirect is the exact callback of an assistant we know, or this machine. */
	known: boolean;
	account: { id: string; email: string };
	switchAccountPath: string;
	scopes: McpScope[];
	mailboxes: ConsentMailbox[];
};

export type ConsentDecision = {
	query: string;
	accountId: string;
	decision: "approve" | "deny";
	scopes: McpScope[];
	mailboxIds: string[];
};
