import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import { readConfigFile } from './config-file.js'
import { solverAgentSchema } from './solver/agent.js'
import { solverWorkspaceSchema } from './solver/workspace.js'
import { spawnerNameSchema } from './spawner/name.js'

export { readConfigFile, writeConfigFile } from './config-file.js'

const contemberProviderSchema = z.object({
	type: z.literal('contember'),
	apiBaseUrl: z.string().url(),
	projectSlug: z.string(),
	apiToken: z.string().min(1),
	taskBaseUrl: z.string().optional(),
	statuses: z.array(z.string()).default(['new']),
})

// Only one provider exists. If a second is added, make this a
// z.discriminatedUnion('type', [...]) again and branch in providers/registry.ts.
const providerSchema = contemberProviderSchema

// A cheap one-shot AI helper (branch naming, display naming, intent triage). Each
// is independently toggleable and can override the provider (`agent`), `model`,
// and instruction `prompt` (blank → the built-in default; the task data is always
// injected by code, so a custom prompt only replaces the instructions).
const aiHelperSchema = (defaultEnabled: boolean) =>
	z
		.object({
			enabled: z.boolean().default(defaultEnabled),
			agent: solverAgentSchema.optional(),
			model: z.string().optional(),
			prompt: z.string().optional(),
		})
		.default({})

const projectSchema = z.object({
	slug: z.string(),
	repoPath: z.string(),
	baseBranch: z.string().default('main'),
	worktreeDir: z.string().optional(),
	color: z.string().optional(),
})

const spawnerSchema = z
	.object({
		name: spawnerNameSchema.default('default'),
	})
	.default({ name: 'default' })

const scheduledRunsSchema = z
	.object({
		enabled: z.boolean().default(false),
		systemTargetsEnabled: z.boolean().default(false),
	})
	.default({})

/** Default senders that always count as signals (Sentry alert mail), one glob per line. */
export const DEFAULT_SIGNAL_INCLUDE_SENDERS = '*@sentry.io\n*@*.sentry.io\n*@getsentry.com\n*@*.getsentry.com'

// Topics: the read-only Markdown mirror Helm writes per topic (one file each) for vault search and
// Obsidian links. Off while empty. Helm never overwrites a file it did not write.
const topicsSchema = z
	.object({
		mirrorDir: z.string().default(''),
		/**
		 * Where the phone opens Okena (its web client, e.g. published on the tailnet): Helm Remote's topic
		 * page links an agent that waits for Jakub there. Empty = no link (the page says to open the terminal).
		 */
		okenaWebUrl: z.string().default(''),
		/**
		 * Hosts whose pages a topic may embed besides the built-in ones (localhost, 127.0.0.1, [::1], and this Mac's
		 * own tailnet `*.<tailnet>.ts.net` read from Tailscale): one per line, `host` or `*.domain` (src/topics/embed-policy.ts). Anything else is linked, not embedded.
		 */
		embedHosts: z.string().default(''),
	})
	.default({})

// Signals: read-only polling of what the world wants from Jakub (GitHub via gh, Apple Mail via
// JXA); the one write is marking a dismissed mail thread read (`markReadOnDone`). Runs whenever enabled, independently of the task sidebar. Mail stays off by default
// because its first poll triggers the macOS Automation prompt.
const signalsSchema = z
	.object({
		enabled: z.boolean().default(true),
		github: z
			.object({
				enabled: z.boolean().default(true),
				pollSeconds: z.number().int().min(30).default(120),
				mentionDays: z.number().int().min(1).max(90).default(14),
			})
			.default({}),
		mail: z
			.object({
				enabled: z.boolean().default(false),
				pollSeconds: z.number().int().min(30).default(120),
				unreadOnly: z.boolean().default(true),
				excludeBulk: z.boolean().default(true),
				maxAgeDays: z.number().int().min(1).max(60).default(7),
				// One glob per line (`*` wildcard, case-insensitive, matched against the address).
				includeSenders: z.string().max(4000).default(DEFAULT_SIGNAL_INCLUDE_SENDERS),
				excludeSenders: z.string().max(4000).default(''),
				// Extra mailboxes read besides the inbox, one per line: a mailbox name (`Clientcare`) or
				// `<account name or address>/<mailbox name>`, case-insensitive. Nothing is implied:
				// All Mail, Trash, Spam and Sent are read only when listed (All Mail is every message
				// of the account, so each poll scans far more mail).
				mailboxes: z.string().max(2000).default(''),
				// Dismissing a mail thread in Helm (desktop `d`, the phone) marks its messages read in
				// Apple Mail too, so it is not read twice. Only the read status changes.
				markReadOnDone: z.boolean().default(true),
			})
			.default({}),
		// Slack: DMs, group DMs, @mentions and followed threads with new replies that need Jakub,
		// read through the session Slack.app already holds (helm slack connect). Off by default
		// because connecting prompts for the macOS Keychain. Noise control mirrors Mail.
		slack: z
			.object({
				enabled: z.boolean().default(true),
				pollSeconds: z.number().int().min(30).default(60),
				maxAgeDays: z.number().int().min(1).max(60).default(7),
				// Watch @mentions / followed threads (DMs are always watched when enabled).
				mentions: z.boolean().default(true),
				threads: z.boolean().default(true),
				// Which connected workspaces to watch, one team id or domain per line (empty = all).
				teams: z.string().max(2000).default(''),
				// Always / never count these senders, one Slack user id or handle per line.
				includeUsers: z.string().max(4000).default(''),
				excludeUsers: z.string().max(4000).default(''),
				// Targets an agent's `helm slack send` may post to besides Jakub's own DM, one per line
				// (`@handle`, a user/channel id, `#channel`, or `*` for any). Empty = Jakub only.
				agentSendTo: z.string().max(4000).default(''),
			})
			.default({}),
	})
	.default({})

