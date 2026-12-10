import type { HelmConfig } from '../../config.js'
import { PlanWorkspace } from '../../plan/workspace.js'
import { agentLabelFromConfig, buildInteractiveAgentCommand } from '../../solver/agent-command.js'
import { buildPlanningPrompt } from '../../solver/prompt-builder.js'
import type { PlanningSessionParams, PlanningSessionResult, Spawner } from '../../spawner/spawner.js'
import { formatTaskContext } from '../../task-context.js'
import { taskCancelled } from '../../util/errors.js'
import { log } from '../../util/logger.js'
import { OkenaClient, okenaClientForProject, watchOkenaReturn } from './client.js'
import { okenaTerminalName } from './terminal-name.js'
import { OkenaWorktreeManager, okenaProfileOf } from './worktree.js'

interface CancelledPlanningWorkspace extends Error {
	sessionMayExist: true
}

/** Workspace preparation may already have created Okena's automatic terminal. */
function cancelledPlanningWorkspace(): CancelledPlanningWorkspace {
	return Object.assign(taskCancelled(), { sessionMayExist: true as const })
}

export class OkenaSpawner implements Spawner {
	readonly name = 'okena'
	private readonly worktrees: OkenaWorktreeManager

	constructor(
		private readonly client: OkenaClient,
		worktrees?: OkenaWorktreeManager,
	) {
		this.worktrees = worktrees ?? new OkenaWorktreeManager(client)
	}

