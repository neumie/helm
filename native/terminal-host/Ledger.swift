import Darwin
import Foundation

/// One master the host created. Never carries environment or arguments.
struct LedgerEntry {
	let socket: String
	let masterPid: Int
	let startSec: Int
	let startUsec: Int
	let hostPid: Int
	let hostBuild: String
	let createdAt: String

	var json: [String: Any] {
		[
			"socket": socket,
			"masterPid": masterPid,
			"startSec": startSec,
			"startUsec": startUsec,
			"hostPid": hostPid,
			"hostBuild": hostBuild,
			"createdAt": createdAt,
		]
	}

	init(socket: String, masterPid: Int, startSec: Int, startUsec: Int, hostPid: Int, hostBuild: String, createdAt: String) {
		self.socket = socket
		self.masterPid = masterPid
		self.startSec = startSec
		self.startUsec = startUsec
		self.hostPid = hostPid
		self.hostBuild = hostBuild
		self.createdAt = createdAt
	}

	init?(_ object: [String: Any]) {
		guard
			let socket = object["socket"] as? String,
			let masterPid = jsonInt(object["masterPid"]), masterPid > 0,
			let startSec = jsonInt(object["startSec"]), startSec >= 0,
			let startUsec = jsonInt(object["startUsec"]), startUsec >= 0,
			let hostPid = jsonInt(object["hostPid"]), hostPid > 0,
			let hostBuild = object["hostBuild"] as? String,
			let createdAt = object["createdAt"] as? String
		else { return nil }
		self.init(
			socket: socket, masterPid: masterPid, startSec: startSec, startUsec: startUsec, hostPid: hostPid,
			hostBuild: hostBuild, createdAt: createdAt)
	}

	var isAlive: Bool { isSameProcessAlive(pid: masterPid, startSec: startSec, startUsec: startUsec) }
}

let ledgerCompactBytes = 1 << 20
private let ledgerReadBytes = 16 << 20

final class Ledger {
	let path: String

	init(path: String) {
		self.path = path
	}

	/// Append one line with O_APPEND and fsync before the caller answers `created`.
	func append(_ entry: LedgerEntry) -> String? {
		let fd = open(path, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
		guard fd >= 0 else { return "open ledger: \(errnoText(errno))" }
		defer { close(fd) }
		let line = jsonLine(entry.json) + "\n"
		if let error = writeAll(fd, Array(line.utf8)) { return "write ledger: \(error)" }
		if fsync(fd) != 0 { return "fsync ledger: \(errnoText(errno))" }
		return nil
	}

	/// Every parsable entry in file order. Torn or foreign lines are skipped.
	func read() -> [LedgerEntry] {
		let fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
		guard fd >= 0 else { return [] }
		defer { close(fd) }
		var st = stat()
		guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { return [] }
		let size = Int(st.st_size)
		let offset = max(0, size - ledgerReadBytes)
		var bytes = [UInt8](repeating: 0, count: size - offset)
		var filled = 0
		while filled < bytes.count {
			let n = bytes.withUnsafeMutableBytes { pread(fd, $0.baseAddress! + filled, $0.count - filled, off_t(offset + filled)) }
			if n < 0 && errno == EINTR { continue }
			if n <= 0 { break }
			filled += n
		}
		var entries: [LedgerEntry] = []
		for line in bytes.prefix(filled).split(separator: UInt8(ascii: "\n")) {
			guard
				let object = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any],
				let entry = LedgerEntry(object)
			else { continue }
			entries.append(entry)
		}
		return entries
	}

	func newest(socket: String) -> LedgerEntry? {
		read().last { $0.socket == socket }
	}

	func size() -> Int {
		var st = stat()
		guard lstat(path, &st) == 0 else { return 0 }
		return Int(st.st_size)
	}

	/// Atomically rewrite the ledger with only entries whose master still runs. Callers serialize with appends.
	func compactIfNeeded() {
		guard size() > ledgerCompactBytes else { return }
		let live = read().filter(\.isAlive)
		let temp = "\(path).tmp-\(getpid())"
		unlink(temp)
		let fd = open(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
		guard fd >= 0 else {
			log("ledger compaction failed: \(errnoText(errno))")
			return
		}
		let text = live.map { jsonLine($0.json) + "\n" }.joined()
		let error = writeAll(fd, Array(text.utf8))
		let synced = fsync(fd) == 0
		close(fd)
		guard error == nil, synced, rename(temp, path) == 0 else {
			unlink(temp)
			log("ledger compaction failed")
			return
		}
		log("ledger compacted to \(live.count) live entries")
	}
}

func writeAll(_ fd: Int32, _ bytes: [UInt8]) -> String? {
	var offset = 0
	while offset < bytes.count {
		let n = bytes.withUnsafeBytes { write(fd, $0.baseAddress! + offset, $0.count - offset) }
		if n < 0 {
			if errno == EINTR { continue }
			return errnoText(errno)
		}
		offset += n
	}
	return nil
}

func isoNow() -> String {
	let formatter = ISO8601DateFormatter()
	formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
	return formatter.string(from: Date())
}
