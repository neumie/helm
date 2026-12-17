// A Topic question bound to an agent's terminal closes by itself when Jakub answers that agent there
// (terminal-prompts.ts says which prompts are his, TopicTerminalAnswers closes the questions).
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DB } from '../src/db/client.js'
import { claudeProjectDir } from '../src/provider-files/claude-transcripts.js'
import { SIGNAL_ASK_ANSWERED_REASON } from '../src/signals/store.js'
import { createClaudeTerminalReader } from '../src/topics/claude-session.js'
import { fileQuestionAsk, topicQuestionAskKey } from '../src/topics/signals-bridge.js'
import { TOPIC_TERMINAL_ANSWER_NOTE } from '../src/topics/store.js'
import { TopicTerminalAnswers, coversQuestion } from '../src/topics/terminal-answers.js'
import {
	type TerminalPromptReader,
	type TerminalTranscript,
	createTerminalPromptReader,
} from '../src/topics/terminal-prompt-reader.js'
import {
	type JakubPrompt,
	type TerminalPrompt,
	answeringPrompts,
	answersCertainly,
	asksBack,
	coverageStart,
	jakubPromptsOfLines,
	promptNotByJakub,
	questionLines,
	scanTranscript,
	terminalPromptOfLine,
} from '../src/topics/terminal-prompts.js'

const TERM = '15cfdfc1-aaaa-4bbb-8ccc-0123456789ab'
const OTHER = '801ebabc-aaaa-4bbb-8ccc-0123456789ab'
const SID = '41d601cc-1fd4-479d-9a03-3912d32c6056'
const T0 = new Date('2026-12-16T10:00:00.000Z')
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000)

/** One Claude Code user record as a transcript line. */
function userLine(text: string | unknown[], when: Date, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({
		type: 'user',
		uuid: `u-${when.getTime()}-${Math.random()}`,
		timestamp: when.toISOString(),
		isSidechain: false,
		promptSource: 'typed',
		origin: { kind: 'human' },
		message: { role: 'user', content: text },
		...extra,
	})
}

function assistantLine(text: string, when: Date): string {
	return JSON.stringify({
		type: 'assistant',
		uuid: `a-${when.getTime()}`,
		timestamp: when.toISOString(),
		message: { role: 'assistant', content: [{ type: 'text', text }] },
	})
}

test('promptNotByJakub: his own words count, pastes and dock replies too', () => {
	assert.equal(promptNotByJakub('B2. jen mi teda teď příjde divný…'), null)
	assert.equal(promptNotByJakub('1. ne\n2. ano, jen u kritických'), null)
	// A Wispr Flow dictation arrives as a paste with nothing typed around it.
	assert.equal(promptNotByJakub('<pasted_content id="ab12">Chci variantu C.</pasted_content id="ab12">'), null)
	assert.equal(promptNotByJakub('[Image #12] tady místo smluvní demontáže chceme datum aktivity'), null)
	// A path with his user name is not Jakub in the third person.
	assert.equal(promptNotByJakub('koukni na /Users/jakubneumann/x.md'), null)
})

