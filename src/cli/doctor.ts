// `helm doctor [--probe] [--json]`: where Helm's terminals get their file access from (signing identity,
// terminal host, Helm.app, TCC grants, every live terminal's origin). See src/terminal-host/doctor.ts.

import { homedir } from 'node:os'
import { type DoctorDeps, formatReport, runDoctor } from '../terminal-host/doctor.js'
import { defaultInstallerDeps } from './terminal-host.js'

export const DOCTOR_HELP = `Usage: helm doctor [--probe] [--json]

Check where Helm's terminals get their file access (Full Disk Access) from:
  Signing         Helm's own keychain, certificate and its expiry
  Terminal host   installed, enabled, running, granted, signed as expected
  Desktop         Helm.app, its signature, which Electron the running Helm uses
  TCC             Full Disk Access entries (only readable when THIS terminal
                  has Full Disk Access)
  Terminals       every Helm terminal: created by the host (and so with its
                  access) or outside it (access unknown)

Options:
  --probe   Start a throwaway session through the host and check that ls, git
            and node can read ~/Documents in it, then remove it.
  --json    Print the report as JSON.

Exit code: 0 all good, 1 problems found.
`

export interface DoctorCliIo {
	out(line: string): void
	err(line: string): void
}

export async function runDoctorCli(
	args: string[],
	io: DoctorCliIo = { out: line => console.log(line), err: line => console.error(line) },
	deps?: DoctorDeps,
): Promise<number> {
	if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
		io.out(DOCTOR_HELP)
		return 0
	}
	for (const arg of args)
		if (arg !== '--probe' && arg !== '--json') {
			io.err(`Unknown doctor option: ${arg}`)
			io.err(DOCTOR_HELP)
			return 2
		}
	const installer = defaultInstallerDeps({ out: io.out, err: io.err })
	const doctorDeps: DoctorDeps = deps ?? {
		paths: installer.paths,
		uid: installer.uid,
		home: homedir(),
		run: installer.run,
		repoRoot: installer.repoRoot,
		client: installer.client,
	}
	const report = await runDoctor(doctorDeps, { probe: args.includes('--probe') })
	if (args.includes('--json')) io.out(JSON.stringify(report, null, 2))
	else for (const line of formatReport(report)) io.out(line)
	return report.ok ? 0 : 1
}
