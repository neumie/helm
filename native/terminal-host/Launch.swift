// `launch -- <executable> [args...]`: start a program as its own TCC responsible process.
//
// Started from a terminal, a program is that terminal's TCC responsibility (its consents, its Full Disk
// Access). posix_spawn with responsibility disclaimed makes the child responsible for itself, so Helm.app
// gets its own TCC identity whoever started it (scripts/start.mjs). stdin/stdout/stderr, environment (minus isUnsafeLaunchEnv) and
// cwd are inherited unchanged; the child starts with default signal dispositions and an empty mask.
// SIGTERM, SIGINT, SIGHUP and SIGQUIT sent to the launcher are forwarded to the child. The launcher
// exits with the child's exit code, or 128 + signal when the child was killed by a signal.

import Darwin
import Foundation

@_silgen_name("responsibility_spawnattrs_setdisclaim")
func responsibility_spawnattrs_setdisclaim(_ attr: UnsafeMutablePointer<posix_spawnattr_t?>, _ disclaim: Int32) -> Int32

private let FORWARDED_SIGNALS: [Int32] = [SIGTERM, SIGINT, SIGHUP, SIGQUIT]

func runLaunch(_ args: [String]) -> Never {
	guard args.first == "--", args.count >= 2, !args[1].isEmpty else {
		writeStderr("usage: helm-terminal-host launch -- <executable> [args...]\n")
		exit(64)
	}
	let program = args[1]
	let programArgs = Array(args.dropFirst(1))

	// Block the forwarded signals before the child exists, so none can be lost in between; a waiter thread
	// takes them with sigwait. The child gets an empty mask from posix_spawn.
	var forwarded = sigset_t()
	sigemptyset(&forwarded)
	for sig in FORWARDED_SIGNALS { sigaddset(&forwarded, sig) }
	pthread_sigmask(SIG_BLOCK, &forwarded, nil)

	var attr: posix_spawnattr_t? = nil
	posix_spawnattr_init(&attr)
	defer { posix_spawnattr_destroy(&attr) }
	posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK))
	var all = sigset_t()
	sigfillset(&all)
	posix_spawnattr_setsigdefault(&attr, &all)
	var none = sigset_t()
	sigemptyset(&none)
	posix_spawnattr_setsigmask(&attr, &none)
	let disclaimed = responsibility_spawnattrs_setdisclaim(&attr, 1)
	guard disclaimed == 0 else {
		writeStderr("helm-terminal-host launch: could not disclaim responsibility: \(errnoText(disclaimed))\n")
		exit(71)
	}

	var cArgv: [UnsafeMutablePointer<CChar>?] = programArgs.map { strdup($0) }
	cArgv.append(nil)
	var cEnv: [UnsafeMutablePointer<CChar>?] = []
	var entry = environ
	while let pointer = entry.pointee {
		let pair = String(cString: pointer)
		let key = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
		if !isUnsafeLaunchEnv(key) { cEnv.append(strdup(pair)) }
		entry += 1
	}
	cEnv.append(nil)
	var pid: pid_t = 0
	let spawned = posix_spawnp(&pid, program, nil, &attr, cArgv, cEnv)
	for pointer in cArgv { free(pointer) }
	for pointer in cEnv { free(pointer) }
	guard spawned == 0 else {
		writeStderr("helm-terminal-host launch: could not start \(program): \(errnoText(spawned))\n")
		exit(spawned == ENOENT ? 127 : 126)
	}

	let child = pid
	Thread.detachNewThread {
		var set = forwarded
		while true {
			var sig: Int32 = 0
			guard sigwait(&set, &sig) == 0 else { continue }
			kill(child, sig)
		}
	}

	var status: Int32 = 0
	while waitpid(child, &status, 0) < 0 {
		if errno == EINTR { continue }
		writeStderr("helm-terminal-host launch: waitpid: \(errnoText(errno))\n")
		exit(71)
	}
	let termination = status & 0x7f
	if termination == 0 { exit((status >> 8) & 0xff) }
	exit(128 + termination)
}
