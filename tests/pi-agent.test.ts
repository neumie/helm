import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { configSchema } from '../src/config.js'
import { scheduledAgentSchema } from '../src/scheduled-runs/schema.js'
import { createAgentAdapter } from '../src/solver/agent-adapter.js'
import { MODEL_CATALOG, defaultHelperModel } from '../src/solver/models.js'
import { PiOneShotStream, runOneShot } from '../src/solver/one-shot.js'

test('Pi canonical config and scheduled-run schemas keep default session persistence', () => {
	const config = configSchema.parse({
		provider: {
			type: 'contember',
			apiBaseUrl: 'https://example.test',
			projectSlug: 'helm',
			apiToken: 'token',
		},
		projects: [{ slug: 'helm', repoPath: '/repo', baseBranch: 'main' }],
		solver: { agent: 'pi' },
	})
	assert.equal(config.solver.agent, 'pi')
	assert.equal(config.solver.model, undefined)
	const adapter = createAgentAdapter(config.solver)
	assert.deepEqual(adapter.buildHeadlessInvocation().args, ['--mode', 'json', '--approve'])
	assert.deepEqual(adapter.buildInteractiveInvocation().args, ['--approve'])
	assert.equal(scheduledAgentSchema.parse('pi'), 'pi')
	assert.equal(defaultHelperModel('pi'), 'anthropic/claude-haiku-4-5')
	assert.ok(MODEL_CATALOG.pi.some(model => model.id === 'openai-codex/gpt-5.6-luna'))
	assert.ok(MODEL_CATALOG.pi.some(model => model.id === 'xai/grok-4.7'))
})

test('Pi helper one-shot disables tools, project trust, and resource discovery', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'helm-pi-agent-'))
	const executable = join(dir, 'pi')
	const argsPath = join(dir, 'args.txt')
	const stdinPath = join(dir, 'stdin.txt')
	writeFileSync(
		executable,
		`#!/bin/sh\nprintf '%s\\n' "$@" > "$HELM_PI_ARGS"\ncat > "$HELM_PI_STDIN"\nprintf '%s\\n' '${piEvent(
			'message_end',
			{
				role: 'assistant',
				stopReason: 'stop',
				content: [
					{ type: 'thinking', thinking: 'hmm' },
					{ type: 'text', text: 'pi-result' },
				],
			},
		)}'\n`,
	)
	chmodSync(executable, 0o755)
	const previousPath = process.env.PATH
	const previousArgs = process.env.HELM_PI_ARGS
	const previousStdin = process.env.HELM_PI_STDIN
	process.env.PATH = `${dir}:${previousPath ?? ''}`
	process.env.HELM_PI_ARGS = argsPath
	process.env.HELM_PI_STDIN = stdinPath
	try {
		assert.equal(
			await runOneShot({
				agent: 'pi',
				model: 'openai-codex/gpt-5.6-luna',
				prompt: 'name this branch',
			}),
			'pi-result',
		)
		assert.deepEqual(readFileSync(argsPath, 'utf8').trim().split('\n'), [
			'--mode',
			'json',
			'--no-approve',
			'--no-tools',
			'--no-extensions',
			'--no-skills',
			'--no-prompt-templates',
			'--no-themes',
			'--no-context-files',
			'--model',
			'openai-codex/gpt-5.6-luna',
		])
		assert.equal(readFileSync(stdinPath, 'utf8'), 'name this branch')
	} finally {
		process.env.PATH = previousPath
		if (previousArgs === undefined) Reflect.deleteProperty(process.env, 'HELM_PI_ARGS')
		else process.env.HELM_PI_ARGS = previousArgs
		if (previousStdin === undefined) Reflect.deleteProperty(process.env, 'HELM_PI_STDIN')
		else process.env.HELM_PI_STDIN = previousStdin
		rmSync(dir, { recursive: true, force: true })
	}
})

test('Pi launches pass solver.piApiKey as --api-key when set', async () => {
	const base = {
		provider: { type: 'contember', apiBaseUrl: 'https://example.test', projectSlug: 'helm', apiToken: 'token' },
		projects: [{ slug: 'helm', repoPath: '/repo', baseBranch: 'main' }],
	}
	const config = configSchema.parse({
		...base,
		solver: { agent: 'pi', piApiKey: 'x', model: 'anthropic/claude-opus-5-5' },
	})
	const adapter = createAgentAdapter(config.solver)
	assert.deepEqual(adapter.buildHeadlessInvocation().args, [
		'--mode',
		'json',
		'--approve',
		'--api-key',
		'x',
		'--model',
		'anthropic/claude-opus-5-5',
	])
	assert.deepEqual(adapter.buildInteractiveInvocation().args, [
		'--approve',
		'--api-key',
		'x',
		'--model',
		'anthropic/claude-opus-5-5',
	])
	assert.match(adapter.buildInteractiveCommand('p.txt', '/wt'), /'--approve' '--api-key' 'x' '--model'/)
	assert.throws(() => configSchema.parse({ ...base, solver: { agent: 'pi', piApiKey: 'has space' } }))
	const answer = await withFakePi(
		`printf '%s\\n' "$@" | grep -qx -- '--api-key' && printf '%s\\n' '${piEvent('message_end', {
			role: 'assistant',
			stopReason: 'stop',
			content: [{ type: 'text', text: 'keyed' }],
		})}'`,
		() => runOneShot({ agent: 'pi', model: 'anthropic/claude-haiku-4-5', prompt: 'x', piApiKey: 'x' }),
	)
	assert.equal(answer, 'keyed')
})

