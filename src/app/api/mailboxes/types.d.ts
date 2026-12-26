import type { DomainRow } from "@/lib/domains/types";

export type CreateMailboxInput = import("zod").output<typeof import("@/lib/validators").mailboxSchema> & {
	ownerUserId: string;
	domain: Pick<DomainRow, "hostname" | "status">;
};
