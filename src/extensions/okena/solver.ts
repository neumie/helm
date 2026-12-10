import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HelmConfig } from '../../config.js'
import { PlanWorkspace } from '../../plan/workspace.js'
import { agentLabelFromConfig, buildInteractiveAgentCommand } from '../../solver/agent-command.js'
import { buildPrompt } from '../../solver/prompt-builder.js'
import { RunResultFile } from '../../solver/run-result.js'
import type { SolveParams, SolveResult, Solver } from '../../solver/solver.js'
import { phaseError, taskCancelled } from '../../util/errors.js'
import { log } from '../../util/logger.js'
import { getCurrentBranch } from '../../worktree/manager.js'
import { OkenaClient, okenaClientForProject, watchOkenaReturn } from './client.js'
import { okenaTerminalName } from './terminal-name.js'
import { OkenaWorktreeManager, okenaProfileOf } from './worktree.js'

/** Absolute ceiling on a single okena solve, however lively the terminal looks. */
const HARD_TIMEOUT_MS = 6 * 60 * 60 * 1000
/** Screen-sample cadence in units of the 2s poll tick (5 → every ~10s). */
const SCREEN_SAMPLE_EVERY = 5

export class OkenaSolver implements Solver {
	private client: OkenaClient
	private worktrees: OkenaWorktreeManager

	constructor(client: OkenaClient, worktrees?: OkenaWorktreeManager) {
		this.client = client
		this.worktrees = worktrees ?? new OkenaWorktreeManager(client)
	}