test('promptNotByJakub: relays, Helm deliveries and automatic messages are not his', () => {
	const cases: [string, string][] = [
		['Přečti si a proveď brief: /Users/x/brief.md', 'dispatcher'],
		['Přečti si a proveď: /tmp/msg.md', 'dispatcher'],
		['Jakub rozhodl: varianta B.', 'dispatcher'],
		['Doplnění od Jakuba (dispečer): ještě X', 'dispatcher'],
		['Doplnění od dispečera: spec je upravená', 'dispatcher'],
		['Dispatcher: Jakubovy odpovědi v /tmp/x.md', 'dispatcher'],
		['(dispečer) Počítač se restartoval', 'dispatcher'],
		['Dispečer, Jakubova odpověď: „Ten mail neposílat.“', 'dispatcher'],
		['Jsi agent ve worktree JVS a reportuješ mně', 'dispatcher'],
		['Další kolo od Jakuba (po F2 B): polish', 'dispatcher'],
		['Quality gate kolo 1 je hotové: NEPROŠLO.', 'dispatcher'],
		['Doplnění k polish kolu: Jakubova laťka je APPLE GRADE.', 'dispatcher'],
		['Jakub answered your question #12 in Helm topic "Údržba" (udrzba).\n\nQuestion: <external>x</external>', 'helm'],
		['Jakub answered your Signals ask #77.\n\nYour ask, as filed: <external>x</external>', 'helm'],
		['Someone other than Jakub answered your question #3 in Helm topic "X"', 'helm'],
		['Podívej se na tohle vlákno:\n<external>GitHub review</external>', 'helm'],
		['<task-notification><task-id>x</task-id></task-notification>', 'automatic'],
		['<system-reminder>x</system-reminder>', 'automatic'],
		['<command-message>review</command-message><command-name>/review</command-name>', 'automatic'],
		['<local-command-stdout>ok</local-command-stdout>', 'automatic'],
		['This session is being continued from a previous conversation that ran out of context.', 'automatic'],
		['Stop hook feedback:\nset the Okena status', 'automatic'],
		['[Request interrupted by user]', 'interrupt'],
		['/compact', 'command'],
		['   ', 'empty'],
	]
	for (const [text, reason] of cases) assert.equal(promptNotByJakub(text), reason, text)
})

test('terminalPromptOfLine: only main-thread human prompts, queued ones too', () => {
	assert.equal(terminalPromptOfLine(userLine('ano', at(1)))?.text, 'ano')
	assert.equal(terminalPromptOfLine(userLine([{ type: 'text', text: 'B' }], at(1)))?.text, 'B')
	assert.equal(terminalPromptOfLine(userLine('x', at(1), { isSidechain: true })), null)
	assert.equal(terminalPromptOfLine(userLine('x', at(1), { isMeta: true })), null)
	assert.equal(terminalPromptOfLine(userLine('summary', at(1), { isCompactSummary: true, origin: null })), null)
	assert.equal(terminalPromptOfLine(userLine('x', at(1), { origin: { kind: 'task-notification' } })), null)
	assert.equal(terminalPromptOfLine(userLine('x', at(1), { promptSource: 'sdk' })), null)
	assert.equal(terminalPromptOfLine(userLine([{ type: 'tool_result', content: 'ok' }], at(1))), null)
	assert.equal(terminalPromptOfLine(assistantLine('hi', at(1))), null)
	assert.equal(terminalPromptOfLine('{'), null)
	// Okena's MCP channel wraps the prompt it delivers.
	const channel = userLine('<channel source="okena">Chci A</channel>', at(1), { origin: { kind: 'channel' } })
	assert.equal(terminalPromptOfLine(channel)?.text, 'Chci A')
	const queued = JSON.stringify({
		type: 'attachment',
		uuid: 'q1',
		timestamp: at(2).toISOString(),
		attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'a ještě C', origin: { kind: 'human' } },
	})
	assert.deepEqual(terminalPromptOfLine(queued), { uuid: 'q1', at: at(2).getTime(), text: 'a ještě C' })
	const lines = [userLine('Přečti si a proveď brief: /x', at(1)), userLine('ano, B', at(2)), assistantLine('ok', at(3))]
	assert.deepEqual(
		jakubPromptsOfLines(lines).map(p => p.text),
		['ano, B'],
	)
})

test('answeringPrompts: each question takes the first of his prompts after it', () => {
	const prompt = (minutes: number, text: string): TerminalPrompt => ({
		uuid: text,
		at: at(minutes).getTime(),
		text,
	})
	const questions = [
		{ id: 1, askedAt: at(0).toISOString() },
		{ id: 2, askedAt: at(5).toISOString() },
		{ id: 3, askedAt: at(20).toISOString() },
	]
	const matched = answeringPrompts(questions, [prompt(10, 'B'), prompt(2, 'A'), prompt(3, 'A2')])
	assert.deepEqual(
		matched.map(m => [m.question.id, m.prompt.text]),
		[
			[1, 'A'],
			[2, 'B'],
		],
	)
})

