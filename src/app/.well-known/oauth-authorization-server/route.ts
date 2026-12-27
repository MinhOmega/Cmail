import { getEnv } from "@/lib/cloudflare";
import { metadataResponse, preflight } from "@/lib/oauth/http";
import { authorizationServerMetadata } from "@/lib/oauth/metadata";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
	return metadataResponse(getEnv(), request, authorizationServerMetadata);
}

export const OPTIONS = preflight;
