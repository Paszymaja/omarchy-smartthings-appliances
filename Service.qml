import QtQuick
import Quickshell
import Quickshell.Io
import "Model.js" as Model

// Polls the SmartThings CLI via `verify_exec.py`, which opens the configured
// absolute CLI path once (checking ownership and non-group/world-writable
// modes from `/` down to the file), verifies its SHA-256 on that open file
// descriptor against the pinned SmartThings CLI 3.0.1 release digests (or an
// explicit `cliSha256`), and executes that exact fd with `fexecve`. Both
// stdout and stderr are byte-capped while reading and fail closed with SIGKILL.
QtObject {
  id: root

  property var settings: ({})
  property bool panelOpen: false

  readonly property string cliPathSetting: String(setting("cliPath", Model.CLI_DEFAULT_PATH)).trim()
  readonly property string cliSha256Setting: String(setting("cliSha256", "")).trim()
  readonly property int refreshIntervalSec: Math.max(15, Math.min(3600, Number(setting("refreshIntervalSec", 60)) || 60))
  readonly property bool pollInBackground: setting("pollInBackground", true) === true
  readonly property int timeoutMs: 45000
  readonly property int maxStdoutBytes: Model.MAX_STDOUT_BYTES
  readonly property int maxStderrBytes: 16 * 1024
  readonly property string helperPath: {
    const url = String(Qt.resolvedUrl("verify_exec.py"))
    if (url.indexOf("file://") !== 0) return ""
    return decodeURIComponent(url.slice(7))
  }

  // Sorted once per successful poll (not per clock tick) so the panel's
  // Repeaters keep their delegates between ticks.
  property var sortedDevices: []
  property var activeDevices: []
  property var idleDevices: []
  property bool loaded: false
  readonly property bool busy: cliProcess.running
  // "" | "missing" | "badPath" | "badSha256" | "unsafePath" | "unverified" | "timeout" | "overflow" | "auth" | "parse" | "failed"
  property string error: ""
  property real lastUpdatedMs: 0
  property real nowMs: Date.now()
  property bool destroying: false

  readonly property bool anyActive: activeDevices.length > 0
  readonly property bool anyDoorOpen: sortedDevices.some(function(d) { return d.doorOpen })

  function setting(name, fallback) {
    const value = settings ? settings[name] : undefined
    return value === undefined || value === null ? fallback : value
  }

  function byteLength(buf) {
    if (!buf) return 0
    if (typeof buf.byteLength === "number") return buf.byteLength
    if (typeof buf.length === "number") return buf.length
    return 0
  }

  function terminateProcess(p) {
    if (!p.running) return
    p.signal(9)
    p.running = false
  }

  function refresh() {
    if (busy || destroying) return
    if (helperPath === "") {
      fail("unverified")
      return
    }
    const pathResult = Model.resolveCliPath(cliPathSetting, Quickshell.env("HOME"))
    if (pathResult.error !== "") {
      fail(pathResult.error)
      return
    }
    const digestResult = Model.allowedCliDigests(cliSha256Setting)
    if (digestResult.error !== "") {
      fail(digestResult.error)
      return
    }
    proc.started_ = false
    proc.timedOut = false
    proc.overflowed = false
    proc.stdoutReceived = false
    proc.stderrReceived = false
    proc.command = [
      "/usr/bin/python3", "-I", "-B", helperPath,
      pathResult.path, digestResult.digests.join(",")
    ]
    proc.running = true
    watchdog.restart()
  }

  function fail(kind) {
    // Keep showing the last good data; never store or display raw CLI stderr.
    error = kind
  }

  function isAuthFailure(text) {
    return /\b401\b|unauthori[sz]ed|invalid_grant|invalid_token/i.test(String(text || ""))
  }

  function accept(raw) {
    const parsed = Model.parseDevices(raw, Date.now())
    if (parsed.error !== "") {
      fail(parsed.error)
      return
    }
    nowMs = Date.now()
    const sorted = Model.sortDevices(parsed.devices, nowMs)
    sortedDevices = sorted
    activeDevices = Model.activeDevices(sorted)
    idleDevices = sorted.filter(function(d) { return !d.active })
    error = ""
    loaded = true
    lastUpdatedMs = nowMs
  }

  // Single-process atomic verify-and-fexecve: opens the CLI once, validates
  // path ownership/permissions and SHA-256 on that fd, clears GUI/browser env
  // vars, and replaces itself via `os.execve(fd, ...)`.
  property Process cliProcess: Process {
    id: proc
    stdinEnabled: false
    property bool started_: false
    property bool timedOut: false
    property bool overflowed: false
    property bool stdoutReceived: false
    property bool stderrReceived: false

    stdout: StdioCollector {
      id: out
      waitForEnd: false
      onDataChanged: {
        proc.stdoutReceived = true
        if (!proc.overflowed && root.byteLength(out.data) > root.maxStdoutBytes) {
          proc.overflowed = true
          root.fail("overflow")
          root.terminateProcess(proc)
        }
      }
    }
    stderr: StdioCollector {
      id: err
      waitForEnd: false
      onDataChanged: {
        proc.stderrReceived = true
        if (!proc.overflowed && root.byteLength(err.data) > root.maxStderrBytes) {
          proc.overflowed = true
          root.fail("overflow")
          root.terminateProcess(proc)
        }
      }
    }
    onStarted: proc.started_ = true
    // A binary that can't be launched never emits `exited`; it only drops
    // back to not-running without having started.
    onRunningChanged: {
      if (proc.running) return
      root.watchdog.stop()
      if (!root.destroying && !proc.started_) root.fail("unverified")
    }
    onExited: function(exitCode) {
      root.watchdog.stop()
      root.nowMs = Date.now()
      if (root.destroying || proc.timedOut || proc.overflowed) return
      if (exitCode !== 0) {
        const stderrText = proc.stderrReceived && root.byteLength(err.data) <= root.maxStderrBytes
          ? String(err.text || "") : ""
        if (exitCode === 125) {
          const verifyErr = Model.parseVerifyError(stderrText)
          root.fail(verifyErr !== "" ? verifyErr : "unverified")
          return
        }
        root.fail(root.isAuthFailure(stderrText) ? "auth" : "failed")
        return
      }
      if (!proc.stdoutReceived) {
        root.fail("parse")
        return
      }
      if (root.byteLength(out.data) > root.maxStdoutBytes) {
        root.fail("overflow")
        return
      }
      root.accept(String(out.text || ""))
    }
  }

  // An expired login can leave the CLI waiting; force-stop it rather than let
  // one stuck run block every later poll.
  property Timer watchdog: Timer {
    interval: root.timeoutMs
    repeat: false
    onTriggered: {
      if (!proc.running) return
      proc.timedOut = true
      root.fail("timeout")
      root.terminateProcess(proc)
    }
  }

  // Background poll keeps the bar icon honest; while the panel is open and a
  // cycle is running, poll faster so the numbers stay fresh.
  property Timer pollTimer: Timer {
    interval: (root.panelOpen && root.anyActive ? Math.min(30, root.refreshIntervalSec) : root.refreshIntervalSec) * 1000
    running: root.pollInBackground || root.panelOpen
    repeat: true
    triggeredOnStart: true
    onTriggered: root.refresh()
  }

  // Ticks the countdowns between polls.
  property Timer clock: Timer {
    interval: root.panelOpen ? 1000 : 30000
    running: root.anyActive
    repeat: true
    onTriggered: root.nowMs = Date.now()
  }

  Component.onDestruction: {
    destroying = true
    pollTimer.stop()
    clock.stop()
    watchdog.stop()
    terminateProcess(proc)
  }
}
