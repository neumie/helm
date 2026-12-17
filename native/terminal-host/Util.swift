import Darwin
import Foundation

func writeStderr(_ text: String) {
	var bytes = Array(text.utf8)
	var offset = 0
	while offset < bytes.count {
		let n = bytes.withUnsafeMutableBytes { write(2, $0.baseAddress! + offset, $0.count - offset) }
		if n < 0 {
			if errno == EINTR { continue }
			return
		}
		offset += n
	}
}

private let logLock = NSLock()

/// One log line to stderr. Callers never pass environment, arguments or tokens.
func log(_ message: String) {
	let stamp = ISO8601DateFormatter().string(from: Date())
	logLock.lock()
	writeStderr("\(stamp) [helm-terminal-host \(getpid())] \(message)\n")
	logLock.unlock()
}

/// Compact JSON with sorted keys. NSNull for null.
func jsonLine(_ object: [String: Any]) -> String {
	guard
		let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]),
		let text = String(data: data, encoding: .utf8)
	else {
		return "{\"ok\":false,\"code\":\"internal\",\"message\":\"The host could not encode its answer.\"}"
	}
	return text
}

func errorResponse(_ code: String, _ message: String) -> [String: Any] {
	["ok": false, "code": code, "message": message]
}

func errnoText(_ code: Int32) -> String {
	String(cString: strerror(code))
}

/// A JSON integer (not a boolean, not fractional, within the safe range).
func jsonInt(_ value: Any?) -> Int? {
	guard let number = value as? NSNumber else { return nil }
	if CFGetTypeID(number) == CFBooleanGetTypeID() { return nil }
	let double = number.doubleValue
	guard double.isFinite, double == double.rounded(), abs(double) <= 9_007_199_254_740_991 else { return nil }
	return Int(double)
}

func jsonBool(_ value: Any?) -> Bool? {
	guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
	return number.boolValue
}

func homeDirectory() -> String {
	if let pw = getpwuid(getuid()), let dir = pw.pointee.pw_dir {
		return String(cString: dir)
	}
	return NSHomeDirectory()
}

/// The host's own executable (resolved; only used for `hello` and as the gate program).
func ownExecutable() -> String {
	var size: UInt32 = 0
	_ = _NSGetExecutablePath(nil, &size)
	var buffer = [CChar](repeating: 0, count: Int(size) + 1)
	guard _NSGetExecutablePath(&buffer, &size) == 0 else { return CommandLine.arguments[0] }
	let raw = String(cString: buffer)
	if let resolved = realpath(raw, nil) {
		defer { free(resolved) }
		return String(cString: resolved)
	}
	return raw
}

func isExecutableFile(_ path: String) -> Bool {
	var st = stat()
	guard stat(path, &st) == 0 else { return false }
	return (st.st_mode & S_IFMT) == S_IFREG && access(path, X_OK) == 0
}

func isDirectory(_ path: String) -> Bool {
	var st = stat()
	guard stat(path, &st) == 0 else { return false }
	return (st.st_mode & S_IFMT) == S_IFDIR
}

/// mkdir 0700 if missing, then require a real directory owned by this uid; tighten group/other bits.
/// Returns an error message, or nil when the directory is private.
func ensurePrivateDirectory(_ path: String) -> String? {
	if mkdir(path, 0o700) != 0 && errno != EEXIST {
		return "could not create \(path): \(errnoText(errno))"
	}
	var st = stat()
	guard lstat(path, &st) == 0 else { return "could not inspect \(path): \(errnoText(errno))" }
	if (st.st_mode & S_IFMT) == S_IFLNK { return "\(path) is a symbolic link" }
	if (st.st_mode & S_IFMT) != S_IFDIR { return "\(path) is not a directory" }
	if st.st_uid != getuid() { return "\(path) is owned by another user" }
	if (st.st_mode & 0o077) != 0 {
		if chmod(path, 0o700) != 0 { return "could not make \(path) private: \(errnoText(errno))" }
	}
	return nil
}

/// mkdir -p with 0700 for every created component (existing ones are left as they are).
func makeParents(_ path: String) {
	var current = ""
	for component in path.split(separator: "/", omittingEmptySubsequences: true) {
		current += "/\(component)"
		if mkdir(current, 0o700) != 0 && errno != EEXIST { return }
	}
}

func dirname(_ path: String) -> String {
	guard let slash = path.lastIndex(of: "/") else { return "." }
	if slash == path.startIndex { return "/" }
	return String(path[..<slash])
}

func basename(_ path: String) -> String {
	guard let slash = path.lastIndex(of: "/") else { return path }
	return String(path[path.index(after: slash)...])
}

func monotonicMs() -> Double {
	Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000
}

func sleepMs(_ ms: Int) {
	usleep(useconds_t(ms * 1000))
}

/// Environment a launched process must never inherit from whoever asked: dynamic-loader injection
/// (DYLD_*) runs foreign code inside a process that holds Full Disk Access, and ELECTRON_RUN_AS_NODE /
/// NODE_OPTIONS would turn the signed Helm.app into a plain Node runtime under Helm's own TCC grant.
/// This narrows the same-uid surface; it is not a boundary against a process running as the user.
func isUnsafeLaunchEnv(_ key: String) -> Bool {
	key.hasPrefix("DYLD_") || key == "ELECTRON_RUN_AS_NODE" || key == "NODE_OPTIONS"
}

/// Only loader injection is dropped from a terminal's environment (a shell may legitimately carry NODE_OPTIONS).
func isUnsafeTerminalEnv(_ key: String) -> Bool {
	key.hasPrefix("DYLD_")
}
