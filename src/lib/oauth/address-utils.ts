/** What one network customer controls: a single IPv4 address, or an IPv6 /64 they can rotate through freely. */
export function addressKey(address: string | null): string {
	if (!address) return "unknown";
	const value = address.toLowerCase().split("%")[0];
	if (!value.includes(":")) return value;
	// A dual-stack socket reports IPv4 peers as ::ffff:a.b.c.d.
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
	if (mapped) return mapped[1];
	const [head, tail] = value.split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	const groups = value.includes("::") ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
	return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
