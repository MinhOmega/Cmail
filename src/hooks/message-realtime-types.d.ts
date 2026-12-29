import type { NewMessageNotification } from "@/lib/realtime/types";

export type NewMessageEvent = NewMessageNotification;

export interface MessageRealtimeState {
	dismissNotification: () => void;
	notification: NewMessageNotification | null;
}

export type RealtimeChannelMessage =
	| { type: "status"; connected: boolean }
	| { type: "status_request" }
	| { type: "notification"; payload: string }
	| { type: "refresh" };
