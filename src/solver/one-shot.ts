import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { oneLine } from '../agent-dock/text.js'
import { isCancellation } from '../util/errors.js'
import { log } from '../util/logger.js'
import { piApiKeyArgs } from './agent-adapter.js'
import type { SolverAgent } from './agent.js'
import { spawnClaude } from './spawn-claude.js'

/** A base64-encoded image to attach to a (claude-only) one-shot vision call. */
export interface OneShotImage {
	/** base64 (no data: prefix). */
	data: string
	/** e.g. "image/png", "image/jpeg". */
	mediaType: string
}

export interface OneShotOptions {
	agent: SolverAgent
	model: string
	prompt: string
	timeoutMs?: number
	signal?: AbortSignal
	/**
	 * Optional images for a multimodal completion (e.g. reading a screenshot
	 * during triage). Only honoured for the `claude` agent — it switches the
	 * invocation to the streaming-JSON input format so the image rides along with
	 * the prompt. Ignored for `codex` and `pi` (falls back to text-only).
	 */
	images?: OneShotImage[]
	/** `solver.piApiKey`: passed as `--api-key` to a Pi one-shot. */
	piApiKey?: string
}

// Generous enough to absorb agent-CLI cold start (auth + config/MCP load) plus a
// short completion; naming is best-effort, so a slow host should still get a name
// rather than silently falling back.
const DEFAULT_ONE_SHOT_TIMEOUT_MS = 30_000
// Vision calls ship a base64 image and take longer (upload + multimodal decode).
const VISION_ONE_SHOT_TIMEOUT_MS = 60_000

/**
 * Run the agent CLI once for a short, non-agentic completion (e.g. deriving a
 * branch name) and return its trimmed stdout, or `null` on any failure/timeout.
 *
 * Runs in a throwaway temp dir, NOT the repo: naming needs no repo context (all
 * input is in the prompt), and an isolated cwd means an agentic CLI granted broad
 * permissions/sandbox can't mutate the canonical working tree before the real
 * worktree exists. Claude/Codex receive their non-interactive bypass; Pi disables
 * project trust, tools, and resource discovery entirely for this helper pass.
 * Reuses the sanctioned `spawnClaude` primitive. Callers MUST treat `null` as
 * "fall back to the deterministic default". Cancellation (an aborted `signal`) is
 * re-thrown, not swallowed, so callers can abort the pipeline promptly.
 */
export async function runOneShot(opts: OneShotOptions): Promise<string | null> {
	const { agent, model, prompt, signal } = opts
	// A claude call with images goes multimodal via the streaming-JSON input
	// format; images are heavier, so allow a longer default timeout.
	const vision = agent === 'claude' && (opts.images?.length ?? 0) > 0
	const timeoutMs = opts.timeoutMs ?? (vision ? VISION_ONE_SHOT_TIMEOUT_MS : DEFAULT_ONE_SHOT_TIMEOUT_MS)
	const { command, args } = vision ? buildVisionInvocation(model) : buildOneShotInvocation(agent, model, opts.piApiKey)
	// For vision the stdin is a streaming-JSON user message carrying text + image
	// blocks; for text it's the raw prompt. spawnClaude writes stdin verbatim.
	const stdin = vision ? buildStreamJsonInput(prompt, opts.images ?? []) : prompt
	// Pi answers in its JSON event stream so a provider error is visible at once.
	// Its print mode writes nothing until the end and silently auto-retries a
	// rate-limited/unavailable model (up to 8 times with backoff), so the helper
	// used to sit until the timeout killed it with no output and no reason.
	const piStream = agent === 'pi' ? new PiOneShotStream() : null
	const cwd = mkdtempSync(join(tmpdir(), 'helm-naming-'))
	try {
		const result = await spawnClaude({
			command,
			args,
			cwd,
			prompt: stdin,
			timeoutMs,
			signal,
			label: `${command}-oneshot`,
			displayName: `${command} (one-shot${vision ? ', vision' : ''})`,
			...(piStream ? { onStdout: (chunk: Buffer) => piStream.push(chunk) } : {}),
		})
		if (piStream) {
			piStream.end()
			if (piStream.providerError) {
				logPiProviderError(model, piStream.providerError)
				return null
			}
			if (result.exitCode !== 0) return null
			return piStream.answer
		}
		if (result.exitCode !== 0) return null
		// Vision uses stream-json output — the answer is the final `result` event;
		// text output is the raw stdout.
		const text = vision ? parseStreamJsonResult(result.stdout) : result.stdout.trim()
		return text && text.length > 0 ? text : null
	} catch (err) {
		if (isCancellation(err, signal)) throw err
		if (piStream?.providerError) logPiProviderError(model, piStream.providerError)
		return null
	} finally {
		try {
			rmSync(cwd, { recursive: true, force: true })
		} catch {
			// best-effort cleanup; OS temp reaping covers a leaked dir
		}
	}
}

