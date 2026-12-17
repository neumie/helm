// `create`: start a dtach master with posix_spawn, so the master (and the shell inside it) stays this
// host's TCC responsibility. Responsibility is deliberately NOT disclaimed.

import Darwin
import Foundation

/// A create's worst case must stay well under the client's 15 s create timeout:
/// queue budget (3 s) + launcher wait (5 s) + socket probe (1 s).
private let LAUNCHER_WAIT_MS = 5_000
/// A create that waited longer than this (from accept) before its master would start is refused unstarted:
/// its client may already have given up and reported it as uncertain.
let CREATE_QUEUE_BUDGET_MS = 3_000.0
private let LAUNCHER_OUTPUT_BYTES = 8 * 1024
private let ENV_ENTRIES = 1024
private let ENV_BYTES = 256 * 1024
private let ARG_COUNT = 256
private let ARG_BYTES = 64 * 1024
private let PATH_BYTES = 1024

private struct CreateSpec {
	let socket: String
	let place: SocketPlace
	let program: String
	let args: [String]
	let env: [String]
	let cwd: String
	let gate: Bool
	let rlimitNofile: Int?
}

extension Server {
	/// Returns the answer plus a log summary (socket basename + outcome, never env or args).
	func create(_ request: [String: Any], from connection: Connection) -> ([String: Any], String) {
		let socketName = (request["socket"] as? String).map(basename) ?? "?"
		switch parseCreate(request) {
		case .failure(let code, let message):
			return (errorResponse(code, message), "\(socketName) refused \(code)")
		case .success(let spec):
			let response = createQueue.sync { createSerialized(spec, from: connection) }
			let outcome = (response["result"] as? String) ?? (response["code"] as? String) ?? "?"
			return (response, "\(socketName) \(outcome)")
		}
	}

	private enum Parsed {
		case success(CreateSpec)
		case failure(String, String)
	}

	private func parseCreate(_ request: [String: Any]) -> Parsed {
		guard let socket = request["socket"] as? String else { return .failure("invalid", "socket must be a string.") }
		guard let place = validateSocket(socket, roots: config.roots) else {
			return .failure("root", "The socket must be <root>/<id>.sock or <root>/profiles/<profile>/<id>.sock under this host's roots.")
		}
		guard let program = request["program"] as? String, isAbsolutePath(program) else {
			return .failure("invalid", "program must be an absolute path.")
		}
		guard isExecutableFile(program) else { return .failure("invalid", "program is not an executable file.") }
		guard let cwd = request["cwd"] as? String, isAbsolutePath(cwd) else {
			return .failure("invalid", "cwd must be an absolute path.")
		}
		guard isDirectory(cwd) else { return .failure("invalid", "cwd is not an existing directory.") }

		guard let rawArgs = request["args"] as? [Any], rawArgs.count <= ARG_COUNT else {
			return .failure("invalid", "args must be an array of at most \(ARG_COUNT) strings.")
		}
		var args: [String] = []
		var argBytes = 0
		for value in rawArgs {
			guard let arg = value as? String, !arg.contains("\0") else { return .failure("invalid", "args must be strings without NUL.") }
			argBytes += arg.utf8.count
			args.append(arg)
		}
		guard argBytes <= ARG_BYTES else { return .failure("invalid", "args are too large.") }

		guard let rawEnv = request["env"] as? [String: Any], rawEnv.count <= ENV_ENTRIES else {
			return .failure("invalid", "env must be an object of at most \(ENV_ENTRIES) strings.")
		}
		var env: [String] = []
		var envBytes = 0
		for key in rawEnv.keys.sorted() {
			guard let value = rawEnv[key] as? String else { return .failure("invalid", "env values must be strings.") }
			guard !key.isEmpty, !key.contains("="), !key.contains("\0"), !value.contains("\0") else {
				return .failure("invalid", "env keys must be non-empty without '=' or NUL, values without NUL.")
			}
			let pair = "\(key)=\(value)"
			envBytes += pair.utf8.count
			// Counted against the bound but never passed on: no loader injection into a shell with Full Disk Access.
			if isUnsafeTerminalEnv(key) { continue }
			env.append(pair)
		}
		guard envBytes <= ENV_BYTES else { return .failure("invalid", "env is too large.") }

		guard let gate = jsonBool(request["gate"]) else { return .failure("invalid", "gate must be a boolean.") }
		var rlimitNofile: Int? = nil
		if request.keys.contains("rlimitNofile") {
			guard let value = jsonInt(request["rlimitNofile"]), value > 0, value <= Int(Int32.max) else {
				return .failure("invalid", "rlimitNofile must be a positive integer.")
			}
			rlimitNofile = value
		}
		return .success(
			CreateSpec(
				socket: socket, place: place, program: program, args: args, env: env, cwd: cwd, gate: gate,
				rlimitNofile: rlimitNofile))
	}

