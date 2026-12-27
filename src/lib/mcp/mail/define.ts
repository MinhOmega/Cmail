import type { z } from "zod";
import type { MailToolContent, MailToolDefinition } from "./types";

/** An error whose message is written for the model: what was wrong and what to do next. */
export class MailToolError extends Error {}

export class MailToolContentResult {
	constructor(readonly value: unknown, readonly blocks: MailToolContent[]) {}
}

/** JSON value plus extra content blocks, such as an image attachment. */
export function toolContent(value: unknown, blocks: MailToolContent[]): MailToolContentResult {
	return new MailToolContentResult(value, blocks);
}

/** Keeps `args` typed from the schema while the registry holds a uniform list. */
export function defineMailTool<Schema extends z.ZodObject>(tool: MailToolDefinition<Schema>): MailToolDefinition {
	return tool as unknown as MailToolDefinition;
}

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** Changes that stay inside the mailbox and can be undone there. */
export const REVERSIBLE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** Mail leaves the account and cannot be recalled, so clients should ask first. */
export const SENDS_MAIL = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;