function buildOneShotInvocation(
	agent: SolverAgent,
	model: string,
	piApiKey?: string,
): { command: string; args: string[] } {
	if (agent === 'pi') {
		return {
			command: 'pi',
			args: [
				'--mode',
				'json',
				'--no-approve',
				'--no-tools',
				'--no-extensions',
				'--no-skills',
				'--no-prompt-templates',
				'--no-themes',
				'--no-context-files',
				...piApiKeyArgs({ piApiKey }),
				'--model',
				model,
			],
		}
	}
	if (agent === 'codex') {
		// Bypass approvals/sandbox so a non-interactive exec can't hang on a prompt
		// (it does no tool work, and runs in a throwaway cwd, so full access is moot).
		// `-` reads the prompt from stdin and stays last.
		return {
			command: 'codex',
			args: [
				'exec',
				'--dangerously-bypass-approvals-and-sandbox',
				'--sandbox',
				'danger-full-access',
				'--model',
				model,
				'-',
			],
		}
	}
	// `-p` print mode reads the prompt from stdin; `text` output is the raw answer.
	// `--dangerously-skip-permissions` mirrors the codex bypass so a permission
	// prompt (hooks/MCP/non-bypassing default mode) can't stall the call.
	return {
		command: 'claude',
		args: ['-p', '--model', model, '--output-format', 'text', '--dangerously-skip-permissions'],
	}
}

// Attaching an image to `claude -p` requires the streaming-JSON input format,
// which in turn REQUIRES streaming-JSON output (+ `--verbose`). The answer is
// then the final `result` event rather than raw stdout.
function buildVisionInvocation(model: string): { command: string; args: string[] } {
	return {
		command: 'claude',
		args: [
			'-p',
			'--model',
			model,
			'--input-format',
			'stream-json',
			'--output-format',
			'stream-json',
			'--verbose',
			'--dangerously-skip-permissions',
		],
	}
}

