// The one seam through which `helm signing`, `helm terminal-host`, `helm desktop` and `helm doctor` run
// macOS tools (security, codesign, launchctl, ps, …). Tests inject a fake runner; nothing here ever
// runs a shell, and arguments go to the program verbatim.

import { spawn } from 'node:child_process'

export interface RunResult {
	/** Exit code; -1 when the program could not be started (then `stderr` says why). */
	code: number
	stdout: string
	stderr: string
}

export interface RunOptions {
	/** Bytes written to the program's stdin (never a secret: nothing in this feature pipes one). */
	input?: string
	env?: NodeJS.ProcessEnv
	cwd?: string
	timeoutMs?: number
	/**
	 * `inherit`: the program talks to the terminal directly (security's own password prompts read
	 * /dev/tty; Helm never sees the password). `prompt`: stdin/stderr inherited, stdout captured
	 * (for tools that prompt but also dump attributes on stdout).
	 */
	stdio?: 'pipe' | 'inherit' | 'prompt'
}

export type CommandRunner = (command: string, args: readonly string[], options?: RunOptions) => Promise<RunResult>

const OUTPUT_LIMIT = 8 * 1024 * 1024

export const runCommand: CommandRunner = (command, args, options = {}) =>
	new Promise(resolve => {
		const mode = options.stdio ?? 'pipe'
		const stdio: ('inherit' | 'pipe')[] =
			mode === 'inherit'
				? ['inherit', 'inherit', 'inherit']
				: mode === 'prompt'
					? ['inherit', 'pipe', 'inherit']
					: ['pipe', 'pipe', 'pipe']
		let child: ReturnType<typeof spawn>
		try {
			child = spawn(command, [...args], { cwd: options.cwd, env: options.env ?? process.env, stdio, shell: false })
		} catch (error) {
			resolve({ code: -1, stdout: '', stderr: error instanceof Error ? error.message : String(error) })
			return
		}
		let stdout = ''
		let stderr = ''
		let settled = false
		const finish = (result: RunResult) => {
			if (settled) return
			settled = true
			if (timer) clearTimeout(timer)
			resolve(result)
		}
		const timer =
			options.timeoutMs !== undefined
				? setTimeout(() => {
						child.kill('SIGKILL')
						finish({ code: -1, stdout, stderr: `${stderr}\n${command} timed out`.trim() })
					}, options.timeoutMs)
				: undefined
		child.stdout?.setEncoding('utf8')
		child.stderr?.setEncoding('utf8')
		child.stdout?.on('data', (chunk: string) => {
			if (stdout.length < OUTPUT_LIMIT) stdout += chunk
		})
		child.stderr?.on('data', (chunk: string) => {
			if (stderr.length < OUTPUT_LIMIT) stderr += chunk
		})
		child.once('error', error => finish({ code: -1, stdout, stderr: error.message }))
		child.once('close', (code, signal) => finish({ code: code ?? (signal ? 128 : -1), stdout, stderr }))
		if (mode === 'pipe') {
			if (options.input !== undefined) child.stdin?.end(options.input)
			else child.stdin?.end()
		}
	})

/** First non-empty line of a tool's output, for error messages. */
export function firstLine(text: string): string {
	return (
		text
			.split('\n')
			.map(line => line.trim())
			.find(Boolean) ?? ''
	)
}
