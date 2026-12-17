// `serve` mode: the control socket. One JSON request line per connection, one JSON answer line, close.
// Never log a request: `create` carries a terminal's whole environment (Claude hook token included).

import Darwin
import Foundation

let REQUEST_BYTES = 512 * 1024
private let READ_TIMEOUT_SEC = 5
private let FDA_PROBE_PATH = "/Library/Application Support/com.apple.TCC/TCC.db"

struct ServeConfig {
	var control: String
	var lock: String
	var ledger: String
	var roots: [String]
	var dtach: String
	var gateWaitMs: Int?
	let executable: String
}

func parseServeConfig(_ args: [String]) -> ServeConfig {
	let home = homeDirectory()
	let dir = "\(home)/.helm/terminal-host"
	let uid = getuid()
	var config = ServeConfig(
		control: "\(dir)/control.sock",
		lock: "\(dir)/host.lock",
		ledger: "\(dir)/created.jsonl",
		roots: [],
		dtach: "",
		gateWaitMs: nil,
		executable: ownExecutable()
	)
	func fail(_ message: String) -> Never {
		writeStderr("helm-terminal-host serve: \(message)\n")
		exit(64)
	}
	var index = 0
	while index < args.count {
		let flag = args[index]
		guard index + 1 < args.count else { fail("\(flag) needs a value") }
		let value = args[index + 1]
		switch flag {
		case "--control": config.control = value
		case "--lock": config.lock = value
		case "--ledger": config.ledger = value
		case "--root": config.roots.append(value)
		case "--dtach": config.dtach = value
		case "--gate-wait-ms":
			guard let ms = Int(value), ms >= 0 else { fail("--gate-wait-ms needs a non-negative integer") }
			config.gateWaitMs = ms
		default: fail("unknown argument \(flag)")
		}
		index += 2
	}
	if config.roots.isEmpty { config.roots = ["/tmp/helm-\(uid)", "/tmp/helm-probe-\(uid)"] }
	config.roots = config.roots.map { root in
		var trimmed = root
		while trimmed.count > 1 && trimmed.hasSuffix("/") { trimmed.removeLast() }
		return trimmed
	}
	for root in config.roots where !root.hasPrefix("/") || root == "/" || root.split(separator: "/").contains("..") {
		fail("--root must be an absolute directory: \(root)")
	}
	for path in [config.control, config.lock, config.ledger] where !path.hasPrefix("/") {
		fail("paths must be absolute: \(path)")
	}
	if config.dtach.isEmpty {
		// The allowlisted path as is: never resolved into the Cellar (argv `dtach` is what Helm attests).
		guard let found = ["/opt/homebrew/bin/dtach", "/usr/local/bin/dtach"].first(where: isExecutableFile) else {
			fail("dtach not found in /opt/homebrew/bin or /usr/local/bin")
		}
		config.dtach = found
	} else if !config.dtach.hasPrefix("/") || !isExecutableFile(config.dtach) {
		fail("--dtach must be an absolute executable path")
	}
	return config
}