function withDb(run: (db: DB) => Promise<void>) {
	return async () => {
		const root = mkdtempSync(join(tmpdir(), 'helm-topic-term-'))
		const db = new DB(join(root, 'helm.db'), 'alpha')
		try {
			await run(db)
		} finally {
			db.close()
			rmSync(root, { recursive: true, force: true })
		}
	}
}

/** A question for Jakub bound to a terminal, with its Signals ask filed as the route does. */
function askBound(db: DB, text: string, when: Date, terminal = TERM, slug = 'udrzba') {
	const topic = db.topics.get(slug) ?? db.topics.create({ slug, title: 'Údržba', by: 'dispatcher' }, at(-60))
	const question = db.topics.ask(slug, { text, for: 'jakub', by: 'P6 agent', terminal }, when)
	fileQuestionAsk(db, topic, question, when)
	return db.topics.question(question.id) ?? question
}

/** A reader that shows fixed prompts for each terminal's session. */
function fakeReader(byTerminal: Record<string, Partial<TerminalTranscript> | null>): TerminalPromptReader {
	return {
		read: async terminal => {
			const shown = byTerminal[terminal]
			if (!shown) return null
			return { sessionId: SID, coveredFrom: at(-30).getTime(), prompts: [], ...shown }
		},
	}
}

/** One of Jakub's prompts; by default after an agent message that asked one thing, no other prompt between. */
const p = (minutes: number, text: string, extra: Partial<JakubPrompt> = {}): JakubPrompt => ({
	uuid: `${minutes}`,
	at: at(minutes).getTime(),
	text,
	agentQuestions: 1,
	previousPromptAt: null,
	...extra,
})

test(
	'answerFromTerminal: answered as Jakub, nothing delivered back, one topic.answer, Signals ask closed',
	withDb(async db => {
		const question = askBound(db, 'Varianta B, nebo C?', at(0))
		const since = db.events.after(0).at(-1)?.id ?? 0
		const service = new TopicTerminalAnswers(db, fakeReader({ [TERM]: { prompts: [p(5, 'C, a rychle.')] } }), {
			now: () => at(10),
		})
		const answered = await service.tick()
		assert.deepEqual(
			answered.map(q => q.id),
			[question.id],
		)
		const stored = db.topics.question(question.id)
		assert.equal(stored?.state, 'answered')
		assert.equal(stored?.answer, `C, a rychle.\n\n${TOPIC_TERMINAL_ANSWER_NOTE}`)
		assert.equal(stored?.resolvedBy, 'Jakub')
		assert.equal(stored?.resolvedAt, at(5).toISOString())
		// The agent already has the prompt: nothing is queued for typing.
		assert.equal(stored?.delivery, null)
		assert.deepEqual(db.topics.dueDeliveries(at(60)), [])
		const events = db.events.after(since)
		assert.deepEqual(
			events.map(e => e.kind),
			['topic.answer'],
		)
		assert.equal(events[0]?.author, 'Jakub')
		assert.equal(events[0]?.question, question.id)
		assert.equal(events[0]?.detail.deliver, false)
		assert.equal(events[0]?.detail.via, 'terminal')
		const ask = db.signals.getAskByKey(topicQuestionAskKey('udrzba', question.id))
		assert.equal(ask?.state, 'done')
		assert.equal(ask?.note, SIGNAL_ASK_ANSWERED_REASON)
		const history = db.topics.events(question.topicId).filter(e => e.kind === 'answer')
		assert.equal(history.length, 1)
		assert.equal(history[0]?.source, 'Jakub')
		assert.equal(history[0]?.context, 'Varianta B, nebo C?')
		// Nothing more to do on the next check.
		assert.deepEqual(await service.tick(), [])
	}),
)