	async startPlanningSession(params: PlanningSessionParams): Promise<PlanningSessionResult> {
		const { signal, workspaceMode } = params
		if (signal?.aborted) throw taskCancelled()
		const client = okenaClientForProject(this.client, params.projectConfig.repoPath)
		const worktrees = client === this.client ? this.worktrees : new OkenaWorktreeManager(client)
		const ensured =
			workspaceMode === 'main'
				? await worktrees.ensureMainRepoProject(params.projectConfig.repoPath)
				: await worktrees.ensureWorktreeProject(
						params.projectConfig.repoPath,
						params.projectConfig.baseBranch,
						params.branchName,
						params.existingWorktreePath,
					)

		if (signal?.aborted) throw cancelledPlanningWorkspace()

		// Materialize captured attachments before inspecting or mutating terminals.
		const taskContext = params.onWorktreeReady(ensured.worktreePath)
		if (signal?.aborted) throw taskCancelled()
		const bindings = params.okenaTerminals
		if (!bindings)
			log.warn('okena', 'No terminal bindings for this planning session; an open plan terminal cannot be reused')
		const okenaProfileId = okenaProfileOf(client)
		const owned = await worktrees.findPlanTerminal(ensured.wtProjectId, bindings)
		const reusedTerminal = owned?.terminalId ?? null
		if (signal?.aborted) throw taskCancelled()
		log.info('okena', 'Resolving planning terminal', {
			projectId: ensured.wtProjectId,
			worktreePath: ensured.worktreePath,
			reusedTerminal,
			adoptedLegacyTerminal: owned?.adopted === true,
			autoTerminalId: ensured.autoTerminalId,
		})
		let replacedTerminal = false
		let terminalId: string | null
		if (reusedTerminal && params.replaceExistingSession) {
			log.info('okena', `Replacing planning session in terminal ${reusedTerminal}`)
			try {
				await client.action({
					action: 'close_terminal',
					project_id: ensured.wtProjectId,
					terminal_id: reusedTerminal,
				})
			} catch (err) {
				throw new Error(`Failed to stop existing planning session: ${err instanceof Error ? err.message : err}`)
			}
			if (signal?.aborted) throw taskCancelled()
			terminalId = await worktrees.createTerminal(ensured.wtProjectId)
			replacedTerminal = true
		} else {
			terminalId = reusedTerminal ?? ensured.autoTerminalId ?? (await worktrees.createTerminal(ensured.wtProjectId))
		}
		if (signal?.aborted) throw taskCancelled()
		if (!terminalId) {
			throw new Error(
				`Failed to obtain a planning terminal for Okena project ${ensured.wtProjectId} at ${ensured.worktreePath}`,
			)
		}
		let terminalSource = 'created'
		if (replacedTerminal) terminalSource = 'replaced-plan'
		else if (reusedTerminal) terminalSource = owned?.adopted ? 'adopted-legacy-plan' : 'reused-plan'
		else if (ensured.autoTerminalId) terminalSource = 'worktree-auto'
		log.info('okena', 'Resolved planning terminal', {
			projectId: ensured.wtProjectId,
			terminalId,
			source: terminalSource,
		})

		// Ownership is the terminal id. Record it before anything else touches the
		// terminal, so a later Plan finds it however the pane gets renamed.
		if (bindings && !bindings.record('plan', { okenaProfileId, projectId: ensured.wtProjectId, terminalId })) {
			log.warn('okena', `Could not record planning terminal ${terminalId} for Item ${params.itemId}`)
		}

		const terminalName = okenaTerminalName([params.taskDisplayName, params.taskTitle], 'plan')
		// A reused, already-bound terminal keeps whatever name it has now: the agent
		// in it may have renamed it. Helm names only a terminal it newly takes, and
		// a legacy `[helm:<id>]` terminal it just adopted.
		const reusedAsIs = reusedTerminal !== null && !replacedTerminal && owned?.adopted !== true
		if (!reusedAsIs) {
			try {
				await client.action({
					action: 'rename_terminal',
					project_id: ensured.wtProjectId,
					terminal_id: terminalId,
					name: terminalName,
				})
			} catch {
				// Non-critical: the name is display-only.
			}
		}

		if (signal?.aborted) throw taskCancelled()
		const workspace = new PlanWorkspace(ensured.worktreePath, params.planDirName)
		workspace.writeContext(formatTaskContext(taskContext))
		if (params.knowledgeContext) workspace.writeKnowledgeContext(params.knowledgeContext)
		else workspace.clearKnowledgeContext()
		workspace.writePlanningPrompt(buildPlanningPrompt(params.planDirName, params.solverConfig.agent))

		const agentLabel = agentLabelFromConfig(params.solverConfig)
		if (reusedTerminal && !replacedTerminal) {
			// A bound live plan terminal may contain a running interactive agent.
			// An ordinary repeated Plan call reuses it without sending ctrl_c OR
			// another shell command into the agent's input prompt. Explicit Re-plan
			// takes the replacement path above instead.
			log.info('okena', `Planning session already open in terminal ${terminalId}`)
		} else {
			const command = buildInteractiveAgentCommand(
				params.solverConfig,
				workspace.rel.planningPrompt,
				ensured.worktreePath,
			)
			log.info('okena', `Starting planning session in terminal ${terminalId}`)
			try {
				await client.runCommand(terminalId, command, { freshTerminal: true, signal })
			} catch (err) {
				if (signal?.aborted) throw taskCancelled()
				throw new Error(`Failed to start planning session: ${err instanceof Error ? err.message : err}`)
			}
		}

		let hint = `Switch to Okena -> open the project for branch ${params.branchName}. ${agentLabel} planning is running in the "${terminalName}" terminal.`
		if (replacedTerminal) {
			hint = `Switch to Okena -> ${agentLabel} planning restarted in the "${terminalName}" terminal.`
		} else if (reusedTerminal) {
			hint = `Switch to Okena -> the existing ${agentLabel} planning session is open in its terminal in the project for branch ${params.branchName}.`
		}
		return {
			worktreePath: ensured.worktreePath,
			branchName: params.branchName,
			hint,
		}
	}
}

export async function createOkenaSpawner(_config: HelmConfig): Promise<Spawner> {
	const client = new OkenaClient()
	if (!(await client.isAvailable())) {
		log.warn(
			'okena',
			'Okena not reachable at startup — okena planning sessions will fail until it is. No fallback (spawner=okena). Rechecked every 30 s; `okena state` shows its state.',
		)
		watchOkenaReturn(client, () => log.info('okena', 'Okena reachable again: okena planning sessions work now.'))
	}
	return new OkenaSpawner(client)
}

export { createOkenaSpawner as createSpawner }
