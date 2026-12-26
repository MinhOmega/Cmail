type CalendarInvitationInput = {
	title: string;
	description: string;
	location: string;
	startsAt: Date;
	endsAt: Date;
	uid: string;
	method?: "REQUEST" | "CANCEL";
};

const MAX_ICS_ADDRESS = 320;

/** Each attendee is a single mailbox with a dotted domain. Bound the work before matching. */
export function normalizeCalendarAttendees(input: unknown): string[] {
	if (!Array.isArray(input)) return [];
	const attendees: string[] = [];
	for (const entry of input) {
		if (typeof entry !== "string") continue;
		const email = entry.trim();
		if (email.length <= MAX_ICS_ADDRESS && /^[^\s\p{Cc}<>",;:@]+@[^\s\p{Cc}<>",;:@.]+(?:\.[^\s\p{Cc}<>",;:@.]+)+$/u.test(email)) {
			attendees.push(email);
		}
	}
	return attendees;
}

function escapeCalendarText(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

function formatCalendarDate(value: Date): string {
	return value.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

export function createCalendarInvitation(input: CalendarInvitationInput): ArrayBuffer {
	const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Cmail//Calendar//EN", "CALSCALE:GREGORIAN", `METHOD:${input.method ?? "REQUEST"}`, "BEGIN:VEVENT", `UID:${input.uid}@cmail`, `DTSTAMP:${formatCalendarDate(new Date())}`, `DTSTART:${formatCalendarDate(input.startsAt)}`, `DTEND:${formatCalendarDate(input.endsAt)}`, `SUMMARY:${escapeCalendarText(input.title)}`, `DESCRIPTION:${escapeCalendarText(input.description)}`, `LOCATION:${escapeCalendarText(input.location)}`, "END:VEVENT", "END:VCALENDAR"];
	return new TextEncoder().encode(lines.join("\r\n")).buffer as ArrayBuffer;
}