export const knowledgeProviderIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)

const absolutePrivateLocator = z
	.string()
	.min(1)
	.max(1_000)
	.refine(value => isAbsolute(value) && !value.includes('\0'), 'Knowledge provider paths must be absolute')

export const holdKnowledgeProviderSchema = z
	.object({
		id: knowledgeProviderIdSchema,
		type: z.literal('hold'),
		socketPath: absolutePrivateLocator,
		capabilityFile: absolutePrivateLocator,
		timeouts: z
			.object({
				// Hold answered a cold handshake after ~5.6s on a loaded machine (2026-11-27);
				// 2s failed the run before Hold could reply.
				handshakeMs: z.number().int().min(100).max(30_000).default(10_000),
				briefMs: z.number().int().min(100).max(120_000).default(15_000),
				candidatesMs: z.number().int().min(100).max(120_000).default(5_000),
			})
			.default({}),
	})
	.strict()

// Multiple configured provider instances and profile-owned bindings are real.
// Hold is the first adapter type; extend this union only when another production
// adapter exists rather than adding generic transport configuration.
export const knowledgeProviderSchema = holdKnowledgeProviderSchema

const knowledgeSchema = z
	.object({
		providers: z.array(knowledgeProviderSchema).min(1).max(20),
	})
	.strict()
	.superRefine((knowledge, ctx) => {
		const seen = new Set<string>()
		for (const [index, provider] of knowledge.providers.entries()) {
			if (seen.has(provider.id)) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ['providers', index, 'id'],
					message: 'Knowledge provider ids must be unique',
				})
			}
			seen.add(provider.id)
		}
	})

