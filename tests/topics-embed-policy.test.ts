import assert from 'node:assert/strict'
import test from 'node:test'
import {
	BUILTIN_EMBED_HOSTS,
	EMBED_HOSTS_MAX,
	embedHostAllowed,
	embedHostEntry,
	embedHostList,
	embeddablePageUrl,
	isLoopbackHost,
	parseEmbedHosts,
} from '../src/topics/embed-policy.js'

test('built-in hosts: the Mac itself and the tailnet', () => {
	assert.deepEqual([...BUILTIN_EMBED_HOSTS], ['localhost', '127.0.0.1', '[::1]', '*.ts.net'])
	assert.equal(embedHostAllowed('localhost'), true)
	assert.equal(embedHostAllowed('127.0.0.1'), true)
	assert.equal(embedHostAllowed('[::1]'), true)
	assert.equal(embedHostAllowed('my-mac.tail1234.ts.net'), true)
	// Never the bare suffix, never a look-alike, never with a trailing dot.
	assert.equal(embedHostAllowed('ts.net'), false)
	assert.equal(embedHostAllowed('evil.ts.net.attacker.com'), false)
	assert.equal(embedHostAllowed('evilts.net'), false)
	assert.equal(embedHostAllowed('localhost.'), false)
	assert.equal(embedHostAllowed('my-mac.ts.net.'), false)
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
	assert.equal(embeddablePageUrl('https://my-mac.tail1.ts.net:8443/x'), 'https://my-mac.tail1.ts.net:8443/x')
	assert.equal(embeddablePageUrl('https://my-mac.tail1.ts.net:443/x'), 'https://my-mac.tail1.ts.net/x')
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
	assert.equal(embedHostAllowed('a..ts.net'), false)
	assert.equal(embeddablePageUrl('http://a..ts.net/'), null)
	assert.equal(embeddablePageUrl('http://a.ts.net/'), 'http://a.ts.net/')
})