	private func createSerialized(_ spec: CreateSpec, from connection: Connection) -> [String: Any] {
		if let error = preparePrivateDirectories(spec.place) {
			return errorResponse("root", "The socket directory is not private: \(error)")
		}

		switch probeSocket(spec.socket) {
		case .live:
			let master = findMaster(socket: spec.socket)
			return ["ok": true, "result": "existing", "masterPid": master.map { Int($0.pid) } ?? NSNull()]
		case .absent:
			break
		case .refused:
			var st = stat()
			guard
				lstat(spec.socket, &st) == 0, (st.st_mode & S_IFMT) == S_IFSOCK, st.st_uid == getuid(),
				possibleSocketOwner(socket: spec.socket) == nil
			else {
				return errorResponse("unknown-socket", "The socket refused connections but may still belong to a running master.")
			}
			guard unlink(spec.socket) == 0 || errno == ENOENT else {
				return errorResponse("unknown-socket", "The stale socket could not be removed: \(errnoText(errno)).")
			}
			log("removed stale socket \(basename(spec.socket))")
		case .other(let code):
			return errorResponse("unknown-socket", "The socket's state is unknown (\(errnoText(code))).")
		}

		// Queued behind other creates: start nothing for a requester that is gone or waited too long.
		if !connection.peerStillOpen() {
			log("create \(basename(spec.socket)) not started: the requester is gone")
			return errorResponse("spawn", "The requester closed the connection; nothing was started.")
		}
		if monotonicMs() - connection.acceptedAt > CREATE_QUEUE_BUDGET_MS {
			log("create \(basename(spec.socket)) not started: it waited too long")
			return errorResponse("spawn", "the request waited too long; nothing was started")
		}
		return spawnMaster(spec)
	}

	private func preparePrivateDirectories(_ place: SocketPlace) -> String? {
		if let error = ensurePrivateDirectory(place.root) { return error }
		guard let profile = place.profile else { return nil }
		if let error = ensurePrivateDirectory("\(place.root)/profiles") { return error }
		return ensurePrivateDirectory("\(place.root)/profiles/\(profile)")
	}

