import Darwin
import Foundation

struct ProcInfo {
	let pid: pid_t
	let ppid: pid_t
	let uid: uid_t
	let startSec: UInt64
	let startUsec: UInt64
}

func procInfo(_ pid: pid_t) -> ProcInfo? {
	guard pid > 0 else { return nil }
	var info = proc_bsdinfo()
	let size = Int32(MemoryLayout<proc_bsdinfo>.size)
	guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
	return ProcInfo(
		pid: pid,
		ppid: pid_t(info.pbi_ppid),
		uid: info.pbi_uid,
		startSec: info.pbi_start_tvsec,
		startUsec: info.pbi_start_tvusec
	)
}

/// The same process (pid AND kernel start time) is still running.
func isSameProcessAlive(pid: Int, startSec: Int, startUsec: Int) -> Bool {
	guard pid > 0, pid <= Int(Int32.max), let info = procInfo(pid_t(pid)) else { return false }
	return info.startSec == UInt64(startSec) && info.startUsec == UInt64(startUsec)
}

func allPids() -> [pid_t] {
	let estimate = proc_listallpids(nil, 0)
	guard estimate > 0 else { return [] }
	var buffer = [pid_t](repeating: 0, count: Int(estimate) + 256)
	let count = buffer.withUnsafeMutableBufferPointer { pointer in
		proc_listallpids(pointer.baseAddress, Int32(pointer.count * MemoryLayout<pid_t>.size))
	}
	guard count > 0 else { return [] }
	return Array(buffer.prefix(Int(count))).filter { $0 > 0 }
}

private let argMax: Int = {
	var mib: [Int32] = [CTL_KERN, KERN_ARGMAX]
	var value: Int32 = 0
	var size = MemoryLayout<Int32>.size
	if sysctl(&mib, 2, &value, &size, nil, 0) == 0 && value > 0 { return Int(value) }
	return 1 << 20
}()

/// Executable path and argv from KERN_PROCARGS2 (only readable for this uid's processes).
/// `buffer` is reused across a scan (KERN_ARGMAX bytes each).
func procArgs(_ pid: pid_t, buffer: inout [UInt8]) -> (exec: String, argv: [String])? {
	if buffer.count < argMax { buffer = [UInt8](repeating: 0, count: argMax) }
	var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
	var size = buffer.count
	let ok = buffer.withUnsafeMutableBytes { sysctl(&mib, 3, $0.baseAddress, &size, nil, 0) == 0 }
	guard ok, size > MemoryLayout<Int32>.size, size <= buffer.count else { return nil }
	let argc = buffer.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) }
	var index = MemoryLayout<Int32>.size
	func cString() -> String? {
		guard index < size else { return nil }
		let start = index
		while index < size && buffer[index] != 0 { index += 1 }
		return String(decoding: buffer[start..<index], as: UTF8.self)
	}
	guard let exec = cString() else { return nil }
	while index < size && buffer[index] == 0 { index += 1 }
	var argv: [String] = []
	for _ in 0..<max(0, Int(argc)) {
		guard index < size, let arg = cString() else { break }
		argv.append(arg)
		index += 1
	}
	return (exec, argv)
}

/// The dtach master serving `socket`: a process of this uid whose argv is `dtach -n <socket> ...`.
/// A forked child that has not exec'd yet carries the same argv, so prefer the one whose parent is not
/// itself a candidate; among several, the newest. `excluding` drops a launcher that has not exited yet:
/// it carries the same argv and is the master's parent, so it would otherwise be taken for the master.
func findMaster(socket: String, excluding: pid_t? = nil) -> ProcInfo? {
	let uid = getuid()
	var candidates: [ProcInfo] = []
	var buffer: [UInt8] = []
	for pid in allPids() where pid != excluding {
		guard let info = procInfo(pid), info.uid == uid else { continue }
		guard let args = procArgs(pid, buffer: &buffer), args.argv.count >= 3 else { continue }
		guard args.argv[1] == "-n", args.argv[2] == socket else { continue }
		guard basename(args.argv[0]) == "dtach" || basename(args.exec) == "dtach" else { continue }
		candidates.append(info)
	}
	let pids = Set(candidates.map(\.pid))
	let roots = candidates.filter { !pids.contains($0.ppid) }
	let pool = roots.isEmpty ? candidates : roots
	return pool.max { ($0.startSec, $0.startUsec) < ($1.startSec, $1.startUsec) }
}

/// dtach mode flags that are followed by the socket path (`dtach -n|-N|-A|-a|-c <socket> ...`).
let DTACH_SOCKET_FLAGS: Set<String> = ["-n", "-N", "-A", "-a", "-c"]

/// The owner rule on one process's argv: a dtach executable (argv[0] or the exec path) whose argv has a
/// mode flag followed by exactly `socket`. Deliberately broad: a legacy `dtach -A` master (or one renamed
/// away and still naming its original path) may own a socket that refuses connections.
func argvMayOwnSocket(exec: String, argv: [String], socket: String) -> Bool {
	guard !argv.isEmpty, basename(argv[0]) == "dtach" || basename(exec) == "dtach" else { return false }
	guard argv.count >= 3 else { return false }
	for index in 1..<(argv.count - 1) where DTACH_SOCKET_FLAGS.contains(argv[index]) && argv[index + 1] == socket {
		return true
	}
	return false
}

/// Any process of this uid that may still own `socket` (see `argvMayOwnSocket`), else nil. A refused
/// socket with such a process is never removed and never reported dead.
func possibleSocketOwner(socket: String) -> pid_t? {
	let uid = getuid()
	let me = getpid()
	var buffer: [UInt8] = []
	for pid in allPids() where pid != me {
		guard let info = procInfo(pid), info.uid == uid else { continue }
		guard let args = procArgs(pid, buffer: &buffer) else { continue }
		if argvMayOwnSocket(exec: args.exec, argv: args.argv, socket: socket) { return pid }
	}
	return nil
}

@_silgen_name("responsibility_get_pid_responsible_for_pid")
func responsibility_get_pid_responsible_for_pid(_ pid: pid_t) -> pid_t

func processPath(_ pid: pid_t) -> String? {
	var buffer = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
	let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
	guard length > 0 else { return nil }
	return String(cString: buffer)
}

func runResponsible(_ args: [String]) -> Never {
	var status: Int32 = 0
	for arg in args {
		guard let pid = Int32(arg), pid > 0 else {
			writeStderr("helm-terminal-host responsible: not a pid: \(arg)\n")
			status = 64
			continue
		}
		let responsible = responsibility_get_pid_responsible_for_pid(pid)
		var object: [String: Any] = ["pid": Int(pid), "responsiblePid": Int(responsible)]
		if responsible > 0, let path = processPath(responsible) {
			object["responsiblePath"] = path
		} else {
			object["responsiblePath"] = NSNull()
		}
		print(jsonLine(object))
	}
	exit(status)
}
