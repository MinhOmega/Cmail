import type { MetadataRoute } from "next";
import { getHomeBranding } from "./home-server-utils";

export const dynamic = "force-dynamic";

export default async function manifest(): Promise<MetadataRoute.Manifest> {
	const { appName, hasCustomIcon } = await getHomeBranding();
	return {
		name: appName,
		short_name: appName,
		description: "Email, calendar and files in one place.",
		categories: ["productivity", "utilities"],
		id: "/",
		scope: "/",
		start_url: "/inbox",
		display: "standalone",
		background_color: "#f6f8fc",
		theme_color: "#f6f8fc",
		icons: [
			{ src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
			{ src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
			// Uploaded icons may have transparent edges. Only the padded launcher is safe to mask.
			hasCustomIcon
				? { src: "/api/branding/icon", sizes: "any", purpose: "any" }
				: { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
		],
	};
}