	private func spawnMaster(_ spec: CreateSpec) -> [String: Any] {
		var argv = [config.dtach, "-n", spec.socket, "-E", "-r", "winch"]
		if spec.gate {
			argv += [config.executable, "gate"]
			if let ms = config.gateWaitMs { argv += ["--wait-ms", String(ms)] }
			if let limit = spec.rlimitNofile { argv += ["--rlimit-nofile", String(limit)] }
			argv += ["--", spec.program]
		} else {
			argv.append(spec.program)
		}
		argv += spec.args

		var pipeFds: [Int32] = [-1, -1]
		guard pipe(&pipeFds) == 0 else { return errorResponse("spawn", "pipe: \(errnoText(errno))") }
		let readEnd = pipeFds[0]
		let writeEnd = pipeFds[1]
		_ = fcntl(readEnd, F_SETFD, FD_CLOEXEC)
		_ = fcntl(writeEnd, F_SETFD, FD_CLOEXEC)
		_ = fcntl(readEnd, F_SETFL, fcntl(readEnd, F_GETFL) | O_NONBLOCK)

		var attr: posix_spawnattr_t? = nil
		posix_spawnattr_init(&attr)
		defer { posix_spawnattr_destroy(&attr) }
		let flags = POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK
		posix_spawnattr_setflags(&attr, Int16(flags))
		var all = sigset_t()
		sigfillset(&all)
		posix_spawnattr_setsigdefault(&attr, &all)
		var none = sigset_t()
		sigemptyset(&none)
		posix_spawnattr_setsigmask(&attr, &none)

		var actions: posix_spawn_file_actions_t? = nil
		posix_spawn_file_actions_init(&actions)
		defer { posix_spawn_file_actions_destroy(&actions) }
		posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
		posix_spawn_file_actions_adddup2(&actions, writeEnd, 1)
		posix_spawn_file_actions_adddup2(&actions, writeEnd, 2)
		posix_spawn_file_actions_addchdir_np(&actions, spec.cwd)

		var cArgv: [UnsafeMutablePointer<CChar>?] = argv.map { strdup($0) }
		cArgv.append(nil)
		var cEnv: [UnsafeMutablePointer<CChar>?] = spec.env.map { strdup($0) }
		cEnv.append(nil)
		defer {
			for pointer in cArgv { free(pointer) }
			for pointer in cEnv { free(pointer) }
		}

		var pid: pid_t = 0
		let spawned = posix_spawn(&pid, config.dtach, &actions, &attr, cArgv, cEnv)
		close(writeEnd)
		guard spawned == 0 else {
			close(readEnd)
			return errorResponse("spawn", "dtach could not be started: \(errnoText(spawned)).")
		}

		// The launcher exits once the master is up (or failed). Drain its output meanwhile, bounded.
		var output = [UInt8]()
		var chunk = [UInt8](repeating: 0, count: 4096)
		func drain() {
			while true {
				let n = chunk.withUnsafeMutableBytes { read(readEnd, $0.baseAddress!, $0.count) }
				if n < 0 && errno == EINTR { continue }
				if n <= 0 { return }
				let room = LAUNCHER_OUTPUT_BYTES - output.count
				if room > 0 { output.append(contentsOf: chunk.prefix(min(n, room))) }
			}
		}
		var status: Int32 = 0
		var exited = false
		let deadline = monotonicMs() + Double(LAUNCHER_WAIT_MS)
		while monotonicMs() < deadline {
			drain()
			let waited = waitpid(pid, &status, WNOHANG)
			if waited == pid {
				exited = true
				break
			}
			if waited < 0 && errno != EINTR {
				exited = true
				status = -1
				break
			}
			sleepMs(10)
		}
		drain()
		close(readEnd)
		let message = String(decoding: output, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)

		if !exited {
			// Reap it whenever it ends; never signal it: a master may already be running.
			let launcher = pid
			Thread.detachNewThread {
				var ignored: Int32 = 0
				while waitpid(launcher, &ignored, 0) < 0 && errno == EINTR {}
			}
			log("dtach launcher for \(basename(spec.socket)) still running after \(LAUNCHER_WAIT_MS)ms")
		}
		let exitedCleanly = exited && status >= 0 && (status & 0x7f) == 0 && ((status >> 8) & 0xff) == 0

		var live = false
		for _ in 0..<50 {
			if case .live = probeSocket(spec.socket) {
				live = true
				break
			}
			if exited && !exitedCleanly { break }
			sleepMs(20)
		}
		guard live else {
			if !exited {
				return errorResponse("uncertain", "dtach did not finish starting the terminal in time; a master may be running.")
			}
			let reason = message.isEmpty ? "dtach exited with status \(status) and no master is listening." : message
			return errorResponse("spawn", reason)
		}
		if exited && !exitedCleanly {
			// The socket answers although the launcher failed: not ours to claim, not provably absent.
			return errorResponse("uncertain", "dtach reported a failure but the socket answers: \(message)")
		}

		// A launcher still running has the master's argv and is its parent: never take it for the master.
		guard let master = findMaster(socket: spec.socket, excluding: exited ? nil : pid) else {
			return errorResponse("uncertain", "The terminal started but its master process could not be identified.")
		}
		let entry = LedgerEntry(
			socket: spec.socket,
			masterPid: Int(master.pid),
			startSec: Int(master.startSec),
			startUsec: Int(master.startUsec),
			hostPid: Int(getpid()),
			hostBuild: BUILD_ID,
			createdAt: isoNow()
		)
		if let error = ledger.append(entry) {
			log("ledger append failed: \(error)")
			return errorResponse("uncertain", "The terminal started but the host could not record it.")
		}
		ledger.compactIfNeeded()
		return ["ok": true, "result": "created", "masterPid": Int(master.pid)]
	}
}

private func isAbsolutePath(_ path: String) -> Bool {
	path.hasPrefix("/") && !path.contains("\0") && path.utf8.count <= PATH_BYTES
}