func runServe(_ args: [String]) -> Never {
	let config = parseServeConfig(args)
	signal(SIGPIPE, SIG_IGN)

	let controlDir = dirname(config.control)
	makeParents(dirname(controlDir))
	if let error = ensurePrivateDirectory(controlDir) {
		log("refusing control directory: \(error)")
		exit(78)
	}
	for path in [config.lock, config.ledger] {
		let dir = dirname(path)
		if dir != controlDir {
			makeParents(dirname(dir))
			if let error = ensurePrivateDirectory(dir) {
				log("refusing directory: \(error)")
				exit(78)
			}
		}
	}

	// Singleton: hold the lock before touching the control socket.
	let lockFd = open(config.lock, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
	guard lockFd >= 0 else {
		log("could not open lock: \(errnoText(errno))")
		exit(78)
	}
	if flock(lockFd, LOCK_EX | LOCK_NB) != 0 {
		log("another host holds the lock; exiting")
		exit(75)
	}

	guard Array(config.control.utf8).count <= 103 else {
		log("control socket path is too long")
		exit(64)
	}
	var st = stat()
	if lstat(config.control, &st) == 0 {
		if (st.st_mode & S_IFMT) == S_IFDIR {
			log("control path is a directory")
			exit(78)
		}
		unlink(config.control)
	}
	let listener = socket(AF_UNIX, SOCK_STREAM, 0)
	guard listener >= 0 else {
		log("socket: \(errnoText(errno))")
		exit(71)
	}
	_ = fcntl(listener, F_SETFD, FD_CLOEXEC)
	var addr = unixAddress(config.control)!
	let bound = withUnsafePointer(to: &addr) {
		$0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
	}
	guard bound == 0 else {
		log("bind: \(errnoText(errno))")
		exit(71)
	}
	chmod(config.control, 0o600)
	guard listen(listener, 64) == 0 else {
		log("listen: \(errnoText(errno))")
		exit(71)
	}

	let server = Server(config: config)
	log("serving protocol \(PROTOCOL) build \(BUILD_ID) on \(basename(config.control)), \(config.roots.count) root(s)")
	let workers = DispatchQueue(label: "helm-terminal-host.connections", attributes: .concurrent)
	while true {
		let fd = accept(listener, nil, nil)
		let acceptedAt = monotonicMs()
		if fd < 0 {
			if errno == EINTR || errno == ECONNABORTED { continue }
			log("accept: \(errnoText(errno))")
			sleepMs(100)
			continue
		}
		_ = fcntl(fd, F_SETFD, FD_CLOEXEC)
		var peerUid: uid_t = 0
		var peerGid: gid_t = 0
		guard getpeereid(fd, &peerUid, &peerGid) == 0, peerUid == getuid() else {
			close(fd)
			continue
		}
		workers.async { server.handle(Connection(fd: fd, acceptedAt: acceptedAt)) }
	}
}

func unixAddress(_ path: String) -> sockaddr_un? {
	var addr = sockaddr_un()
	let bytes = Array(path.utf8)
	let capacity = MemoryLayout.size(ofValue: addr.sun_path)
	guard bytes.count < capacity else { return nil }
	addr.sun_family = sa_family_t(AF_UNIX)
	addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
	withUnsafeMutableBytes(of: &addr.sun_path) { buffer in
		for (offset, byte) in bytes.enumerated() { buffer[offset] = byte }
		buffer[bytes.count] = 0
	}
	return addr
}

/// One accepted control connection (one request line, one answer line).
struct Connection {
	let fd: Int32
	/// monotonicMs() at accept: a create's queue budget counts from here.
	let acceptedAt: Double

	/// The requester has not closed its end: no EOF, no hangup, no error. Never blocks and never consumes
	/// data (extra bytes after the request line count as open).
	func peerStillOpen() -> Bool {
		var pfd = pollfd(fd: fd, events: Int16(POLLIN | POLLHUP), revents: 0)
		let ready = poll(&pfd, 1, 0)
		if ready < 0 { return errno == EINTR }
		if ready == 0 { return true }
		if (pfd.revents & Int16(POLLHUP | POLLERR | POLLNVAL)) != 0 { return false }
		var byte: UInt8 = 0
		let n = recv(fd, &byte, 1, MSG_PEEK | MSG_DONTWAIT)
		if n > 0 { return true }
		if n == 0 { return false }
		return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR
	}
}

final class Server {
	let config: ServeConfig
	let ledger: Ledger
	/// Every create (and list's compaction) runs here, one at a time.
	let createQueue = DispatchQueue(label: "helm-terminal-host.create")

	init(config: ServeConfig) {
		self.config = config
		self.ledger = Ledger(path: config.ledger)
	}

	func handle(_ connection: Connection) {
		let fd = connection.fd
		defer { close(fd) }
		var timeout = timeval(tv_sec: READ_TIMEOUT_SEC, tv_usec: 0)
		setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
		setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
		var noSigpipe: Int32 = 1
		setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigpipe, socklen_t(MemoryLayout<Int32>.size))

		let response: [String: Any]
		switch readLine(fd) {
		case .line(let data): response = respond(to: data, from: connection)
		case .tooLarge: response = errorResponse("invalid", "The request is too large.")
		case .failed: return
		}
		_ = writeAll(fd, Array((jsonLine(response) + "\n").utf8))
	}

	private enum ReadResult {
		case line(Data)
		case tooLarge
		case failed
	}

	private func readLine(_ fd: Int32) -> ReadResult {
		var buffer = [UInt8]()
		var chunk = [UInt8](repeating: 0, count: 64 * 1024)
		let deadline = monotonicMs() + Double(READ_TIMEOUT_SEC * 1000)
		while monotonicMs() < deadline {
			let n = chunk.withUnsafeMutableBytes { read(fd, $0.baseAddress!, $0.count) }
			if n < 0 {
				if errno == EINTR { continue }
				return .failed
			}
			if n == 0 { return .failed }
			let start = buffer.count
			buffer.append(contentsOf: chunk.prefix(n))
			if let newline = buffer[start...].firstIndex(of: UInt8(ascii: "\n")) {
				if newline > REQUEST_BYTES { return .tooLarge }
				return .line(Data(buffer[..<newline]))
			}
			if buffer.count > REQUEST_BYTES { return .tooLarge }
		}
		return .failed
	}

	func respond(to data: Data, from connection: Connection) -> [String: Any] {
		guard let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
			return errorResponse("invalid", "The request is not a JSON object.")
		}
		guard let op = request["op"] as? String else { return errorResponse("invalid", "The request has no op.") }
		if op == "hello" { return hello() }
		guard let version = jsonInt(request["v"]) else { return errorResponse("invalid", "The request has no protocol version.") }
		guard version == PROTOCOL else {
			return errorResponse("version", "This terminal host speaks protocol \(PROTOCOL), the request uses \(version).")
		}
		let started = monotonicMs()
		switch op {
		case "create":
			let (response, summary) = create(request, from: connection)
			log("create \(summary) \(Int(monotonicMs() - started))ms")
			return response
		case "lookup":
			let response = lookup(request)
			return response
		case "list":
			return createQueue.sync { list() }
		default:
			return errorResponse("invalid", "Unknown op.")
		}
	}

	func hello() -> [String: Any] {
		var response: [String: Any] = [
			"ok": true,
			"protocol": PROTOCOL,
			"pid": Int(getpid()),
			"build": BUILD_ID,
			"executable": config.executable,
			"roots": config.roots,
		]
		let (state, detail) = probeFullDiskAccess()
		response["fda"] = state
		if let detail { response["fdaDetail"] = detail }
		return response
	}

	func lookup(_ request: [String: Any]) -> [String: Any] {
		guard let socket = request["socket"] as? String else { return errorResponse("invalid", "socket must be a string.") }
		guard validateSocket(socket, roots: config.roots) != nil else {
			return errorResponse("root", "The socket is not under one of this host's roots.")
		}
		let state: String
		var masterPid: Any = NSNull()
		switch probeSocket(socket) {
		case .live:
			state = "live"
			if let master = findMaster(socket: socket) { masterPid = Int(master.pid) }
		case .refused:
			// Dead only when no dtach process of this uid names the socket in any mode (-n, -N, -A, -a, -c).
			state = possibleSocketOwner(socket: socket) == nil ? "dead" : "unknown"
		case .absent:
			state = "absent"
		case .other:
			state = "unknown"
		}
		let entry = ledger.newest(socket: socket)
		return ["ok": true, "state": state, "masterPid": masterPid, "ledger": entry?.json ?? NSNull()]
	}

	func list() -> [String: Any] {
		ledger.compactIfNeeded()
		let entries = ledger.read().filter(\.isAlive).map(\.json)
		return ["ok": true, "entries": entries]
	}
}