test(
	'a prompt before the question, or only relays and automatic messages, leave it open',
	withDb(async db => {
		const question = askBound(db, 'Zrušit Obhlídku?', at(0))
		const service = new TopicTerminalAnswers(db, fakeReader({ [TERM]: { prompts: [p(-5, 'ano'), p(-1, 'B')] } }), {
			now: () => at(10),
		})
		assert.deepEqual(await service.tick(), [])
		assert.equal(db.topics.question(question.id)?.state, 'open')
		// The reader keeps only Jakub's prompts; relays never reach the matcher.
		const lines = [
			userLine('Přečti si a proveď brief: /x', at(2)),
			userLine('<task-notification>done</task-notification>', at(3)),
			userLine('This session is being continued from a previous conversation.', at(4)),
			userLine('Jakub answered your question #9 in Helm topic "X"\n<external>q</external>', at(5)),
		]
		const relaysOnly = new TopicTerminalAnswers(db, fakeReader({ [TERM]: { prompts: jakubPromptsOfLines(lines) } }), {
			now: () => at(10),
		})
		assert.deepEqual(await relaysOnly.tick(), [])
		assert.equal(db.topics.question(question.id)?.state, 'open')
	}),
)

test(
	'several questions on one terminal: none closes, each asked before the prompt is marked once, later ones not',
	withDb(async db => {
		const q1 = askBound(db, 'Otázka 1?', at(0))
		const q2 = askBound(db, 'Otázka 2?', at(1))
		const q3 = askBound(db, 'Otázka 3?', at(9))
		const elsewhere = askBound(db, 'Jiný agent?', at(0), OTHER, 'jvs')
		const since = db.events.after(0).at(-1)?.id ?? 0
		const service = new TopicTerminalAnswers(
			db,
			fakeReader({ [TERM]: { prompts: [p(5, '1. ne 2. ano', { agentQuestions: 2 })] } }),
			{ now: () => at(10) },
		)
		assert.deepEqual(await service.tick(), [])
		assert.deepEqual(await service.tick(), [])
		for (const q of [q1, q2, q3, elsewhere]) assert.equal(db.topics.question(q.id)?.state, 'open')
		const notes = db.events.after(since).filter(e => e.kind === 'topic.note')
		assert.deepEqual(notes.map(e => e.detail.question).sort(), [q1.id, q2.id].sort(), 'one note per question, once')
		assert.ok(notes.every(e => e.author === 'helm' && e.detail.via === 'terminal'))
		const history = db.topics.events(db.topics.require('udrzba').id).filter(e => e.kind === 'note')
		assert.equal(history.length, 2)
		assert.match(history[0]?.text ?? '', /^Jakub replied in the agent’s terminal; the question stays open/)
		assert.notEqual(db.signals.getAskByKey(topicQuestionAskKey('udrzba', q1.id))?.state, 'done')
	}),
)

test(
	'a new session in the pane, a transcript not read back to the question, or another session never answers it',
	withDb(async db => {
		const question = askBound(db, 'Merge?', at(0))
		// The transcript starts after the question: a new agent (or /clear) took the pane over.
		const fresh = new TopicTerminalAnswers(
			db,
			fakeReader({ [TERM]: { coveredFrom: at(2).getTime(), prompts: [p(5, 'ano')] } }),
			{ now: () => at(10) },
		)
		assert.deepEqual(await fresh.tick(), [])
		assert.equal(db.topics.question(question.id)?.state, 'open')
		assert.equal(coversQuestion({ sessionId: SID, coveredFrom: null, prompts: [] }, at(0).toISOString()), false)
		// A question asked with --deliver names the asking session: only that one answers it.
		const topic = db.topics.require('udrzba')
		const bound = db.topics.ask(
			'udrzba',
			{
				text: 'Session?',
				for: 'jakub',
				by: 'agent',
				terminal: OTHER,
				session: 'aaaaaaaa-0000-4000-8000-000000000000',
			},
			at(1),
		)
		fileQuestionAsk(db, topic, bound, at(1))
		const other = new TopicTerminalAnswers(
			db,
			fakeReader({ [TERM]: { prompts: [p(5, 'ano')] }, [OTHER]: { prompts: [p(5, 'ano')] } }),
			{ now: () => at(10) },
		)
		const answered = await other.tick()
		assert.deepEqual(
			answered.map(q => q.id),
			[question.id],
		)
		assert.equal(db.topics.question(bound.id)?.state, 'open')
	}),
)

