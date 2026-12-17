import assert from 'node:assert/strict'
import { test } from 'node:test'
import warmModule from '../app/src/terminal-warm.ts'
import type { WarmProcess, WarmSpawn } from '../app/src/terminal-warm.ts'

const { TerminalWarmPool } = warmModule

class FakeProcess implements WarmProcess {
	readonly data: Array<(data: string) => void> = []
	readonly exits: Array<(exitCode: number) => void> = []
	killed = false
	resized: Array<{ cols: number; rows: number }> = []

	resize(cols: number, rows: number): void {
		this.resized.push({ cols, rows })
	}

	kill(): void {
		this.killed = true
		for (const listener of this.exits) listener(0)
	}

	onData(listener: (data: string) => void): () => void {
		this.data.push(listener)
		return () => {
			const index = this.data.indexOf(listener)
			if (index >= 0) this.data.splice(index, 1)
		}
	}

	onExit(listener: (exitCode: number) => void): () => void {
		this.exits.push(listener)
		return () => {
			const index = this.exits.indexOf(listener)
			if (index >= 0) this.exits.splice(index, 1)
		}
	}

	emit(data: string): void {
		for (const listener of [...this.data]) listener(data)
	}
}

function pool() {
	const killed: string[] = []
	const procs: FakeProcess[] = []
	let next = 0
	const ready: Array<() => void> = []
	const retries: Array<() => void> = []
	let enabled = true
	let cwd = '/work'
	let token = 'work:1'
	const value = new TerminalWarmPool({
		enabled: () => enabled,
		cwd: () => cwd,
		profileToken: () => token,
		spawn: () => {
			const proc = new FakeProcess()
			procs.push(proc)
			next += 1
			return { sessionId: `s${next}`, proc } satisfies WarmSpawn
		},
		killSession: sessionId => {
			killed.push(sessionId)
		},
		scheduleReady: callback => {
			ready.push(callback)
			return {
				cancel: () => {
					const index = ready.indexOf(callback)
					if (index >= 0) ready.splice(index, 1)
				},
			}
		},
		scheduleRetry: callback => {
			retries.push(callback)
			return {
				cancel: () => {
					const index = retries.indexOf(callback)
					if (index >= 0) retries.splice(index, 1)
				},
			}
		},
	})
	return {
		value,
		killed,
		procs,
		ready,
		retries,
		setEnabled: (nextEnabled: boolean) => {
			enabled = nextEnabled
		},
		setCwd: (nextCwd: string) => {
			cwd = nextCwd
		},
		setToken: (nextToken: string) => {
			token = nextToken
		},
	}
}

test('a prestarted shell stays unclaimed until New terminal takes it', () => {
	const harness = pool()
	harness.value.ensure()
	assert.deepEqual(harness.value.unclaimedSessionIds(), ['s1'])
	harness.procs[0]?.emit('prompt')
	harness.ready[0]?.()
	const claimed = harness.value.claim('work:1', '/work')
	assert.equal(claimed?.sessionId, 's1')
	assert.deepEqual(harness.value.unclaimedSessionIds(), ['s2'])
})

test('a prestarted shell is claimable only after startup output goes quiet', () => {
	const harness = pool()
	harness.value.ensure()
	assert.equal(harness.value.claim('work:1', '/work'), null)
	harness.procs[0]?.emit('prompt')
	assert.equal(harness.value.claim('work:1', '/work'), null)
	harness.ready[0]?.()
	const claimed = harness.value.claim('work:1', '/work')
	assert.equal(claimed?.sessionId, 's1')
	assert.equal(claimed?.prelude, 'prompt')
	assert.equal(harness.procs[0]?.data.length, 0)
	assert.equal(harness.procs.length, 2)
})

test('a cwd or profile change kills the unclaimed shell instead of handing it over', () => {
	const harness = pool()
	harness.value.ensure()
	harness.procs[0]?.emit('old')
	harness.ready[0]?.()
	harness.setCwd('/other')
	assert.equal(harness.value.claim('work:1', '/other'), null)
	assert.equal(harness.procs[0]?.killed, true)
	assert.deepEqual(harness.killed, ['s1'])
	assert.equal(harness.procs.length, 2)
	assert.equal(harness.procs[1]?.killed, false)
})

test('discard kills the unclaimed shell and does not respawn it', () => {
	const harness = pool()
	harness.value.ensure()
	harness.value.discard()
	assert.equal(harness.procs[0]?.killed, true)
	assert.deepEqual(harness.killed, ['s1'])
	assert.equal(harness.retries.length, 0)
	assert.equal(harness.procs.length, 1)
})

test('an unexpected exit retries later instead of spinning', () => {
	const harness = pool()
	harness.value.ensure()
	for (const listener of harness.procs[0]?.exits ?? []) listener(0)
	assert.equal(harness.procs.length, 1)
	assert.equal(harness.retries.length, 1)
	harness.retries[0]?.()
	assert.equal(harness.procs.length, 2)
})