	async solve(params: SolveParams): Promise<SolveResult> {
		const { projectConfig, branchName, planDirName, taskTitle, solverConfig, signal, existingWorktreePath } = params

		if (signal?.aborted) {
			throw taskCancelled()
		}
		const client = okenaClientForProject(this.client, projectConfig.repoPath)
		const worktrees = client === this.client ? this.worktrees : new OkenaWorktreeManager(client)

		// Main-workspace runs open a terminal PANE in the item's EXISTING okena
		// project window (the canonical checkout) — never a new worktree workspace,
		// and never any base-branch prep / `checkout --detach`: the user's working
		// state is sacred and the agent branches itself.
		const mainMode = params.workspaceMode === 'main'
		const ensured = mainMode
			? await worktrees.ensureMainRepoProject(projectConfig.repoPath)
			: await worktrees.ensureWorktreeProject(
					projectConfig.repoPath,
					projectConfig.baseBranch,
					branchName,
					existingWorktreePath,
				)
		if (signal?.aborted) throw taskCancelled()
		const worktreePath = ensured.worktreePath
		// Readiness must complete before terminal lookup/creation or any prompt work.
		const taskContext = params.onWorktreeReady(worktreePath)
		// Solve always runs in its own fresh terminal — never the user's planning
		// terminal. Use the auto-created terminal only for a brand-new worktree.
		if (signal?.aborted) throw taskCancelled()
		const terminalId = ensured.autoTerminalId ?? (await worktrees.createTerminal(ensured.wtProjectId))
		if (signal?.aborted) throw taskCancelled()
		if (!terminalId) {
			throw phaseError('worktree', 'Failed to create terminal for solve')
		}

		// Ownership is the terminal id, recorded before Helm types into the pane;
		// the name below is display-only and the agent may rename it.
		const bindings = params.okenaTerminals
		if (
			bindings &&
			!bindings.record('solve', { okenaProfileId: okenaProfileOf(client), projectId: ensured.wtProjectId, terminalId })
		) {
			log.warn('okena', `Could not record solve terminal ${terminalId} for Item ${params.taskId}`)
		}
		try {
			await client.action({
				action: 'rename_terminal',
				project_id: ensured.wtProjectId,
				terminal_id: terminalId,
				name: okenaTerminalName([params.taskDisplayName, taskTitle], 'solve'),
			})
		} catch {
			// Non-critical: the name is display-only.
		}

		if (signal?.aborted) throw taskCancelled()

		// Build the prompt now so the task-context builder sees any
		// docs/plans/<planDirName>/ artifacts present in the worktree.
		// A previous attempt may have left its result. Clear it before launching, or
		// the poll loop below exits instantly on the stale file and unlinks
		// .helm-prompt.txt out from under the just-launched agent. The worktree clear
		// drops attempt-local knowledge candidates and a legacy docs/plans result.
		const result = new RunResultFile(params.resultPath)
		result.prepare()
		new PlanWorkspace(worktreePath, planDirName).clearResult()
		const promptFile = join(worktreePath, '.helm-prompt.txt')
		// Main mode swaps the prompt's branch rules: the agent must branch itself.
		const currentBranch = mainMode ? await getCurrentBranch(worktreePath) : null
		if (signal?.aborted) throw taskCancelled()
		const solverPrompt = buildPrompt(
			taskContext,
			{ planDirName, worktreePath, resultPath: params.resultPath, issue: params.issue ?? null },
			{ ...solverConfig, knowledgeCandidates: params.knowledgeCandidatesEnabled === true },
			mainMode ? { mode: 'main', currentBranch } : undefined,
		)
		params.onPromptSnapshot?.(solverPrompt)
		if (signal?.aborted) throw taskCancelled()
		writeFileSync(promptFile, solverPrompt, 'utf-8')

		const command = buildInteractiveAgentCommand(
			solverConfig,
			'.helm-prompt.txt',
			worktreePath,
			params.solverEffort,
			params.sessionId ?? undefined,
		)
		const agentLabel = agentLabelFromConfig(solverConfig)
		log.info('okena', `Running ${agentLabel} in terminal ${terminalId}`)
		try {
			// Solve always uses a fresh/auto terminal — let it settle and clear the
			// prompt line so leftover input can't merge into the command.
			await client.runCommand(terminalId, command, { freshTerminal: true, signal })
		} catch (err) {
			if (signal?.aborted) throw taskCancelled()
			throw phaseError('solve', `Failed to run command in Okena terminal: ${err instanceof Error ? err.message : err}`)
		}

		// Poll for the run result — the agent writes it (in Helm's state) when done solving.
		//
		// The timeout is IDLE-based, not wall-clock: real runs regularly exceed any
		// fixed budget (a 30m wall-clock cap once "timed out" an agent that shipped
		// a PR 80 minutes later), and helm can't kill the agent anyway — it runs in
		// okena's terminal. `timeoutMinutes` means "no terminal activity for this
		// long": the screen is sampled via okena's `read_content` and any repaint
		// (Claude Code's spinner/output) counts as life. A dead agent leaves a
		// static prompt and still trips it. A generous hard cap bounds pathological
		// screens that never settle.
		const idleTimeoutMs = solverConfig.timeoutMinutes * 60 * 1000
		const startTime = Date.now()
		let lastActivity = startTime
		let lastScreen: string | null = null
		let poll = 0

		log.info('okena', `Waiting for the run result (idle timeout: ${solverConfig.timeoutMinutes}m)`)
		await new Promise<void>((resolve, reject) => {
			const check = async () => {
				try {
					if (result.exists()) {
						resolve()
						return
					}
					// Okena removes a managed worktree when its project is closed. Once the
					// workspace is gone, no agent can still produce the required result file;
					// fail immediately instead of leaving the Item running until idle timeout.
					if (!existsSync(worktreePath)) {
						throw phaseError('solve', `${agentLabel} workspace disappeared while waiting for the run result`)
					}
					if (signal?.aborted) {
						try {
							await client.action({ action: 'send_special_key', terminal_id: terminalId, key: 'ctrl_c' })
						} catch {
							/* best effort */
						}
						throw taskCancelled()
					}
					const now = Date.now()
					if (now - startTime > HARD_TIMEOUT_MS) {
						throw phaseError(
							'solve',
							`${agentLabel} exceeded the ${HARD_TIMEOUT_MS / 3_600_000}h hard cap in Okena terminal`,
						)
					}
					if (now - lastActivity > idleTimeoutMs) {
						throw phaseError(
							'solve',
							`${agentLabel} idle in Okena terminal for ${solverConfig.timeoutMinutes}m (no screen activity) — assuming it stalled`,
						)
					}
					// Sample the screen every ~10s; a failed read (terminal closed) earns no
					// activity credit, so a vanished terminal still idles out.
					if (poll % SCREEN_SAMPLE_EVERY === 0) {
						try {
							const res = await client.action<{ content?: string }>({
								action: 'read_content',
								terminal_id: terminalId,
							})
							const screen = res?.content ?? ''
							if (screen !== lastScreen) {
								lastScreen = screen
								lastActivity = Date.now()
							}
						} catch {
							/* no activity credit */
						}
					}
					poll++
					setTimeout(() => void check(), 2000)
				} catch (err) {
					reject(err)
				}
			}
			void check()
		})

		await sleep(500)
		log.success('okena', `${agentLabel} finished — run result detected`)

		try {
			if (existsSync(promptFile)) unlinkSync(promptFile)
		} catch {
			// Non-critical
		}

		// Okena runs the agent in its own terminal — no stdout is captured here, so
		// there is no event timeline or raw output to report.
		return {
			worktreePath,
			branchName,
			outcome: { events: [], exitCode: 0 },
		}
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms))
}

export async function createOkenaSolver(_config: HelmConfig): Promise<Solver> {
	const client = new OkenaClient()
	// Warn but DON'T fall back: the operator configured okena, so okena stays the
	// active solver. If it's unreachable now, tasks/plan sessions fail with the
	// real okena error (visible in logs + dashboard) and recover on their own once
	// okena is back — the client reloads its token per call, so no restart needed.
	if (!(await client.isAvailable())) {
		log.warn(
			'okena',
			'Okena not reachable at startup — okena tasks/plan sessions will fail until it is. No fallback (solver.type=okena). Rechecked every 30 s; `okena state` shows its state.',
		)
		watchOkenaReturn(client, () => log.info('okena', 'Okena reachable again: okena tasks/plan sessions work now.'))
	}
	return new OkenaSolver(client)
}
