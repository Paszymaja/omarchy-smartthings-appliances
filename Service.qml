import QtQuick
import Quickshell.Io
import "Model.js" as Model

// Polls the SmartThings CLI. One `devices --status --health` call returns
// every device with its attribute values, so a refresh is a single process.
// Authentication is whatever the CLI already holds (run `smartthings devices`
// once in a terminal to log in); this never starts a login itself, and a run
// that doesn't finish in time is stopped.
QtObject {
  id: root

  property var settings: ({})
  property bool panelOpen: false

  readonly property string cliPath: String(setting("cliPath", "smartthings")).trim()
  readonly property int refreshIntervalSec: Math.max(15, Math.min(3600, Number(setting("refreshIntervalSec", 60)) || 60))
  readonly property bool pollInBackground: setting("pollInBackground", true) === true
  readonly property int timeoutMs: 45000

  // Sorted once per successful poll (not per clock tick) so the panel's
  // Repeaters keep their delegates between ticks.
  property var sortedDevices: []
  property var activeDevices: []
  property var idleDevices: []
  property bool loaded: false
  readonly property bool busy: cliProcess.running
  // "" | "missing" (CLI could not start) | "timeout" | "auth" | "parse" | "failed"
  property string error: ""
  property string errorDetail: ""
  property real lastUpdatedMs: 0
  property real nowMs: Date.now()

  readonly property bool anyActive: activeDevices.length > 0
  readonly property bool anyDoorOpen: sortedDevices.some(function(d) { return d.doorOpen })

  function setting(name, fallback) {
    var value = settings ? settings[name] : undefined
    return value === undefined || value === null ? fallback : value
  }

  function refresh() {
    if (cliProcess.running) return
    if (cliPath === "") {
      fail("missing", "")
      return
    }
    proc.started_ = false
    proc.timedOut = false
    proc.stderrText = ""
    cliProcess.command = [root.cliPath, "devices", "--status", "--health", "--json"]
    cliProcess.running = true
    watchdog.restart()
  }

  function fail(kind, detail) {
    // Keep showing the last good data; just flag the failure.
    error = kind
    errorDetail = String(detail || "").split("\n")[0].slice(0, 200)
  }

  function isAuthFailure(text) {
    return /\b401\b|unauthori[sz]ed|invalid_grant|invalid_token/i.test(String(text || ""))
  }

  function accept(raw) {
    if (raw.length > 16 * 1024 * 1024) {
      fail("parse", "")
      return
    }
    var parsed = Model.parseDevices(raw, Date.now())
    if (parsed.error !== "") {
      fail(parsed.error, "")
      return
    }
    nowMs = Date.now()
    var sorted = Model.sortDevices(parsed.devices, nowMs)
    sortedDevices = sorted
    activeDevices = Model.activeDevices(sorted)
    idleDevices = sorted.filter(function(d) { return !d.active })
    error = ""
    errorDetail = ""
    loaded = true
    lastUpdatedMs = nowMs
  }

  property Process cliProcess: Process {
    id: proc
    property bool started_: false
    property bool timedOut: false
    property string stderrText: ""

    stdout: StdioCollector {
      id: out
      waitForEnd: true
    }
    stderr: StdioCollector {
      waitForEnd: true
      onStreamFinished: proc.stderrText = String(text || "").slice(0, 2000)
    }
    onStarted: proc.started_ = true
    // A binary that can't be launched never emits `exited`; it only drops
    // back to not-running without having started.
    onRunningChanged: {
      if (proc.running) return
      watchdog.stop()
      if (!proc.started_) root.fail("missing", "")
    }
    onExited: function(exitCode) {
      watchdog.stop()
      root.nowMs = Date.now()
      if (proc.timedOut) {
        root.fail("timeout", "")
        return
      }
      if (exitCode !== 0) {
        root.fail(root.isAuthFailure(proc.stderrText) ? "auth" : "failed", proc.stderrText)
        return
      }
      root.accept(String(out.text || ""))
    }
  }

  // An expired login can leave the CLI waiting for a browser sign-in; stop
  // it rather than let one stuck run block every later poll.
  property Timer watchdog: Timer {
    interval: root.timeoutMs
    repeat: false
    onTriggered: {
      if (!proc.running) return
      proc.timedOut = true
      // Report it now rather than relying on `exited` after a forced stop.
      root.fail("timeout", "")
      proc.running = false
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
}
