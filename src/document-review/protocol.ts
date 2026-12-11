import { z } from 'zod'
import { terminalListCommandSchema, terminalOpenCommandSchema } from '../terminal/protocol.js'
import { reviewRequestSchema } from './request-admission.js'

export const REVIEW_WIRE_BYTES = 512 * 1024
export const REVIEW_VERSION = 1
/**
 * The negotiated protocol a `hello` answers with. Version 1 hosts have no `hello`: they answer it with the generic
 * UNCERTAIN failure, which a new CLI reads as "old host" (helm open spec, Wire). Discovery, connection files and
 * every v1 result keep `version: 1`.
 */
export const REVIEW_PROTOCOL = 2
/**
 * Optional behaviours a caller may ask for on connect, sent only after a successful `hello` lists them.
 * `session-hint` (S12): `session` carries the caller's own provider session id (Claude Code `CLAUDE_CODE_SESSION_ID`,
 * Codex `CODEX_THREAD_ID`). Display-only progress may read that session's file; nothing else trusts it.
 * `listener` (S13): `next` may carry the listening process's own random nonce. A feedback handed to a listener
 * that never confirmed it (its answer was lost, or Helm restarted) goes again only to a read with that same nonce.
 * Not a connect feature: a caller sends `listener` only after a hello listed it.
 */
export const REVIEW_CONNECT_FEATURES = ['session-hint'] as const
export const REVIEW_FEATURES = ['session-hint', 'listener'] as const
export type ReviewFeature = (typeof REVIEW_FEATURES)[number]
/** A provider session id as a hint: it names a file, so it never holds a path separator or dot. */
export const REVIEW_SESSION_HINT = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/
/** Plain `helm open` files per `view` command, and per second for the whole host. */
export const REVIEW_VIEW_FILES = 32
export const REVIEW_VIEW_RATE = 8
const uuid = z.string().uuid()
const token = z.string().regex(/^[a-f0-9]{64}$/)
export const reviewId = z
	.string()
	.regex(/^review:[a-f0-9-]{36}$/)
	.refine(value => uuid.safeParse(value.slice(7)).success)
const noControls = (value: string) => {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index)
		if (code < 32 || (code >= 127 && code <= 159)) return false
	}
	return true
}
const path = z.string().min(1).max(2048).refine(noControls)
const label = z.string().trim().min(1).max(80).refine(noControls)
export const discoverySchema = z.object({ version: z.literal(1), epoch: uuid, socket: path, token }).strict()
export const connectionSchema = z
	.object({
		version: z.literal(1),
		epoch: uuid,
		socket: path,
		id: reviewId,
		owner: uuid,
		token,
	})
	.strict()
export type ReviewConnection = z.infer<typeof connectionSchema>
export const commandSchema = z.discriminatedUnion('action', [
	z
		.object({
			action: z.literal('connect'),
			workspace: path,
			provider: z.enum(['claude', 'codex', 'pi', 'cli']),
			label,
			transport: z.enum(['tool-return', 'in-process']),
			// Only after a successful hello listed them; v1 hosts reject these fields.
			features: z.array(z.enum(REVIEW_CONNECT_FEATURES)).max(8).optional(),
			session: z.string().regex(REVIEW_SESSION_HINT).optional(),
		})
		.strict(),
	z.object({ action: z.literal('open'), file: path }).strict(),
	// Effect-free version probe; the only command whose answer tells an old host apart.
	z
		.object({ action: z.literal('hello') })
		.strict(),
	// Plain viewing: discovery-token authority, no connection or owner, windows open inactive.
	z
		.object({ action: z.literal('view'), files: z.array(path).min(1).max(REVIEW_VIEW_FILES) })
		.strict(),
	z.object({ action: z.literal('list') }).strict(),
	z.object({ action: z.literal('status') }).strict(),
	z
		.object({
			action: z.literal('next'),
			timeoutMs: z.number().int().min(1).max(60000),
			documentId: uuid.optional(),
			// Only after a hello listed `listener`; older hosts refuse the field.
			listener: uuid.optional(),
		})
		.strict(),
	z.object({ action: z.literal('ack'), requestId: uuid }).strict(),
	z
		.object({
			action: z.literal('reply'),
			requestId: uuid,
			sequence: z.number().int().nonnegative().safe(),
			state: z.enum(['working', 'complete', 'error']),
			text: z.string().max(64000),
		})
		.strict(),
	z.object({ action: z.literal('receipt'), requestId: uuid }).strict(),
	z.object({ action: z.literal('disconnect') }).strict(),
	// `helm term` (discovery-token authority, like `view`): only after a hello listed the `terminal` feature.
	terminalOpenCommandSchema,
	terminalListCommandSchema,
])
export type ReviewCommand = z.infer<typeof commandSchema>
/** Every action this host understands; anything else is refused as unknown, never as a generic failure. */
export const REVIEW_ACTIONS: ReadonlySet<string> = new Set(
	commandSchema.options.map(option => option.shape.action.value),
)
/** Commands that need only the discovery token, never a caller connection. */
export type ReviewDiscoveryAction = 'connect' | 'hello' | 'view' | 'term-open' | 'term-list'
/** Commands a connected caller sends; `hello`, `view` and `term-*` need only the discovery token. */
export type ReviewCallerCommand = Exclude<ReviewCommand, { action: ReviewDiscoveryAction }>
export const envelopeSchema = z
	.object({ epoch: uuid, token, id: reviewId.optional(), owner: uuid.optional(), command: commandSchema })
	.strict()