/// Full Disk Access of this process, read from a file only FDA can open and that never raises a consent dialog.
func probeFullDiskAccess() -> (String, String?) {
	let fd = open(FDA_PROBE_PATH, O_RDONLY | O_CLOEXEC)
	if fd < 0 {
		let code = errno
		if code == EPERM || code == EACCES { return ("denied", nil) }
		return ("unknown", "open: \(errnoText(code))")
	}
	defer { close(fd) }
	var bytes = [UInt8](repeating: 0, count: 16)
	let n = bytes.withUnsafeMutableBytes { read(fd, $0.baseAddress!, $0.count) }
	if n > 0 { return ("granted", nil) }
	let code = errno
	if n < 0 && (code == EPERM || code == EACCES) { return ("denied", nil) }
	return ("unknown", n < 0 ? "read: \(errnoText(code))" : "read: empty file")
}

enum SocketProbe {
	case live
	case refused
	case absent
	case other(Int32)
}

/// Non-blocking connect: a live dtach master accepts at once. Only ECONNREFUSED/ENOENT are conclusive.
func probeSocket(_ path: String) -> SocketProbe {
	guard var addr = unixAddress(path) else { return .other(ENAMETOOLONG) }
	let fd = socket(AF_UNIX, SOCK_STREAM, 0)
	guard fd >= 0 else { return .other(errno) }
	defer { close(fd) }
	_ = fcntl(fd, F_SETFD, FD_CLOEXEC)
	var noSigpipe: Int32 = 1
	setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigpipe, socklen_t(MemoryLayout<Int32>.size))
	_ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
	let result = withUnsafePointer(to: &addr) {
		$0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
	}
	if result == 0 { return .live }
	let code = errno
	switch code {
	case ECONNREFUSED: return .refused
	case ENOENT: return .absent
	case EINPROGRESS:
		var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
		guard poll(&pfd, 1, 1000) == 1 else { return .other(ETIMEDOUT) }
		var soError: Int32 = 0
		var length = socklen_t(MemoryLayout<Int32>.size)
		getsockopt(fd, SOL_SOCKET, SO_ERROR, &soError, &length)
		if soError == 0 { return .live }
		if soError == ECONNREFUSED { return .refused }
		if soError == ENOENT { return .absent }
		return .other(soError)
	default:
		return .other(code)
	}
}

