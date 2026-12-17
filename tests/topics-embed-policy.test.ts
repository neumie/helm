import assert from 'node:assert/strict'
import test from 'node:test'
import {
	BUILTIN_EMBED_HOSTS,
	EMBED_HOSTS_MAX,
	embedHostAllowed,
	embedHostEntry,
	embedHostList,
	embeddablePageUrl,
	isLocalNetworkHost,
	isLoopbackHost,
	pagePort,
	parseEmbedHosts,
	reachesThisMac,
	tailnetSuffix,
} from '../src/topics/embed-policy.js'

test('built-in hosts: the Mac itself only (the tailnet comes from Tailscale, never every *.ts.net)', () => {
	assert.deepEqual([...BUILTIN_EMBED_HOSTS], ['localhost', '127.0.0.1', '[::1]'])
	assert.equal(embedHostAllowed('localhost'), true)
	assert.equal(embedHostAllowed('127.0.0.1'), true)
	assert.equal(embedHostAllowed('[::1]'), true)
	// Anyone's tailnet node (a Funnel host on the internet) is not this Mac's tailnet.
	assert.equal(embedHostAllowed('my-mac.tail1234.ts.net'), false)
	assert.equal(embedHostAllowed('my-mac.tail1234.ts.net', ['*.tail1234.ts.net']), true)
	assert.equal(embedHostAllowed('my-mac.other.ts.net', ['*.tail1234.ts.net']), false)
	// Never the bare suffix, never a look-alike, never with a trailing dot.
	assert.equal(embedHostAllowed('ts.net', ['*.tail1234.ts.net']), false)
	assert.equal(embedHostAllowed('tail1234.ts.net', ['*.tail1234.ts.net']), false)
	assert.equal(embedHostAllowed('evil.tail1234.ts.net.attacker.com', ['*.tail1234.ts.net']), false)
	assert.equal(embedHostAllowed('evilts.net'), false)
	assert.equal(embedHostAllowed('localhost.'), false)
	assert.equal(embedHostAllowed('my-mac.tail1234.ts.net.', ['*.tail1234.ts.net']), false)
	assert.equal(embedHostAllowed('127.0.0.2'), false)
	assert.equal(embedHostAllowed('example.com'), false)
	assert.equal(embedHostAllowed(''), false)
})

test('Settings entries: host or *.domain, lowercase, junk left out silently, bounded', () => {
	assert.deepEqual(
		parseEmbedHosts(
			[
				'Dev.Example.com',
				'  my-mac  ',
				'# a comment',
				'*.Preview.example.com',
				'*.com', // a wildcard needs a domain with a dot
				'*.',
				'http://x.com', // no scheme
				'x.com:8080', // no port
				'user@x.com',
				'x.com/path',
				'x..com',
				'x.com.', // no trailing dot
				'127.1', // the parser would read 127.0.0.1
				'192.168.1.20',
				'[::1]',
				'[fe80::1]',
				'::1', // IPv6 only in brackets
				'bad_host',
				'dev.example.com', // duplicate
				'',
				'ex\u202eample.com',
			].join('\n'),
		),
		['dev.example.com', 'my-mac', '*.preview.example.com', '192.168.1.20', '[::1]', '[fe80::1]'],
	)
	const many = Array.from({ length: EMBED_HOSTS_MAX + 10 }, (_, index) => `h${index}.example.com`).join('\r\n')
	assert.equal(parseEmbedHosts(many).length, EMBED_HOSTS_MAX)
	assert.equal(embedHostEntry('xn--bcher-kva.example'), 'xn--bcher-kva.example')
	assert.equal(embedHostEntry('bücher.example'), null)
	assert.deepEqual(embedHostList(['dev.example.com', 'localhost', 'junk host']), [
		...BUILTIN_EMBED_HOSTS,
		'dev.example.com',
	])
})

test('extra hosts: exact names and subdomains of a wildcard', () => {
	const extra = parseEmbedHosts('storybook.example.com\n*.preview.example.com')
	assert.equal(embedHostAllowed('storybook.example.com', extra), true)
	assert.equal(embedHostAllowed('a.storybook.example.com', extra), false)
	assert.equal(embedHostAllowed('pr-12.preview.example.com', extra), true)
	assert.equal(embedHostAllowed('preview.example.com', extra), false)
	assert.equal(embedHostAllowed('pr-12.preview.example.com.evil.com', extra), false)
	// Entries passed unparsed are still normalized.
	assert.equal(embedHostAllowed('dev.example.com', ['DEV.example.com']), true)
	assert.equal(embedHostAllowed('dev.example.com', ['dev.example.com:80']), false)
})