export const configSchema = z
	.object({
		provider: providerSchema,
		projects: z.array(projectSchema).min(1),
		polling: z
			.object({
				intervalSeconds: z.number().min(5).default(60),
				since: z.string().optional(),
			})
			.default({}),
		solver: z
			.object({
				type: z.enum(['default', 'okena']).default('default'),
				agent: solverAgentSchema.default('claude'),
				// Default execution workspace for solve runs: 'worktree' isolates each run
				// in a fresh git worktree; 'main' runs the agent directly in the project's
				// canonical checkout (per-item payload.solverWorkspace overrides this).
				workspace: solverWorkspaceSchema.default('worktree'),
				// Daemon-global lane budgets, shared across profiles. Scheduled agents
				// reserve the direct-solve lane; standalone/planned loops use their own.
				// null explicitly means unlimited; omission preserves legacy defaults.
				concurrency: z.number().int().positive().safe().nullable().default(2),
				loopConcurrency: z.number().int().positive().safe().nullable().default(1),
				model: z.string().optional(),
				// Passed as `pi --api-key <value>` on every Pi launch (solve, planning,
				// scheduled, review and helper one-shots). For a local Anthropic proxy
				// such as Meridian set a placeholder like `x`: with a key instead of an
				// OAuth login Pi sends its per-session ID, so separate runs never share
				// one proxy conversation. It is on the command line: never a real key.
				piApiKey: z
					.string()
					.regex(/^[\x21-\x7e]{1,128}$/, 'Printable ASCII without spaces, at most 128 characters')
					.optional(),
				maxBudgetUsd: z.number().finite().positive().optional(),
				// Okena solver: IDLE timeout — fail only after this long with no
				// terminal-screen activity (long ACTIVE runs are legitimate; a 6h hard cap
				// in the okena solver backstops). Default solver: wall-clock cap on the
				// spawned agent CLI (src/solver/invoker.ts).
				timeoutMinutes: z.number().min(1).default(30),
				// AI helpers (cheap one-shot model calls), each independently configurable
				// in Settings (on/off, provider, model, prompt). Defaults: model per-agent
				// (claude → claude-haiku-4-5, codex → gpt-5.6-luna,
				// pi → anthropic/claude-haiku-4-5), provider = `solver.agent`.
				// Branch naming: derive a conventional branch (feat/…, fix/…); failure →
				// deterministic helm/item/<slug>. Opt-in (default off).
				branchNaming: aiHelperSchema(false),
				// Display name: compress each source title into a short dashboard label;
				// failure → the raw title. Default on.
				displayName: aiHelperSchema(true),
				// Intent triage: restate intent + a verdict (clear /
				// needs_clarification / human_decision / not_code / security) so the human
				// checkpoint is "approve the intent" not "test the PR". Advisory; never
				// changes status. Default on.
				triage: aiHelperSchema(true),
				// Per-model "how to spend this model" prompt overrides, keyed by model id.
				// Blank/missing → the built-in default in src/solver/models.ts.
				modelGuidance: z.record(z.string()).default({}),
			})
			.default({}),
		spawner: spawnerSchema,
		server: z
			.object({
				port: z.number().default(7474),
				host: z.string().default('localhost'),
			})
			.default({}),
		github: z
			.object({
				createPrs: z.boolean().default(true),
				postComments: z.boolean().default(true),
				prPrefix: z.string().default('[Helm]'),
				// DeployWatcher: observe PR merge + GitHub Deployments per environment for
				// shipped Items and surface the deploy ladder. Read-only GitHub polling.
				trackDeployments: z.boolean().default(true),
				deployPollSeconds: z.number().min(15).default(120),
				// Track each solve run on a GitHub issue in the project's repository
				// (task = body, start/result = comments, closed by the merged PR). Off:
				// the result stays in Helm's state only. Never written to docs/plans.
				issues: z.boolean().default(true),
			})
			.default({}),
		scheduledRuns: scheduledRunsSchema,
		signals: signalsSchema,
		topics: topicsSchema,
		knowledge: knowledgeSchema.optional(),
	})
	.superRefine((config, ctx) => {
		if (config.scheduledRuns.enabled && !isLoopbackHost(config.server.host)) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ['server', 'host'],
				message: 'Scheduled runs require server.host to be loopback',
			})
		}
	})

/** Limits rollout-only schedule control to daemon listeners on this machine. */
export function isLoopbackHost(host: string): boolean {
	const normalized = host.trim().toLowerCase()
	return (
		normalized === 'localhost' ||
		normalized === '::1' ||
		normalized === '[::1]' ||
		/^127(?:\.\d{1,3}){3}$/.test(normalized)
	)
}

export type HelmConfig = z.infer<typeof configSchema>
export type ProjectConfig = z.infer<typeof projectSchema>
export type KnowledgeProviderConfig = z.infer<typeof knowledgeProviderSchema>
export type HoldKnowledgeProviderConfig = z.infer<typeof holdKnowledgeProviderSchema>

/**
 * Resolve the config file path: explicit arg, then $HELM_CONFIG (preferred),
 * then $VIGIL_CONFIG (legacy compat), then ./helm.config.json, falling back to
 * ./vigil.config.json (legacy name) with a startup warning asking for a rename.
 * Exported for tests.
 */
export function resolveConfigPath(configPath?: string): string {
	if (configPath) return configPath
	if (process.env.HELM_CONFIG) return process.env.HELM_CONFIG
	if (process.env.VIGIL_CONFIG) return process.env.VIGIL_CONFIG
	const helmPath = resolve(process.cwd(), 'helm.config.json')
	if (existsSync(helmPath)) return helmPath
	const legacyPath = resolve(process.cwd(), 'vigil.config.json')
	if (existsSync(legacyPath)) {
		console.warn(`[helm] Using legacy config file ${legacyPath} — rename it to helm.config.json.`)
		return legacyPath
	}
	return helmPath
}

export function loadConfig(configPath?: string): { config: HelmConfig; configPath: string; raw: unknown } {
	const path = resolveConfigPath(configPath)
	const raw = readConfigFile(path)
	let json: unknown
	try {
		json = JSON.parse(raw)
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error)
		throw new Error(`Invalid JSON in Helm config ${path}: ${detail}`)
	}
	return { config: configSchema.parse(json), configPath: path, raw: json }
}
