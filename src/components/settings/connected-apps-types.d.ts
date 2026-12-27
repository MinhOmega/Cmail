import type { ConnectedApp } from "@/lib/oauth/types";

/** `ConnectedApp` as it arrives over JSON. */
export type ConnectedAppItem = Omit<ConnectedApp, "createdAt" | "lastUsedAt"> & { createdAt: string; lastUsedAt: string | null };