/** One streaming-JSON user message carrying the prompt text plus image blocks. */
function buildStreamJsonInput(prompt: string, images: OneShotImage[]): string {
	const content: unknown[] = [{ type: 'text', text: prompt }]
	for (const img of images) {
		content.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } })
	}
	return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`
}

/**
 * Pull the assistant's answer out of `--output-format stream-json` stdout: it's a
 * stream of newline-delimited JSON events; the final `{ type: 'result' }` event
 * carries the text in `result`. Returns null on error or if none is found.
 */
function parseStreamJsonResult(stdout: string): string | null {
	for (const line of stdout.split('\n')) {
		const trimmed = line.trim()
		if (!trimmed) continue
		let ev: { type?: string; is_error?: boolean; result?: unknown }
		try {
			ev = JSON.parse(trimmed)
		} catch {
			continue
		}
		if (ev.type === 'result' && !ev.is_error && typeof ev.result === 'string') {
			return ev.result.trim()
		}
	}
	return null
}

/** A Pi provider error stops the one-shot at once instead of waiting through Pi's retries. */
class PiProviderError extends Error {}

const PI_LINE_LIMIT = 1024 * 1024
const PI_ERROR_LOG_LIMIT = 300

/**
 * Incremental reader for Pi's `--mode json` event stream (one JSON event per
 * line). It keeps the text of the last completed assistant message as the
 * answer. The first assistant message that ends in an error, or the first
 * `auto_retry_start`, records that error and throws, which makes spawnClaude
 * stop the process: a one-shot helper has a fallback and its callers retry on
 * their own schedule, so waiting through Pi's backoff only delays the run.
 */
export class PiOneShotStream {
	answer: string | null = null
	providerError: string | null = null
	private line = ''
	private skipping = false
	private readonly decoder = new TextDecoder()

	push(chunk: Buffer): void {
		if (this.providerError) throw new PiProviderError(this.providerError)
		const text = this.decoder.decode(chunk, { stream: true })
		let start = 0
		for (let newline = text.indexOf('\n'); newline !== -1; newline = text.indexOf('\n', start)) {
			this.append(text.slice(start, newline))
			start = newline + 1
			const line = this.line
			const skipped = this.skipping
			this.line = ''
			this.skipping = false
			if (!skipped) this.event(line)
		}
		this.append(text.slice(start))
	}

	/** The process closed: read a final line that had no trailing newline. */
	end(): void {
		const rest = this.line + this.decoder.decode()
		const skipped = this.skipping
		this.line = ''
		this.skipping = false
		if (!skipped && !this.providerError) {
			try {
				this.event(rest)
			} catch (err) {
				if (!(err instanceof PiProviderError)) throw err
			}
		}
	}

	private append(part: string): void {
		if (this.skipping) return
		if (this.line.length + part.length > PI_LINE_LIMIT) {
			this.line = ''
			this.skipping = true
			return
		}
		this.line += part
	}

	private event(line: string): void {
		const trimmed = line.trim()
		if (!trimmed) return
		let event: unknown
		try {
			event = JSON.parse(trimmed)
		} catch {
			return
		}
		if (!event || typeof event !== 'object') return
		const { type, message, errorMessage } = event as { type?: unknown; message?: unknown; errorMessage?: unknown }
		if (type === 'auto_retry_start') {
			this.fail(typeof errorMessage === 'string' ? errorMessage : 'Pi started retrying the model request')
			return
		}
		if (type !== 'message_end' || !message || typeof message !== 'object') return
		const { role, stopReason, content } = message as { role?: unknown; stopReason?: unknown; content?: unknown }
		if (role !== 'assistant') return
		if (stopReason === 'error' || stopReason === 'aborted') {
			const reason = (message as { errorMessage?: unknown }).errorMessage
			this.fail(typeof reason === 'string' ? reason : `Pi model request ended with ${stopReason}`)
			return
		}
		// Only a finished answer counts: 'length' is a cut-off answer (print mode
		// failed it too), and a no-tool helper has no other way to finish.
		if (stopReason !== 'stop') {
			this.answer = null
			return
		}
		const answer = Array.isArray(content)
			? content
					.filter(
						(part): part is { type: 'text'; text: string } =>
							!!part &&
							typeof part === 'object' &&
							(part as { type?: unknown }).type === 'text' &&
							typeof (part as { text?: unknown }).text === 'string',
					)
					.map(part => part.text)
					.join('\n')
					.trim()
			: ''
		this.answer = answer.length > 0 ? answer : null
	}

	private fail(reason: string): never {
		this.providerError = reason
		throw new PiProviderError(reason)
	}
}

function logPiProviderError(model: string, reason: string): void {
	// Provider text is untrusted and may be long: one bounded line, no controls or bidi marks.
	const line = oneLine(reason.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ''), PI_ERROR_LOG_LIMIT)
	log.warn('pi-oneshot', `pi one-shot (${model}) stopped on a model error: ${line}`)
}
