// The read-only Markdown mirror: one `<slug>.md` per topic in `topics.mirrorDir` (e.g. a folder in
// Jakub's Obsidian vault) so vault search and links see topics. Helm's database stays the only
// source: a file carries a `generated: helm-topics` frontmatter key, and a file without it is
// never overwritten. Only stable facts go in (no live worktree/PR state, which would rewrite the
// files every minute). Writes are atomic (temp file + rename) and skipped when nothing changed.

import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type { DB } from '../db/client.js'
import { log } from '../util/logger.js'
import type { Topic, TopicDecision, TopicEvent, TopicLink, TopicQuestion, TopicVisual } from './contract.js'
import { vaultMarkdown } from './mirror-markdown.js'
import { questionIdLabel, topicIdLabel } from './topic-id.js'

export const TOPIC_MIRROR_MARKER = 'generated: helm-topics'
const MIRROR_EVENTS = 40
const FILE_MAX_BYTES = 512 * 1024
const SYNC_INTERVAL_MS = 60_000
const CHANGE_DELAY_MS = 1_000

export interface TopicMirrorInput {
	topic: Topic
	questions: TopicQuestion[]
	decisions: TopicDecision[]
	links: TopicLink[]
	events: TopicEvent[]
	/** Its visuals (the shown ones are listed; never embedded: the images live in Helm, not in the vault). */
	visuals?: TopicVisual[]
}

function yamlString(value: string): string {
	return JSON.stringify(value)
}

function day(iso: string): string {
	return iso.slice(0, 10)
}

/**
 * Untrusted text as inert Markdown for Obsidian: HTML, code spans/fences (a dataviewjs block runs
 * code), links and embeds, comments (%%), math, highlights and tags are escaped, so a field that is
 * a name (title, area, source, link label) reads as written and never becomes markup. The topic's
 * own text (state, Next, questions, answers, decisions, history) stays Markdown: `vaultMarkdown`.
 */
