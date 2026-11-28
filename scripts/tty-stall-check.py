"""The terminal-stall check for ib watch's non-blocking output (SPEC section 8.16).

Runs scripts/tty-stall-check.ts on a fresh pty, its controlling terminal (so
/dev/tty is that pty), and plays a terminal that stops reading: it reads the
pty normally, stops for --stall seconds, then reads again. Prints what the
renderer measured (how late its 1 s timer ran, the writer's watch.log lines)
and what came through the pty (when the full redraw arrived after the stall).
--stall 0 is the throughput run: the reader never stops. A stall that lasts
past the end of the run (say --stop-at 4 --stall 5 --duration 6) checks the
exit instead: the exit drain's 1 s wait runs out and the restores wait for
the reader. In --mode writer it exits 1 when the timer ran more than 50 ms
late, when a --stall 0 run saw a stall, when the restore marker (a control
write queued before the exit drain) never arrived, or when the full redraw
or the final frame never arrived.

    python3 -I scripts/tty-stall-check.py [--stall 10] [--stop-at 3]
        [--duration 16] [--mode writer|stdout]

Run from the repository root. Uses only the standard library; -I keeps
Python from importing anything from the working directory.
"""

import argparse
import fcntl
import json
import os
import pty
import re
import select
import struct
import sys
import tempfile
import termios
import time

ROWS, COLS = 50, 100
CLEAR = b"\x1b[2J\x1b[H"
# Must match RESTORE_MARKER in tty-stall-check.ts.
RESTORE_MARKER = b"[tty-stall-check restore marker]"
# Writer mode fails when the renderer's 1 s timer runs later than this.
MAX_LATE_MS = 50


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--stall", type=float, default=10.0, help="seconds the reader stops reading (0: never)")
    parser.add_argument("--stop-at", type=float, default=3.0, help="seconds after start the reader stops")
    parser.add_argument("--duration", type=float, default=16.0, help="seconds the renderer runs")
    parser.add_argument("--mode", default="writer", choices=["writer", "stdout"])
    parser.add_argument("--interval-ms", type=int, default=100, help="the renderer's frame interval")
    parser.add_argument("--lines", type=int, default=40, help="lines per frame, each rewritten every frame")
    args = parser.parse_args()

    results_fd, results_path = tempfile.mkstemp(prefix="tty-stall-check-", suffix=".json")
    os.close(results_fd)
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tty-stall-check.ts")
    command = [
        "bun", script, "--results", results_path, "--mode", args.mode,
        "--duration-ms", str(int(args.duration * 1000)),
        "--interval-ms", str(args.interval_ms), "--lines", str(args.lines),
    ]

    pid, master = pty.fork()
    if pid == 0:
        # The child's stdin is the pty slave: size it before the renderer reads it.
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
        os.execvp(command[0], command)

    start = time.monotonic()
    chunks = []  # (seconds since start, bytes)
    stopped_at = resumed_at = None
    while True:
        now = time.monotonic() - start
        if args.stall > 0 and stopped_at is None and now >= args.stop_at:
            stopped_at = now
            time.sleep(args.stall)
            resumed_at = time.monotonic() - start
        ready, _, _ = select.select([master], [], [], 0.05)
        if not ready:
            continue
        try:
            data = os.read(master, 65536)
        except OSError:  # EIO: the child closed the pty
            break
        if not data:
            break
        chunks.append((time.monotonic() - start, data))
    _, status = os.waitpid(pid, 0)
    total = time.monotonic() - start

    with open(results_path) as f:
        results = json.load(f)
    os.unlink(results_path)

    print(f"mode {results['mode']} (output: {results['outputKind']}), {results['columns']}x{results['rows']}, "
          f"exit status {os.waitstatus_to_exitcode(status)}, ran {total:.1f} s")
    print(f"renderer: {results['frames']} frames every {results['intervalMs']} ms, "
          f"{results['fullRedraws']} full redraws, exit flush {results['exitFlushMs']} ms, "
          f"CPU {results['cpuMs']} ms")
    print(f"1 s timer lateness (ms), per tick: {[tick['lateMs'] for tick in results['ticks']]}")
    print(f"1 s timer max lateness: {results['maxLateMs']} ms")
    for event in results["events"]:
        print(f"  renderer +{event['t'] / 1000:.2f} s: {event['event']}")

    stream = b"".join(data for _, data in chunks)
    starts = []  # (offset in stream, arrival time) of each chunk
    offset = 0
    for t, data in chunks:
        starts.append((offset, t))
        offset += len(data)

    def arrival(at: int) -> float:
        """When the byte at stream offset `at` came through the pty."""
        return max(t for start, t in starts if start <= at)

    received = len(stream)
    print(f"pty: {received} bytes received ({received / 1024 / max(total, 0.001):.1f} KB/s over the run)")
    marker = stream.find(RESTORE_MARKER)
    if marker >= 0:
        print(f"restore marker (a control write queued before the exit drain) arrived at +{arrival(marker):.2f} s")
    else:
        print("restore marker: MISSING")
    if results["mode"] == "writer":
        if results["maxLateMs"] > MAX_LATE_MS:
            print(f"FAIL: the 1 s timer ran {results['maxLateMs']} ms late (limit {MAX_LATE_MS} ms)")
            return 1
        if resumed_at is None and any(event["event"].startswith("terminal: output backlog of") for event in results["events"]):
            print("FAIL: the writer saw a stall while the reader kept reading")
            return 1
        if marker < 0:
            print("FAIL: the restore marker never reached the terminal")
            return 1
    if resumed_at is None:
        return 0

    print(f"reader stopped at +{stopped_at:.2f} s, read again at +{resumed_at:.2f} s")
    resume_offset = next((start for start, t in starts if t >= resumed_at), received)
    print(f"pty: {resume_offset} bytes before the reader resumed, {received - resume_offset} after")
    after = stream[resume_offset:]
    final = re.search(rb"FINAL frame=(\d+)", after)
    if results["mode"] == "stdout":
        # The blocking path never drops a frame, so there is no redraw to look for.
        print(f"final frame on screen: {final.group(1).decode() if final else 'MISSING'} of {results['frames']}")
        return 0 if final else 1
    if any(event["event"].startswith("terminal: output still backlogged after the exit wait") for event in results["events"]):
        # The renderer finished while the reader was stopped: the exit wait ran
        # out, frames were dropped, and the restores waited for the reader.
        if marker < resume_offset:
            print("FAIL: the exit wait ran out, but the restore marker arrived before the reader resumed")
            return 1
        print(f"exit: the wait ran out, so the restores blocked until the reader resumed; "
              f"the renderer exited at +{total:.2f} s, {(total - resumed_at) * 1000:.0f} ms after it")
        return 0
    clear = after.find(CLEAR)
    if clear < 0:
        print("FAIL: no full redraw (clear screen) after the reader resumed")
        return 1
    redraw_at = arrival(resume_offset + clear)
    frame = re.search(rb"frame=(\d+)", after[clear:])
    print(f"catch-up: {clear} stale bytes drained, then the full redraw arrived "
          f"{(redraw_at - resumed_at) * 1000:.0f} ms after the reader resumed, showing frame {frame.group(1).decode() if frame else '?'}")
    print(f"final frame on screen: {final.group(1).decode() if final else 'MISSING'} of {results['frames']}")
    return 0 if final else 1


if __name__ == "__main__":
    sys.exit(main())
