import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCalendarAttendees } from "../src/lib/calendar/utils.ts";

test("calendar invitations accept one plain address per attendee with a dotted domain", () => {
	const guests = ["  Linh+team@sub.example.com  ", "guest@internal", "guest@.example", "guest@bad..example", "minh@example.org"];
	assert.deepEqual(normalizeCalendarAttendees(guests), ["Linh+team@sub.example.com", "minh@example.org"]);
	assert.deepEqual(normalizeCalendarAttendees(undefined), []);
	assert.deepEqual(normalizeCalendarAttendees("linh@example.com"), []);
});

test("malformed calendar guests and grouped addresses are excluded without losing valid attendees", () => {
	const guests = [
		null, 12, {}, "me@@example.com", "mailto:me@example.org", "<me@example.org>",
		"a@example.org,b@example.org", "a@example.org;b@example.org", "a\n@example.org",
		"a\u0000@example.org", "valid@example.com",
	];
	assert.deepEqual(normalizeCalendarAttendees(guests), ["valid@example.com"]);
});

test("calendar attendee addresses respect the upstream length limit", () => {
	const atLimit = "x".repeat(320 - "@example.com".length) + "@example.com";
	assert.deepEqual(normalizeCalendarAttendees([atLimit, "x" + atLimit]), [atLimit]);
});