function inline(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/[\\`*_[\]#|~=$%{}!^]/g, '\\$&')
}

/** One Markdown line: no line breaks, escaped. */
function line(text: string): string {
	return inline(text.replace(/\s*\n\s*/g, ' ').trim())
}

/** The topic's state as the Markdown its writer wrote, defused (mirror-markdown.ts). */
function block(text: string): string {
	return vaultMarkdown(text.replace(/\n{3,}/g, '\n\n').trim())
}

/**
 * Topic Markdown as the rest of a list item: its first line on the item's line, the next lines
 * indented under it so lists, quotes and code inside stay in the item.
 */
function item(text: string): string {
	return vaultMarkdown(text.replace(/\n{2,}/g, '\n\n').trim(), { inline: true })
		.split('\n')
		.map((row, index) => (index === 0 || row === '' ? row : `  ${row}`))
		.join('\n')
}

/** An http(s) ref as an autolink: nothing in it can close the brackets. */
function autolink(url: string): string {
	return `<${url.replace(/[<>\s"]/g, char => encodeURIComponent(char))}>`
}

function linkLine(link: TopicLink): string {
	const label = link.label ? ` (${line(link.label)})` : ''
	// Never a code span: Obsidian's Dataview runs `= …` and `$= …` spans as queries and JavaScript.
	const ref = /^https?:\/\//.test(link.ref) ? autolink(link.ref) : line(link.ref)
	return `- ${link.kind}: ${ref}${label}`
}

/** A question's references as a nested list: an autolink each, the label escaped inert after it. */
function questionLinkLines(question: TopicQuestion): string[] {
	return (question.links ?? [])
		.filter(link => /^https?:\/\//.test(link.url))
		.map(link => `  - ${autolink(link.url)}${link.label ? ` (${line(link.label)})` : ''}`)
}

/**
 * A shown visual as one inert line: an image by its label and where to see it (its bytes stay in Helm, so never
 * an embed), a live page as its label and an autolink.
 */
function visualLine(visual: TopicVisual): string {
	const question = visual.questionId === null ? '' : ` (${questionIdLabel(visual.questionId)})`
	if (visual.kind === 'image') return `- ${line(visual.label || 'Image')} (image, open in Helm)${question}`
	const url = visual.url && /^https?:\/\//.test(visual.url) ? autolink(visual.url) : ''
	const label = visual.label ? line(visual.label) : ''
	return `- ${[label, url].filter(Boolean).join(': ') || 'Live page'} (live page)${question}`
}

/** Pure: the file Helm writes for one topic. */
export function renderTopicMirror(input: TopicMirrorInput): string {
	const { topic } = input
	const open = input.questions.filter(question => question.state === 'open')
	const resolved = input.questions.filter(question => question.state !== 'open')
	const out: string[] = [
		'---',
		TOPIC_MIRROR_MARKER,
		`id: ${yamlString(topicIdLabel(topic))}`,
		`slug: ${topic.slug}`,
		`title: ${yamlString(topic.title)}`,
		`area: ${yamlString(topic.area)}`,
		`status: ${topic.status}`,
		`updated: ${topic.updatedAt}`,
		'---',
		'',
		'> Generuje Helm z databáze témat. Needitovat: přepíše se. Změny přes dispatchera (`helm topic`).',
		'',
		`# ${line(topic.title)}`,
		'',
	]
	if (topic.state) out.push(block(topic.state), '')
	if (topic.next) out.push(`**Next:** ${item(topic.next)}`, '')
	if (topic.waitingOn) out.push(`**Waiting on:** ${line(topic.waitingOn)}`, '')
	if (open.length) {
		out.push('## Open questions', '')
		for (const question of open) {
			const source = question.source ? ` (${line(question.source)})` : ''
			out.push(`- [ ] ${questionIdLabel(question)} for ${question.for}${source}: ${item(question.text)}`)
			out.push(...questionLinkLines(question))
		}
		out.push('')
	}
	if (input.decisions.length) {
		out.push('## Decisions', '')
		for (const decision of input.decisions) {
			const source = decision.source ? ` (${line(decision.source)})` : ''
			const who = decision.decidedBy ? ` · ${line(decision.decidedBy)}` : ''
			out.push(`- ${day(decision.at)}${source}${who}: ${item(decision.text)}`)
			// Older decisions have no question.
			if (decision.question) out.push(`  *Question:* ${line(decision.question)}`)
		}
		out.push('')
	}
	if (resolved.length) {
		out.push('## Answered questions', '')
		for (const question of resolved) {
			const outcome = question.state === 'answered' ? `→ ${item(question.answer ?? '')}` : '(dropped)'
			out.push(
				`- [x] ${questionIdLabel(question)} ${item(question.text)}`,
				`  ${outcome}`,
				...questionLinkLines(question),
			)
		}
		out.push('')
	}
	if (input.links.length) {
		out.push('## Links', '')
		for (const link of input.links) out.push(linkLine(link))
		out.push('')
	}
	const visuals = (input.visuals ?? []).filter(visual => visual.hiddenAt === null)
	if (visuals.length) {
		out.push('## Visuals', '')
		for (const visual of visuals) out.push(visualLine(visual))
		out.push('')
	}
	if (input.events.length) {
		out.push('## History', '')
		for (const event of input.events) {
			const source = event.source ? ` · ${line(event.source)}` : ''
			const context = event.context ? `${line(event.context)} → ` : ''
			out.push(`- ${day(event.at)} ${event.kind}${source}: ${context}${item(event.text)}`)
		}
		out.push('')
	}
	return `${out.join('\n').trimEnd()}\n`
}

export type MirrorWriteResult = 'written' | 'unchanged' | 'foreign'

/** Write one topic file unless it is unchanged or not Helm's. Refuses links and non-files. */
export async function writeTopicMirror(dir: string, slug: string, content: string): Promise<MirrorWriteResult> {
	const path = join(dir, `${slug}.md`)
	const existing = await lstat(path).catch(() => null)
	if (existing) {
		if (!existing.isFile() || existing.nlink > 1 || existing.size > FILE_MAX_BYTES) return 'foreign'
		const current = await readFile(path, 'utf8')
		if (current === content) return 'unchanged'
		const head = current.split('\n', 3)
		if (head[0] !== '---' || head[1] !== TOPIC_MIRROR_MARKER) return 'foreign'
	}
	const temp = join(dir, `.${slug}.md.helm-${process.pid}`)
	try {
		await writeFile(temp, content, { encoding: 'utf8', mode: 0o644, flag: 'wx' })
		await rename(temp, path)
	} catch (err) {
		await rm(temp, { force: true }).catch(() => {})
		throw err
	}
	return 'written'
}

/** `~` and `~/…` mean the home folder (the form people type into Settings). */
export function expandHome(dir: string): string {
	if (dir === '~') return homedir()
	return dir.startsWith('~/') ? join(homedir(), dir.slice(2)) : dir
}

export class TopicsMirror {
	private timer: NodeJS.Timeout | null = null
	private changeTimer: NodeJS.Timeout | null = null
	private running: Promise<void> | null = null
	private again = false
	private stopped = true
	private readonly warned = new Set<string>()

	constructor(
		private readonly db: DB,
		private readonly dir: () => string,
	) {}

	start(): void {
		if (!this.stopped) return
		this.stopped = false
		this.changed()
		this.timer = setInterval(() => this.changed(), SYNC_INTERVAL_MS)
		this.timer.unref?.()
	}

	async stop(): Promise<void> {
		this.stopped = true
		if (this.timer) clearInterval(this.timer)
		if (this.changeTimer) clearTimeout(this.changeTimer)
		this.timer = null
		this.changeTimer = null
		await this.running?.catch(() => {})
	}

	/** A topic changed: sync soon (coalesced). The periodic sync covers changes made elsewhere. */
	changed(): void {
		if (this.stopped || this.changeTimer) return
		this.changeTimer = setTimeout(() => {
			this.changeTimer = null
			void this.sync()
		}, CHANGE_DELAY_MS)
		this.changeTimer.unref?.()
	}

	/** Write every topic whose file differs. Never throws. */
	async sync(): Promise<void> {
		if (this.running) {
			this.again = true
			return this.running
		}
		this.running = this.write()
			.catch(err => log.warn('topics', `Mirror failed: ${err instanceof Error ? err.message : err}`))
			.finally(() => {
				this.running = null
				if (this.again && !this.stopped) {
					this.again = false
					this.changed()
				}
			})
		return this.running
	}

	private async write(): Promise<void> {
		const dir = expandHome(this.dir().trim())
		if (!dir) return
		if (!isAbsolute(dir)) {
			this.warnOnce(`relative:${dir}`, `Mirror folder must be an absolute path: ${dir}`)
			return
		}
		const parent = await stat(dirname(dir)).catch(() => null)
		if (!parent?.isDirectory()) {
			this.warnOnce(`parent:${dir}`, `Mirror folder's parent does not exist: ${dirname(dir)}`)
			return
		}
		await mkdir(dir, { recursive: true })
		const target = await lstat(dir)
		if (!target.isDirectory()) {
			this.warnOnce(`dir:${dir}`, `Mirror folder is not a directory: ${dir}`)
			return
		}
		for (const topic of this.db.topics.list({ includeDone: true })) {
			const content = renderTopicMirror({
				topic,
				questions: this.db.topics.questions(topic.id),
				decisions: this.db.topics.decisions(topic.id),
				links: this.db.topics.links(topic.id),
				events: this.db.topics.events(topic.id, MIRROR_EVENTS),
				visuals: this.db.topics.visuals(topic.id),
			})
			const result = await writeTopicMirror(dir, topic.slug, content)
			if (result === 'foreign')
				this.warnOnce(`foreign:${dir}/${topic.slug}`, `Mirror left ${topic.slug}.md alone: Helm did not write it`)
		}
	}

	private warnOnce(key: string, message: string): void {
		if (this.warned.has(key)) return
		this.warned.add(key)
		log.warn('topics', message)
	}
}