struct SocketPlace {
	let root: String
	/// nil = directly under the root (the work profile).
	let profile: String?
}

private func isSessionId(_ text: Substring) -> Bool {
	guard (1...64).contains(text.utf8.count) else { return false }
	return text.utf8.allSatisfy { byte in
		(byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || byte == 0x2d
	}
}

private func isProfileId(_ text: Substring) -> Bool {
	if text == "work" { return true }
	guard text.hasPrefix("profile-") else { return false }
	let hex = text.dropFirst("profile-".count)
	return hex.utf8.count == 12 && hex.utf8.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
}

/// `<root>/<id>.sock` or `<root>/profiles/<profile>/<id>.sock` for a configured root, else nil.
func validateSocket(_ socket: String, roots: [String]) -> SocketPlace? {
	guard socket.hasPrefix("/"), !socket.contains("\0"), socket.utf8.count <= 103 else { return nil }
	let components = socket.split(separator: "/", omittingEmptySubsequences: false)
	guard !components.contains(".."), !components.contains(".") else { return nil }
	for root in roots where socket.hasPrefix(root + "/") {
		let rest = socket.dropFirst(root.count + 1).split(separator: "/", omittingEmptySubsequences: false)
		let file: Substring
		var profile: String? = nil
		if rest.count == 1 {
			file = rest[0]
		} else if rest.count == 3 && rest[0] == "profiles" && isProfileId(rest[1]) {
			profile = String(rest[1])
			file = rest[2]
		} else {
			continue
		}
		guard file.hasSuffix(".sock"), isSessionId(file.dropLast(".sock".count)) else { continue }
		return SocketPlace(root: root, profile: profile)
	}
	return nil
}
