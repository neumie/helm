// `gate` mode: runs as the program inside the dtach master's pty, before the real program.
//
// dtach -n discards pty output while no client is attached and leaves the pty at 0x0 with default termios.
// The gate sets node-pty's termios, then waits until the pty has a nonzero window size: dtach 0.9 sets it
// only when an attached client sends MSG_WINCH/MSG_REDRAW, so a size proves a client is listening and the
// program's first output is not lost. After --wait-ms it starts the program anyway (it never exits on its
// own: a master that ends is reaped by Helm). exec keeps the pid, so the program is the master's direct child.

import Darwin
import Foundation

private let TIOCGWINSZ_REQUEST: UInt = 0x4008_7468  // _IOR('t', 104, struct winsize)

func runGate(_ args: [String]) -> Never {
	var waitMs = 10_000
	var rlimitNofile: Int? = nil
	var index = 0
	while index < args.count && args[index] != "--" {
		let flag = args[index]
		let value = index + 1 < args.count ? Int(args[index + 1]) : nil
		switch flag {
		case "--wait-ms" where value != nil && value! >= 0:
			waitMs = value!
		case "--rlimit-nofile" where value != nil && value! > 0:
			rlimitNofile = value!
		default:
			writeStderr("helm-terminal-host gate: bad argument \(flag)\n")
			exit(127)
		}
		index += 2
	}
	guard index < args.count - 1 else {
		writeStderr("helm-terminal-host gate: no program given\n")
		exit(127)
	}
	let program = args[index + 1]
	let programArgs = Array(args[(index + 2)...])

	setNodePtyTermios()
	waitForWindowSize(timeoutMs: waitMs)

	// Process state for the program: default signals, empty mask, no inherited descriptors, umask 022.
	for sig in 1..<NSIG where sig != SIGKILL && sig != SIGSTOP {
		signal(sig, SIG_DFL)
	}
	var empty = sigset_t()
	sigemptyset(&empty)
	sigprocmask(SIG_SETMASK, &empty, nil)
	closeDescriptorsFrom(3)
	umask(0o022)
	if let wanted = rlimitNofile {
		var limit = rlimit()
		if getrlimit(RLIMIT_NOFILE, &limit) == 0 {
			limit.rlim_cur = min(rlim_t(wanted), limit.rlim_max)
			setrlimit(RLIMIT_NOFILE, &limit)
		}
	}

	var argv: [UnsafeMutablePointer<CChar>?] = ([program] + programArgs).map { strdup($0) }
	argv.append(nil)
	execv(program, argv)
	let code = errno
	writeStderr("helm-terminal-host gate: could not start \(program): \(errnoText(code))\n")
	exit(127)
}

/// Exactly node-pty's pty setup (node-pty/src/unix/pty.cc, macOS branch).
private func setNodePtyTermios() {
	var t = termios()
	t.c_iflag = tcflag_t(ICRNL | IXON | IXANY | IMAXBEL | BRKINT | IUTF8)
	t.c_oflag = tcflag_t(OPOST | ONLCR)
	t.c_cflag = tcflag_t(CREAD | CS8 | HUPCL)
	t.c_lflag = tcflag_t(ICANON | ISIG | IEXTEN | ECHO | ECHOE | ECHOK | ECHOKE | ECHOCTL)
	withUnsafeMutableBytes(of: &t.c_cc) { cc in
		cc[Int(VEOF)] = 4
		cc[Int(VEOL)] = 0xff
		cc[Int(VEOL2)] = 0xff
		cc[Int(VERASE)] = 0x7f
		cc[Int(VWERASE)] = 23
		cc[Int(VKILL)] = 21
		cc[Int(VREPRINT)] = 18
		cc[Int(VINTR)] = 3
		cc[Int(VQUIT)] = 0x1c
		cc[Int(VSUSP)] = 26
		cc[Int(VSTART)] = 17
		cc[Int(VSTOP)] = 19
		cc[Int(VLNEXT)] = 22
		cc[Int(VDISCARD)] = 15
		cc[Int(VMIN)] = 1
		cc[Int(VTIME)] = 0
		cc[Int(VDSUSP)] = 25
		cc[Int(VSTATUS)] = 20
	}
	cfsetispeed(&t, speed_t(B38400))
	cfsetospeed(&t, speed_t(B38400))
	if tcsetattr(0, TCSANOW, &t) != 0 {
		writeStderr("helm-terminal-host gate: could not set the terminal mode: \(errnoText(errno))\n")
	}
}

private func waitForWindowSize(timeoutMs: Int) {
	let deadline = monotonicMs() + Double(timeoutMs)
	while true {
		var size = winsize()
		let result = withUnsafeMutablePointer(to: &size) { ioctl(0, TIOCGWINSZ_REQUEST, $0) }
		if result == 0 && size.ws_row > 0 && size.ws_col > 0 { return }
		if monotonicMs() >= deadline { return }
		sleepMs(25)
	}
}

private func closeDescriptorsFrom(_ lowest: Int32) {
	let pid = getpid()
	let bytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, nil, 0)
	if bytes > 0 {
		let capacity = Int(bytes) / MemoryLayout<proc_fdinfo>.size + 64
		var fds = [proc_fdinfo](repeating: proc_fdinfo(), count: capacity)
		let filled = fds.withUnsafeMutableBytes { proc_pidinfo(pid, PROC_PIDLISTFDS, 0, $0.baseAddress, Int32($0.count)) }
		if filled > 0 {
			for info in fds.prefix(Int(filled) / MemoryLayout<proc_fdinfo>.size) where info.proc_fd >= lowest {
				close(info.proc_fd)
			}
			return
		}
	}
	let top = min(Int32(getdtablesize()), 65_536)
	var fd = lowest
	while fd < top {
		close(fd)
		fd += 1
	}
}
