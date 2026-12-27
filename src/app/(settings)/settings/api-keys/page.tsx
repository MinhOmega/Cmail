import { ApiKeysSettings } from "@/components/settings/api-keys-settings";
import { ConnectedAppsSettings } from "@/components/settings/connected-apps-settings";

export default function ApiKeysSettingsPage() {
	return <div className="space-y-10 py-4"><ApiKeysSettings /><ConnectedAppsSettings /></div>;
}
