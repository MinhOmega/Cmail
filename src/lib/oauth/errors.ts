import type { OAuthErrorCode } from "./types";

/** An error the token, registration or revocation endpoint reports to the client. */
export class OAuthError extends Error {
	constructor(
		readonly code: OAuthErrorCode,
		description: string,
		readonly status = 400,
	) {
		super(description);
		this.name = "OAuthError";
	}
}