test(
	'answerFromTerminal refuses what is no longer open or not bound to that terminal; a failing read changes nothing',
	withDb(async db => {
		const question = askBound(db, 'Ano?', at(0))
		assert.equal(db.topics.answerFromTerminal(question.id, OTHER, 'ano', at(5), at(10)), null)
		assert.equal(db.topics.answerFromTerminal(question.id, TERM, 'ano', at(-1), at(10)), null)
		assert.equal(db.topics.answerFromTerminal(question.id, TERM, '   ', at(5), at(10)), null)
		db.topics.drop(question.id, undefined, 'dispatcher', at(3))
		assert.equal(db.topics.answerFromTerminal(question.id, TERM, 'ano', at(5), at(10)), null)
		assert.equal(db.topics.question(question.id)?.state, 'dropped')

		const open = askBound(db, 'Ne?', at(0))
		const failing = new TopicTerminalAnswers(db, { read: async () => Promise.reject(new Error('boom')) })
		assert.deepEqual(await failing.tick(), [])
		assert.equal(db.topics.question(open.id)?.state, 'open')
	}),
)

test('createTerminalPromptReader: reads the pane’s session transcript, then only what was appended', async () => {
	const root = mkdtempSync(join(tmpdir(), 'helm-terminal-prompts-'))
	try {
		const cwd = '/code/x'
		mkdirSync(join(root, 'sessions'), { recursive: true })
		mkdirSync(join(root, 'projects', claudeProjectDir(cwd)), { recursive: true })
		const started = Date.parse('Wed Dec 16 09:00:00 2026')
		writeFileSync(
			join(root, 'sessions', '4411.json'),
			JSON.stringify({ pid: 4411, sessionId: SID, cwd, startedAt: started + 500, kind: 'interactive' }),
		)
		const path = join(root, 'projects', claudeProjectDir(cwd), `${SID}.jsonl`)
		writeFileSync(
			path,
			`${[
				JSON.stringify({ type: 'mode', mode: 'default' }),
				userLine('Přečti si a proveď brief: /x', at(-20)),
				assistantLine('Hotovo, otázka v Topics.', at(-10)),
				userLine('ano', at(-5)),
			].join('\n')}\n`,
		)
		const terminals = createClaudeTerminalReader({
			roots: [root],
			processes: async () => new Map([[4411, { startedAt: started, terminal: TERM }]]),
		})
		const reader = createTerminalPromptReader({ terminals })
		const first = await reader.read(TERM.toUpperCase())
		assert.equal(first?.sessionId, SID)
		assert.equal(first?.coveredFrom, at(-20).getTime())
		assert.deepEqual(
			first?.prompts.map(p => p.text),
			['ano'],
		)
		assert.equal(await reader.read(OTHER), null)
		appendFileSync(path, `${userLine('a ještě C', at(3))}\n`)
		const second = await reader.read(TERM)
		assert.deepEqual(
			second?.prompts.map(p => p.text),
			['ano', 'a ještě C'],
		)
		assert.equal(second?.coveredFrom, at(-20).getTime())
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('review fixes: send time of a queued prompt, paste markers, screenshots, other Jakubs, job paths', () => {
	// Queued while the agent worked: written after the question, sent before it.
	const queued = userLine('a ještě oprav X', at(5), { promptSource: 'queued', sentAtMs: at(-1).getTime() })
	assert.equal(terminalPromptOfLine(queued)?.at, at(-1).getTime())
	// A dictation is stored as his words, without Claude Code's paste markers.
	const pasted = userLine('\n\n<pasted_content id="045a">\nVarianta B\n</pasted_content id="045a">', at(5))
	assert.deepEqual(
		jakubPromptsOfLines([pasted]).map(p => p.text),
		['Varianta B'],
	)
	// A screenshot alone: Okena types its temp path, Claude Code may record an image block only.
	assert.equal(promptNotByJakub('/var/folders/q_/x/T/okena-paste-1a2b.png'), null)
	assert.equal(terminalPromptOfLine(userLine([{ type: 'image', source: {} }], at(1)))?.text, '[Image]')
	// Another Jakub by surname is not a relay; the dispatcher's job folder is.
	assert.equal(promptNotByJakub('Jakub Kříž mi teď poslal email, odpověz mu'), null)
	assert.equal(promptNotByJakub('pošli to na jakub@example.com'), null)
	assert.equal(
		promptNotByJakub('Přečti brief /Users/j/.claude/jobs/849d411f/tmp/brief-x.md a proveď ho.'),
		'dispatcher',
	)
	assert.equal(promptNotByJakub('Read and follow /tmp/msg.md'), 'dispatcher')
})

test('coverageStart: top-level times of conversation records only, erring late mid-file', () => {
	const snapshot = JSON.stringify({ type: 'file-history-snapshot', snapshot: { timestamp: at(-600).toISOString() } })
	const lines = [snapshot, assistantLine('a', at(1)), userLine('b', at(3)), assistantLine('c', at(2))]
	assert.equal(coverageStart(lines), at(3).getTime())
	// From the file's beginning: the session's first record.
	assert.equal(coverageStart(lines, true), at(1).getTime())
	assert.equal(coverageStart([snapshot]), null)
})

test(
	'a catch-up never moves the topic back in time; closed topics are not looked at',
	withDb(async db => {
		const question = askBound(db, 'Ano?', at(0))
		db.topics.log('udrzba', { kind: 'note', text: 'Pozdější poznámka', by: 'dispatcher' }, at(30))
		const before = db.topics.require('udrzba').updatedAt
		db.topics.answerFromTerminal(question.id, TERM, 'ano', at(5), at(40))
		const after = db.topics.require('udrzba').updatedAt
		assert.ok(after >= before, `${after} < ${before}`)
		assert.equal(db.topics.question(question.id)?.resolvedAt, at(5).toISOString())

		const other = askBound(db, 'Jiné?', at(0), TERM, 'hotove')
		db.topics.update('hotove', { status: 'done', dropOpen: [other.id] }, at(1))
		assert.ok(!db.topics.openTerminalQuestions().some(q => q.id === other.id))
	}),
)

test('answersCertainly: only one question, asked in the latest exchange, one thing asked, no asking back', () => {
	const asked = at(0).getTime()
	assert.equal(answersCertainly(p(5, 'B'), asked, 1), true)
	assert.equal(answersCertainly(p(5, 'B'), asked, 2), false, 'two open questions')
	assert.equal(answersCertainly(p(5, 'B', { agentQuestions: 2 }), asked, 1), false, 'the agent asked two things')
	assert.equal(answersCertainly(p(5, 'B', { agentQuestions: 0 }), asked, 1), false, 'the agent asked nothing')
	assert.equal(answersCertainly(p(5, 'B', { agentQuestions: null }), asked, 1), false, 'not read')
	assert.equal(answersCertainly(p(5, 'B', { previousPromptAt: at(2).getTime() }), asked, 1), false, 'a later exchange')
	assert.equal(answersCertainly(p(5, 'B', { previousPromptAt: at(-2).getTime() }), asked, 1), true)
	assert.equal(answersCertainly(p(5, '3 nechápu. jak pro víc jeřábů na stavbě?'), asked, 1), false, 'asks back')
	assert.equal(asksBack('Nerozumím tomu'), true)
	assert.equal(asksBack('ano, varianta B'), false)
})

test('questionLines: lines that ask, Markdown and quotes around the mark, never inside code', () => {
	const message = [
		'Bod 1 je hotový.',
		'- **2:** Zrušit v kroku 1 volbu „Změnit konfiguraci jeřábu“?',
		'- **3:** Má jít jeden dodatek pro víc jeřábů?**',
		'```',
		'if (x?) y?',
		'```',
		'Jestli tam cena měla zůstat, vrátím ji.',
	].join('\n')
	assert.equal(questionLines(message), 2)
	assert.equal(questionLines('Hotovo.'), 0)
})

test('scanTranscript: each prompt knows the agent\u2019s last message and the previous prompt, across reads', () => {
	const first = scanTranscript([
		userLine('Přečti si a proveď brief: /x', at(-10)),
		assistantLine('Hotovo. A nebo B?', at(-5)),
	])
	assert.deepEqual(first.prompts, [])
	const next = scanTranscript([userLine('B', at(5))], first.carry)
	assert.equal(next.prompts.length, 1)
	assert.equal(next.prompts[0]?.agentQuestions, 1)
	assert.equal(next.prompts[0]?.previousPromptAt, at(-10).getTime())
	// A relay between the question and Jakub's prompt starts another exchange.
	const relayed = scanTranscript([
		assistantLine('A nebo B?', at(1)),
		userLine('Jakub rozhodl: A', at(2)),
		assistantLine('Dobře. Mám pokračovat?', at(3)),
		userLine('jo', at(4)),
	])
	assert.equal(relayed.prompts[0]?.previousPromptAt, at(2).getTime())
	assert.equal(answersCertainly(relayed.prompts[0] as JakubPrompt, at(0).getTime(), 1), false)
})

test(
	'the two live cases of 2026-12-16 stay open and are marked, a plain one-question answer still closes',
	withDb(async db => {
		// #163/#164: two questions filed after a message asking 2 and 3; Jakub asks back about 3.
		const a = askBound(db, 'Zrušit zaškrtávátko „Změnit konfiguraci“?', at(1))
		const b = askBound(db, 'Jeden dodatek pro víc jeřábů?', at(1))
		const reply = scanTranscript([
			assistantLine('Bod 1 je hotový.\n- **2:** Zrušit volbu?\n- **3:** Jeden dodatek pro víc jeřábů?', at(0)),
			userLine('3 nechápu. jak pro víc jeřábů na stavbě? vždycky to je na jeden projekt.', at(5)),
		]).prompts
		// #156: one question, filed after a message asking a design pick AND it; Jakub answers the design pick.
		const m7 = askBound(db, 'M7: předělat stejně jako tab Historie?', at(1), OTHER, 'jvs')
		const pick = scanTranscript([
			assistantLine('1. Který vzhled chceš, A, B, C, nebo D?\n2. M7: mám ho předělat stejně jako tab Historie?', at(0)),
			userLine('to upravit a uložit tam nechceme. ani v jedný variantě.', at(5)),
		]).prompts
		const service = new TopicTerminalAnswers(
			db,
			fakeReader({ [TERM]: { prompts: reply }, [OTHER]: { prompts: pick } }),
			{
				now: () => at(10),
			},
		)
		assert.deepEqual(await service.tick(), [])
		for (const q of [a, b, m7]) assert.equal(db.topics.question(q.id)?.state, 'open')

		// The plain case: the agent asked one thing, it is the only question, Jakub answers.
		const plain = askBound(db, 'Merge?', at(1), OTHER, 'plain')
		const answer = scanTranscript([
			assistantLine('Hotovo. Mám to mergnout?', at(0)),
			userLine('jo, merge', at(5)),
		]).prompts
		db.topics.drop(m7.id, undefined, 'dispatcher', at(6))
		const closing = new TopicTerminalAnswers(db, fakeReader({ [OTHER]: { prompts: answer } }), { now: () => at(10) })
		assert.deepEqual(
			(await closing.tick()).map(q => q.id),
			[plain.id],
		)
	}),
)
