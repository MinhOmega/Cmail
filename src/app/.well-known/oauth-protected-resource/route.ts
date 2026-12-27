import { getEnv } from "@/lib/cloudflare";
import { metadataResponse, preflight } from "@/lib/oauth/http";
import { protectedResourceMetadata } from "@/lib/oauth/metadata";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
	return metadataResponse(getEnv(), request, protectedResourceMetadata);
}

export const OPTIONS = preflight;
