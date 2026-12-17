// The tailnet entry of the topic embed allowlist (src/topics/tailnet.ts): Jakub's own `*.<tailnet>.ts.net` from
// `tailscale status --json`, never every `*.ts.net`. The Tailscale CLI is faked.
import assert from 'node:assert/strict'
import test from 'node:test'
import { embeddablePageUrl, parseEmbedHosts } from '../src/topics/embed-policy.js'
import {
	TAILSCALE_CANDIDATES,
	TailnetEmbedHosts,
	readTailnetSuffix,
	tailnetSuffixFromStatus,
} from '../src/topics/tailnet.js'

test('the suffix comes from the current tailnet, else the top-level field; anything else is no tailnet', () => {
	assert.equal(
		tailnetSuffixFromStatus(JSON.stringify({ CurrentTailnet: { MagicDNSSuffix: 'tail850d85.ts.net' } })),
		'tail850d85.ts.net',
	)
	assert.equal(tailnetSuffixFromStatus(JSON.stringify({ MagicDNSSuffix: 'Tail1.ts.net.' })), 'tail1.ts.net')
	for (const text of [
		'',
		'not json',
		'null',
		JSON.stringify({ MagicDNSSuffix: 'ts.net' }),
		JSON.stringify({ MagicDNSSuffix: 'evil.com' }),
		JSON.stringify({ MagicDNSSuffix: 'a.b.ts.net' }),
		JSON.stringify({ CurrentTailnet: { MagicDNSSuffix: 42 } }),
	])
		assert.equal(tailnetSuffixFromStatus(text), null, text)
})

test('each Tailscale CLI is asked in turn until one answers with a suffix', async () => {
	const asked: { file: string; args: readonly string[] }[] = []
	const suffix = await readTailnetSuffix(async (file, args) => {
		asked.push({ file, args })
		if (file === TAILSCALE_CANDIDATES[0]) throw new Error('ENOENT')
		if (file === TAILSCALE_CANDIDATES[1]) return 'Warning: client version mismatch'
		return JSON.stringify({ CurrentTailnet: { MagicDNSSuffix: 'tail1.ts.net' } })
	})
	assert.equal(suffix, 'tail1.ts.net')
	assert.deepEqual(
		asked.map(entry => entry.file),
		TAILSCALE_CANDIDATES.slice(0, 3),
	)
	assert.deepEqual(asked[0]?.args, ['status', '--json', '--peers=false'])
	assert.equal(
		await readTailnetSuffix(async () => {
			throw new Error('not installed')
		}),
		null,
	)
})

test('the embed entry: none until Tailscale answers, kept through a failed read, only this tailnet', async () => {
	let answer: string | null | Error = null
	const hosts = new TailnetEmbedHosts(async () => {
		if (answer instanceof Error) throw answer
		return answer
	})
	await hosts.start()
	assert.deepEqual(hosts.hosts(), [])
	answer = 'tail1.ts.net'
	await hosts.refresh()
	assert.deepEqual(hosts.hosts(), ['*.tail1.ts.net'])
	answer = new Error('tailscaled restarting')
	await hosts.refresh()
	assert.deepEqual(hosts.hosts(), ['*.tail1.ts.net'])
	answer = null
	await hosts.refresh()
	assert.deepEqual(hosts.hosts(), ['*.tail1.ts.net'])
	hosts.stop()
	// The entry is a valid Settings-style wildcard: this tailnet's machines embed, another tailnet's do not.
	const list = parseEmbedHosts(hosts.hosts().join('\n'))
	assert.deepEqual(list, ['*.tail1.ts.net'])
	assert.equal(embeddablePageUrl('https://my-mac.tail1.ts.net:6006/', list), 'https://my-mac.tail1.ts.net:6006/')
	assert.equal(embeddablePageUrl('https://funnel.other.ts.net/', list), null)
})

test('reads do not overlap', async () => {
	let reads = 0
	let finish: (value: string) => void = () => {}
	const hosts = new TailnetEmbedHosts(
		() =>
			new Promise<string>(resolve => {
				reads++
				finish = resolve
			}),
	)
	const first = hosts.refresh()
	const second = hosts.refresh()
	assert.equal(reads, 1)
	finish('tail2.ts.net')
	await Promise.all([first, second])
	assert.deepEqual(hosts.hosts(), ['*.tail2.ts.net'])
})