function piEvent(type: string, message?: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
	return JSON.stringify(message ? { type, message, ...extra } : { type, ...extra })
}

/** Run runOneShot against a fake `pi` whose body is `script` (sh). */
async function withFakePi<T>(script: string, run: () => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), 'helm-pi-fake-'))
	const executable = join(dir, 'pi')
	writeFileSync(executable, `#!/bin/sh\ncat > /dev/null\n${script}\n`)
	chmodSync(executable, 0o755)
	const previousPath = process.env.PATH
	process.env.PATH = `${dir}:${previousPath ?? ''}`
	try {
		return await run()
	} finally {
		process.env.PATH = previousPath
		rmSync(dir, { recursive: true, force: true })
	}
}

test('Pi helper one-shot stops at the first provider error instead of waiting through retries', async t => {
	const warnings: string[] = []
	t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.join(' ')))
	const error = 'xai API error (429): Too many requests for model grok-4.7. Requests per Minute (actual/limit): 0/0.'
	const lines = [
		piEvent('message_end', { role: 'assistant', stopReason: 'error', content: [], errorMessage: error }),
		piEvent('auto_retry_start', undefined, { attempt: 1, maxAttempts: 8, delayMs: 2000, errorMessage: error }),
	]
	const started = Date.now()
	const answer = await withFakePi(`printf '%s\\n' '${lines.join("' '")}'\nexec sleep 30`, () =>
		runOneShot({ agent: 'pi', model: 'xai/grok-4.7', prompt: 'name this branch', timeoutMs: 20_000 }),
	)
	assert.equal(answer, null)
	assert.ok(Date.now() - started < 10_000, 'the helper did not wait for its timeout')
	assert.ok(
		warnings.some(line => line.includes('pi one-shot (xai/grok-4.7) stopped on a model error: xai API error (429)')),
		`the provider error is logged: ${warnings.join(' | ')}`,
	)
})

test('Pi helper one-shot reports a non-retryable model error that exits cleanly', async t => {
	const warnings: string[] = []
	t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.join(' ')))
	const line = piEvent('message_end', {
		role: 'assistant',
		stopReason: 'error',
		content: [],
		errorMessage: 'OAuth refresh failed for anthropic\u001b[31m',
	})
	const answer = await withFakePi(`printf '%s\\n' '${line}'`, () =>
		runOneShot({ agent: 'pi', model: 'anthropic/claude-haiku-4-5', prompt: 'x' }),
	)
	assert.equal(answer, null)
	const logged = warnings.find(entry => entry.includes('stopped on a model error'))
	assert.ok(logged?.includes('OAuth refresh failed for anthropic'))
	const providerText = logged?.slice(logged.indexOf('model error:')) ?? ''
	assert.ok(!providerText.includes('\u001b'), 'control characters are stripped from the logged provider text')
})

test('Pi one-shot stream reads split events and keeps the last finished assistant answer', () => {
	const stream = new PiOneShotStream()
	const text = [
		piEvent('message_end', { role: 'user', content: [{ type: 'text', text: 'ignored' }] }),
		'not json',
		piEvent('message_end', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: ' first ' }] }),
		piEvent('message_end', {
			role: 'assistant',
			stopReason: 'stop',
			content: [
				{ type: 'text', text: 'Branch:' },
				{ type: 'thinking', thinking: 'hmm' },
				{ type: 'text', text: 'feat/ok-ř' },
			],
		}),
	].join('\n')
	// One byte at a time: every split lands inside a line, and one inside the two-byte 'ř'.
	for (const byte of Buffer.from(text, 'utf8')) stream.push(Buffer.from([byte]))
	stream.end()
	assert.equal(stream.answer, 'Branch:\nfeat/ok-ř')
	assert.equal(stream.providerError, null)
})

test('Pi one-shot stream refuses a cut-off answer', () => {
	const stream = new PiOneShotStream()
	stream.push(
		Buffer.from(
			piEvent('message_end', {
				role: 'assistant',
				stopReason: 'length',
				content: [{ type: 'text', text: 'Kubo v mobilní apl' }],
			}),
		),
	)
	stream.end()
	assert.equal(stream.answer, null)
	assert.equal(stream.providerError, null)
})

test('Pi one-shot stream stops at auto_retry_start on its own', () => {
	const stream = new PiOneShotStream()
	assert.throws(() =>
		stream.push(Buffer.from(`${piEvent('auto_retry_start', undefined, { attempt: 1, errorMessage: 'overloaded' })}\n`)),
	)
	assert.equal(stream.providerError, 'overloaded')
	assert.throws(() => stream.push(Buffer.from('more')), 'later output keeps stopping the process')
})

test('Pi one-shot stream skips an oversized event without losing the next one', () => {
	const stream = new PiOneShotStream()
	const huge = piEvent('message_end', {
		role: 'assistant',
		stopReason: 'stop',
		content: [{ type: 'text', text: 'x'.repeat(1024 * 1024) }],
	})
	for (let offset = 0; offset < huge.length; offset += 64 * 1024)
		stream.push(Buffer.from(huge.slice(offset, offset + 64 * 1024)))
	stream.push(Buffer.from('\n'))
	assert.equal(stream.answer, null, 'a valid but oversized answer is never read')
	stream.push(
		Buffer.from(
			`${piEvent('message_end', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] })}\n`,
		),
	)
	stream.end()
	assert.equal(stream.answer, 'ok')
})
