export type SendingProvider = "none" | "cloudflare" | "resend" | "ses";

export type SendingReadiness = {
	provider: SendingProvider;
	ready: boolean;
	/** Why sending does not work, or what else to know. */
	note?: string;
};

/** What the provider itself reports. A figure it does not report is null, never an estimate. */
export type ProviderQuota = {
	provider: Exclude<SendingProvider, "none">;
	limit: number | null;
	period: string | null;
	used: number | null;
	remaining: number | null;
	resets_at?: string;
	max_per_second?: number;
	/** What is missing and why, or what else the provider said. */
	note?: string;
};

export type Timed<T> = { value: T; reason: null } | { value: null; reason: string };