test('embeddable page URLs: credential-free http(s) on an allowed host, normalized', () => {
	assert.equal(embeddablePageUrl('http://localhost:6006'), 'http://localhost:6006/')
	assert.equal(
		embeddablePageUrl('http://localhost:6006/?path=/story/views--topics'),
		'http://localhost:6006/?path=/story/views--topics',
	)
	assert.equal(embeddablePageUrl('HTTP://LocalHost:6006/Path'), 'http://localhost:6006/Path')
	const tailnet = ['*.tail1.ts.net']
	assert.equal(embeddablePageUrl('https://my-mac.tail1.ts.net:8443/x'), null)
	assert.equal(embeddablePageUrl('https://my-mac.tail1.ts.net:8443/x', tailnet), 'https://my-mac.tail1.ts.net:8443/x')
	assert.equal(embeddablePageUrl('https://my-mac.tail1.ts.net:443/x', tailnet), 'https://my-mac.tail1.ts.net/x')
	assert.equal(embeddablePageUrl('http://[::1]:3000/'), 'http://[::1]:3000/')
	assert.equal(embeddablePageUrl('http://127.0.0.1:5173/a#b'), 'http://127.0.0.1:5173/a#b')
	// Refused.
	for (const url of [
		'http://ts.net/',
		'https://evil.ts.net.attacker.com/',
		'http://user:pass@localhost:6006/',
		'http://user@localhost/',
		'http:localhost:6006', // the parser would repair it
		'http:/localhost/',
		'//localhost/',
		'localhost:6006',
		'ftp://localhost/',
		'javascript:alert(1)',
		'data:text/html,hi',
		'http://localhost\\@evil.com/',
		'https://evil.com\\.ts.net/',
		'http://localhost./',
		'http://local host/',
		' http://localhost/',
		'http://localhost/\u202e',
		'http://localhost/\n',
		'http://127.1/', // written authority is not what the parser reads
		'http://0x7f.0.0.1/',
		'https://example.com/',
		`http://localhost/${'a'.repeat(2048)}`,
		'',
	])
		assert.equal(embeddablePageUrl(url), null, url)
	assert.equal(embeddablePageUrl(42), null)
	assert.equal(embeddablePageUrl('https://example.com/x'), null)
	assert.equal(embeddablePageUrl('https://example.com/x', ['example.com']), 'https://example.com/x')
})

test('loopback hosts mean this machine', () => {
	for (const host of [
		'localhost',
		'LOCALHOST',
		'app.localhost',
		'127.0.0.1',
		'127.8.9.10',
		'[::1]',
		'::1',
		'localhost.',
	])
		assert.equal(isLoopbackHost(host), true, host)
	for (const host of ['my-mac.tail1.ts.net', '192.168.1.2', 'localhost.example.com', '[::2]', '128.0.0.1', ''])
		assert.equal(isLoopbackHost(host), false, host)
})

test('a host with an empty label is never embeddable', () => {
	const tailnet = ['*.t1.ts.net']
	assert.equal(embedHostAllowed('a..t1.ts.net', tailnet), false)
	assert.equal(embeddablePageUrl('http://a..t1.ts.net/', tailnet), null)
	assert.equal(embeddablePageUrl('http://a.t1.ts.net/', tailnet), 'http://a.t1.ts.net/')
})

test("tailnet suffix: only Tailscale's <tailnet>.ts.net", () => {
	assert.equal(tailnetSuffix('tail850d85.ts.net'), 'tail850d85.ts.net')
	assert.equal(tailnetSuffix(' Tail1.TS.net. '), 'tail1.ts.net')
	for (const value of ['ts.net', 'a.b.ts.net', 'evil.com', '', '-x.ts.net', 'x.ts.net.evil.com', 42, null])
		assert.equal(tailnetSuffix(value), null, String(value))
})

test('page port: explicit, else the scheme default', () => {
	assert.equal(pagePort('http://localhost:7474/x'), 7474)
	assert.equal(pagePort('http://localhost/'), 80)
	assert.equal(pagePort('https://a.example/'), 443)
	assert.equal(pagePort('ftp://a.example/'), null)
	assert.equal(pagePort('not a url'), null)
})

test('this Mac and its local networks', () => {
	for (const host of ['localhost', '127.0.0.1', '127.9.9.9', '[::1]', '0.0.0.0', '0.1.2.3', '[::]', '[::ffff:7f00:1]'])
		assert.equal(reachesThisMac(host), true, host)
	for (const host of ['192.168.1.1', '10.0.0.1', 'example.com', '[::ffff:a00:1]', '[fe80::1]'])
		assert.equal(reachesThisMac(host), false, host)
	for (const host of [
		'localhost',
		'0.0.0.0',
		'10.1.2.3',
		'172.16.0.1',
		'172.31.255.255',
		'192.168.0.10',
		'169.254.169.254',
		'100.64.0.1',
		'100.127.1.1',
		'[::ffff:a00:1]',
		'[fc00::1]',
		'[fd12::1]',
		'[fe80::1]',
		'printer.local',
		'nas.home.arpa',
		'db.internal',
		'router.lan',
		'my-mac.tail1.ts.net',
		'printer.local.',
	])
		assert.equal(isLocalNetworkHost(host), true, host)
	for (const host of [
		'example.com',
		'8.8.8.8',
		'172.32.0.1',
		'172.15.0.1',
		'100.128.0.1',
		'[2001:db8::1]',
		'local',
		'evil-local.com',
		'',
	])
		assert.equal(isLocalNetworkHost(host), false, host)
})
