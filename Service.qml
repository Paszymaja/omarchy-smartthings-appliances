import QtQuick
import Quickshell
import Quickshell.Io
import "Model.js" as Model

// Polls the SmartThings CLI. One `devices --status --health --json` call
// returns every device with its attribute values. Before each launch, the
// configured absolute CLI path is verified with `/usr/bin/sha256sum` against
// the pinned SmartThings CLI 3.0.1 release digests (or an explicit custom
// `cliSha256`). Both stdout and stderr are byte-capped while reading and
// fail closed with SIGKILL if exceeded.
QtObject {
  id: root

  property var settings: ({})
  property bool panelOpen: false

  readonly property string cliPathSetting: String(setting("cliPath", Model.CLI_DEFAULT_PATH)).trim()
  readonly property string cliSha256Setting: String(setting("cliSha256", "")).trim()
  readonly property int refreshIntervalSec: Math.max(15, Math.min(3600, Number(setting("refreshIntervalSec", 60)) || 60))
  readonly property bool pollInBackground: setting("pollInBackground", true) === true
  readonly property int timeoutMs: 45000
  readonly property int hashTimeoutMs: 10000
  readonly property int maxStdoutBytes: Model.MAX_STDOUT_BYTES
  readonly property int maxStderrBytes: 16 * 1024
  readonly property int maxHashStdoutBytes: 1024
  readonly property int maxHashStderrBytes: 4096

  // Sorted once per successful poll (not per clock tick) so the panel's
  // Repeaters keep their delegates between ticks.
  property var sortedDevices: []
  property var activeDevices: []
  property var idleDevices: []
  property bool loaded: false
  readonly property bool busy: hashProcess.running || cliProcess.running
  // "" | "missing" | "badPath" | "badSha256" | "unverified" | "timeout" | "overflow" | "auth" | "parse" | "failed"
  property string error: ""
  property real lastUpdatedMs: 0
  property real nowMs: Date.now()

  property string pendingPath: ""
  property var pendingDigests: []
  property bool destroying: false

  readonly property bool anyActive: activeDevices.length > 0
  readonly property bool anyDoorOpen: sortedDevices.some(function(d) { return d.doorOpen })

  function setting(name, fallback) {
    var value = settings ? settings[name] : undefined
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
    var pathResult = Model.resolveCliPath(cliPathSetting, Quickshell.env("HOME"))
    if (pathResult.error !== "") {
      fail(pathResult.error)
      return
    }
    var digestResult = Model.allowedCliDigests(cliSha256Setting)
    if (digestResult.error !== "") {
      fail(digestResult.error)
      return
    }
    pendingPath = pathResult.path
    pendingDigests = digestResult.digests
    hashProc.started_ = false
    hashProc.timedOut = false
    hashProc.overflowed = false
    hashProc.stdoutReceived = false
    hashProc.stderrReceived = false
    hashProc.command = ["/usr/bin/sha256sum", "--", pendingPath]
    hashProc.running = true
    hashWatchdog.restart()
  }

  function launchCli(resolvedPath) {
    if (destroying || cliProcess.running) return
    proc.started_ = false
    proc.timedOut = false
    proc.overflowed = false
    proc.stdoutReceived = false
    proc.stderrReceived = false
    proc.command = [resolvedPath, "devices", "--status", "--health", "--json"]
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

  function isMissingFileError(text) {
    return /no such file or directory|\benoent\b/i.test(String(text || ""))
  }

  function accept(raw) {
    var parsed = Model.parseDevices(raw, Date.now())
    if (parsed.error !== "") {
      fail(parsed.error)
      return
    }
    nowMs = Date.now()
    var sorted = Model.sortDevices(parsed.devices, nowMs)
    sortedDevices = sorted
    activeDevices = Model.activeDevices(sorted)
    idleDevices = sorted.filter(function(d) { return !d.active })
    error = ""
    loaded = true
    lastUpdatedMs = nowMs
  }

  // Stage 1: verify the SHA-256 digest of the configured CLI binary before
  // launching it. Fails closed on missing binary, digest mismatch, timeout or
  // unexpected output volume.
  property Process hashProcess: Process {
    id: hashProc
    stdinEnabled: false
    property bool started_: false
    property bool timedOut: false
    property bool overflowed: false
    property bool stdoutReceived: false
    property bool stderrReceived: false

    stdout: StdioCollector {
      id: hashOut
      waitForEnd: false
      onDataChanged: {
        hashProc.stdoutReceived = true
        if (!hashProc.overflowed && root.byteLength(hashOut.data) > root.maxHashStdoutBytes) {
          hashProc.overflowed = true
          root.fail("unverified")
          root.terminateProcess(hashProc)
        }
      }
    }
    stderr: StdioCollector {
      id: hashErr
      waitForEnd: false
      onDataChanged: {
        hashProc.stderrReceived = true
        if (!hashProc.overflowed && root.byteLength(hashErr.data) > root.maxHashStderrBytes) {
          hashProc.overflowed = true
          root.fail("unverified")
          root.terminateProcess(hashProc)
        }
      }
    }
    onStarted: hashProc.started_ = true
    onRunningChanged: {
      if (hashProc.running) return
      root.hashWatchdog.stop()
      if (!root.destroying && !hashProc.started_) root.fail("unverified")
    }
    onExited: function(exitCode) {
      root.hashWatchdog.stop()
      if (root.destroying || hashProc.timedOut || hashProc.overflowed) return
      if (exitCode !== 0) {
        const errText = hashProc.stderrReceived && root.byteLength(hashErr.data) <= root.maxHashStderrBytes
          ? String(hashErr.text || "") : ""
        root.fail(root.isMissingFileError(errText) ? "missing" : "unverified")
        return
      }
      if (!hashProc.stdoutReceived || root.byteLength(hashOut.data) > root.maxHashStdoutBytes) {
        root.fail("unverified")
        return
      }
      if (!Model.verifySha256(String(hashOut.text || ""), root.pendingDigests)) {
        root.fail("unverified")
        return
      }
      root.launchCli(root.pendingPath)
    }
  }

  property Timer hashWatchdog: Timer {
    interval: root.hashTimeoutMs
    repeat: false
    onTriggered: {
      if (!hashProc.running) return
      hashProc.timedOut = true
      root.fail("timeout")
      root.terminateProcess(hashProc)
    }
  }

  // Stage 2: run the verified SmartThings CLI with GUI/browser env stripped so
  // an expired login never pops a browser window from a background poll.
  property Process cliProcess: Process {
    id: proc
    stdinEnabled: false
    environment: ({ DISPLAY: "", WAYLAND_DISPLAY: "", BROWSER: "", NO_COLOR: "1" })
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
      if (!root.destroying && !proc.started_) root.fail("missing")
    }
    onExited: function(exitCode) {
      root.watchdog.stop()
      root.nowMs = Date.now()
      if (root.destroying || proc.timedOut || proc.overflowed) return
      if (exitCode !== 0) {
        const stderrText = proc.stderrReceived && root.byteLength(err.data) <= root.maxStderrBytes
          ? String(err.text || "") : ""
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
    hashWatchdog.stop()
    watchdog.stop()
    terminateProcess(hashProc)
    terminateProcess(proc)
  }
}
