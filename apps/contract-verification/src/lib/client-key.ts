/** IPv4 clients key by address; IPv6 clients by /64 prefix so they cannot rotate within their allocation. */
export function clientKey(request: Request): string {
	const ip = request.headers.get('cf-connecting-ip')
	if (!ip) return 'unknown'
	if (ip.includes('.')) return ip
	// Hex IPv4-mapped addresses (::ffff:cb00:7107) are single IPv4 clients.
	if (ip.toLowerCase().startsWith('::ffff:')) return ip.toLowerCase()
	return ipv6Prefix(ip)
}

/** First four hextets of an IPv6 address, with `::` expanded. */
function ipv6Prefix(ip: string): string {
	const [address = ''] = ip.split('%')
	const [head = '', tail = ''] = address.split('::')
	const left = head ? head.split(':') : []
	const right = tail ? tail.split(':') : []
	const groups = [
		...left,
		...Array.from(
			{ length: Math.max(8 - left.length - right.length, 0) },
			() => '0',
		),
		...right,
	]
	return groups
		.slice(0, 4)
		.map((group) => Number.parseInt(group || '0', 16).toString(16))
		.join(':')
}