export type ReviewEnvelope = z.infer<typeof envelopeSchema>
export const feedbackSchema = z
	.object({ request: reviewRequestSchema, prompt: z.string().max(24000), relativePath: path })
	.strict()
export const windowClosedSchema = z.object({ closed: z.literal(true), documentId: uuid }).strict()
export const reviewReadSchema = z.union([feedbackSchema, windowClosedSchema, z.null()])
export const helloSchema = z
	.object({
		protocol: z.number().int().min(2).max(1000),
		features: z
			.array(
				z
					.string()
					.min(1)
					.max(40)
					.regex(/^[a-z0-9-]+$/),
			)
			.max(32),
	})
	.strict()
export type ReviewHello = z.infer<typeof helloSchema>
const viewFormat = z
	.string()
	.min(1)
	.max(40)
	.regex(/^[a-z0-9-]+$/)
export const viewResultSchema = z
	.object({
		opened: z.array(z.object({ file: path, documentId: uuid, format: viewFormat }).strict()).max(REVIEW_VIEW_FILES),
		refused: z.array(z.object({ file: path, reason: z.string().min(1).max(400) }).strict()).max(REVIEW_VIEW_FILES),
	})
	.strict()
export type ReviewViewResult = z.infer<typeof viewResultSchema>
export const connectedSchema = z.object({ connection: path, id: reviewId, owner: uuid }).strict()
export const openedSchema = z.object({ documentId: uuid, revision: token, relativePath: path }).strict()
export const receiptSchema = z
	.object({ id: uuid, outcome: z.enum(['pending', 'dispatched', 'rejected', 'unknown']), detail: z.string().max(400) })
	.strict()
export const sessionSchema = z
	.object({
		id: reviewId,
		owner: uuid,
		provider: z.enum(['claude', 'codex', 'pi', 'cli']),
		name: label,
		capabilities: z
			.object({
				transport: z.enum(['tool-return', 'in-process']),
				continuation: z.literal('live-session'),
				readOnlyPolicy: z.literal('session-owned'),
				interactiveQuestions: z.literal(true),
				interrupt: z.literal('unsupported'),
				providerAcknowledgement: z.literal(false),
				minimumVersion: z.string().max(80).nullable(),
			})
			.strict(),
		state: z.enum(['idle', 'starting', 'working', 'waiting', 'disconnected', 'error']),
		listening: z.boolean(),
		busy: z.boolean(),
		needsAcknowledgement: z.boolean(),
		messages: z
			.array(
				z
					.object({
						id: z.string().max(160),
						archiveThreadId: uuid.optional(),
						role: z.enum(['user', 'assistant', 'activity']),
						text: z.string().max(64000),
						passageContext: z
							.object({ documentId: uuid, passage: reviewRequestSchema.shape.passage.unwrap() })
							.strict()
							.optional(),
						// Host display time. The control wire never carries messages (status/list clear them), so
						// older strict parsers never see it; this keeps the schema an honest description of a snapshot.
						at: z.number().int().nonnegative().safe().optional(),
					})
					.strict(),
			)
			.max(80),
		error: z.string().max(400).nullable(),
		historyTruncated: z.boolean(),
	})
	.strict()
export const responseSchema = z.union([
	z.object({ data: z.unknown() }).strict(),
	z.object({ error: z.string().max(400) }).strict(),
])