// Terminal host routing (app/src/terminal-host-main.ts): the master comes from the host, so spawn is asynchronous.
function asyncPool() {
	const killed: string[] = []
	const procs: FakeProcess[] = []
	const starts: Array<{
		cwd: string
		resolve: (spawn: WarmSpawn) => void
		reject: (error: Error) => void
	}> = []
	const ready: Array<() => void> = []
	let cwd = '/work'
	let next = 0
	const value = new TerminalWarmPool({
		enabled: () => true,
		cwd: () => cwd,
		profileToken: () => 'work:1',
		spawn: spawnCwd => {
			next += 1
			const sessionId = `a${next}`
			value.reserveUnclaimed(sessionId)
			return new Promise<WarmSpawn>((resolve, reject) => {
				starts.push({ cwd: spawnCwd, resolve, reject })
			})
		},
		killSession: sessionId => {
			killed.push(sessionId)
		},
		scheduleReady: callback => {
			ready.push(callback)
			return { cancel: () => {} }
		},
		scheduleRetry: () => ({ cancel: () => {} }),
	})
	const finish = (index: number) => {
		const proc = new FakeProcess()
		procs.push(proc)
		starts[index]?.resolve({ sessionId: `a${index + 1}`, proc })
		return proc
	}
	return {
		value,
		killed,
		procs,
		starts,
		ready,
		finish,
		setCwd: (nextCwd: string) => {
			cwd = nextCwd
		},
	}
}

const settle = () => new Promise(done => setImmediate(done))

test('an asynchronous start is never doubled while it runs, and a claim meanwhile gets nothing', async () => {
	const harness = asyncPool()
	harness.value.ensure()
	harness.value.ensure()
	assert.equal(harness.starts.length, 1)
	assert.deepEqual(harness.value.unclaimedSessionIds(), ['a1'])
	assert.equal(harness.value.claim('work:1', '/work'), null)
	assert.equal(harness.starts.length, 1, 'claim while pending starts nothing new')
	const proc = harness.finish(0)
	await settle()
	proc.emit('prompt')
	harness.ready[0]?.()
	const claimed = harness.value.claim('work:1', '/work')
	assert.equal(claimed?.sessionId, 'a1')
	assert.equal(claimed?.prelude, 'prompt')
	// The claim starts the next one (asynchronously, once).
	assert.equal(harness.starts.length, 2)
})

test('discard cancels a start in flight: its late shell is killed and never handed out', async () => {
	const harness = asyncPool()
	harness.value.ensure()
	harness.value.discard()
	assert.deepEqual(harness.killed, [], 'nothing to kill until the start answers')
	// A new start may begin right away (e.g. after a cwd change): it is not blocked by the cancelled one.
	harness.setCwd('/other')
	harness.value.ensure()
	assert.equal(harness.starts.length, 2)
	assert.equal(harness.starts[1]?.cwd, '/other')
	const late = harness.finish(0)
	await settle()
	assert.equal(late.killed, true)
	assert.deepEqual(harness.killed, ['a1'])
	assert.deepEqual(harness.value.unclaimedSessionIds(), ['a2'], 'the late id leaves the unclaimed set')
	const current = harness.finish(1)
	await settle()
	current.emit('$ ')
	harness.ready[0]?.()
	assert.equal(harness.value.claim('work:1', '/other')?.sessionId, 'a2')
	assert.equal(current.killed, false)
})

test('a failed asynchronous start adopts nothing, keeps its id hidden from restore and allows a new start', async () => {
	const harness = asyncPool()
	harness.value.ensure()
	harness.starts[0]?.reject(new Error('Terminal host unavailable: The terminal host is not running.'))
	await settle()
	assert.deepEqual(harness.value.unclaimedSessionIds(), ['a1'], 'a master may still appear for it')
	assert.equal(harness.value.claim('work:1', '/work'), null)
	assert.equal(harness.starts.length, 2, 'the claim asked for a new one')
	// A definite refusal (nothing created) gives the id back; the shell being handed out never is.
	harness.value.releaseUnclaimed('a1')
	assert.deepEqual(harness.value.unclaimedSessionIds(), ['a2'])
	const proc = harness.finish(1)
	await settle()
	harness.value.releaseUnclaimed('a2')
	assert.deepEqual(harness.value.unclaimedSessionIds(), ['a2'])
	assert.equal(proc.killed, false)
})

test('a synchronous spawn (legacy dtach -A routing) still adopts at once', () => {
	const harness = pool()
	harness.value.ensure()
	assert.equal(harness.procs.length, 1)
	assert.deepEqual(harness.value.unclaimedSessionIds(), ['s1'])
})
