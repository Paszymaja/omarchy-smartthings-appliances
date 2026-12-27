import QtQuick
import Quickshell
import Quickshell.Io
import "Model.js" as Model

// Polls Samsung appliances via one of three configured backends:
//   - `localthings`: direct LAN CoAP-DTLS polling (`localthings_poll.py` + verified venv)
//   - `homeassistant`: Home Assistant + LocalThings REST API (`ha_poll.py`, stdlib only)
//   - `smartthings`: SmartThings CLI via `verify_exec.py` (single-open SHA-256 + fexecve)
//
// Every backend is invoked directly via `/usr/bin/python3 -I -B` with no shell
// and `stdinEnabled: false`. Both stdout and stderr are byte-capped while
// reading and fail closed with SIGKILL.
QtObject {
  id: root

  property var settings: ({})
  property bool panelOpen: false

  readonly property string sourceSetting: String(setting("source", Model.DEFAULT_SOURCE)).trim()
  readonly property string activeSource: {
    const res = Model.resolveSource(sourceSetting)
    return res.error === "" ? res.source : Model.DEFAULT_SOURCE
  }

  readonly property string cliPathSetting: String(setting("cliPath", Model.CLI_DEFAULT_PATH)).trim()
  readonly property string cliSha256Setting: String(setting("cliSha256", "")).trim()

  readonly property string localHostsSetting: String(setting("localHosts", "")).trim()
  readonly property string localDevicesFileSetting: String(setting("localDevicesFile", Model.LOCAL_DEFAULT_DEVICES_FILE)).trim()
  readonly property string localCertPathSetting: String(setting("localCertPath", Model.LOCAL_DEFAULT_CERT)).trim()
  readonly property string localKeyPathSetting: String(setting("localKeyPath", Model.LOCAL_DEFAULT_KEY)).trim()
  readonly property string localVenvPathSetting: String(setting("localVenvPath", Model.LOCAL_DEFAULT_VENV)).trim()

  readonly property string haUrlSetting: String(setting("haUrl", Model.HA_DEFAULT_URL)).trim()
  readonly property string haTokenFileSetting: String(setting("haTokenFile", Model.HA_DEFAULT_TOKEN_FILE)).trim()
  readonly property string haIntegrationSetting: String(setting("haIntegration", Model.HA_DEFAULT_INTEGRATION)).trim()

  readonly property int refreshIntervalSec: Math.max(15, Math.min(3600, Number(setting("refreshIntervalSec", 60)) || 60))
  readonly property bool pollInBackground: setting("pollInBackground", true) === true
  readonly property int timeoutMs: 45000
  readonly property int maxStdoutBytes: Model.MAX_STDOUT_BYTES
  readonly property int maxStderrBytes: 16 * 1024

  readonly property string verifyHelperPath: resolvedScriptPath("verify_exec.py")
  readonly property string localHelperPath: resolvedScriptPath("localthings_poll.py")
  readonly property string haHelperPath: resolvedScriptPath("ha_poll.py")

  // Changing backend configuration triggers a clean reload and invalidates any
  // in-flight poll from the previous configuration.
  readonly property string configSignature: [
    sourceSetting, cliPathSetting, cliSha256Setting,
    localHostsSetting, localDevicesFileSetting, localCertPathSetting, localKeyPathSetting, localVenvPathSetting,
    haUrlSetting, haTokenFileSetting, haIntegrationSetting
  ].join("\u0000")
  property string lastAppliedSignature: ""
  property string lastAppliedSource: ""
  property int pollGeneration: 0
  property bool ready_: false

  // Sorted once per successful poll (not per clock tick) so the panel's
  // Repeaters keep their delegates between ticks.
  property var sortedDevices: []
  property var activeDevices: []
  property var idleDevices: []
  property bool loaded: false
  readonly property bool busy: cliProcess.running
  property string error: ""
  property real lastUpdatedMs: 0
  property real nowMs: Date.now()
  property bool destroying: false

  readonly property bool anyActive: activeDevices.length > 0
  readonly property bool anyDoorOpen: sortedDevices.some(function(d) { return d.doorOpen })

  onConfigSignatureChanged: {
    if (!ready_ || destroying || configSignature === lastAppliedSignature) return
    const sourceChanged = activeSource !== lastAppliedSource
    lastAppliedSignature = configSignature
    lastAppliedSource = activeSource
    pollGeneration += 1
    if (proc.running) terminateProcess(proc)
    error = ""
    if (sourceChanged) {
      sortedDevices = []
      activeDevices = []
      idleDevices = []
      loaded = false
      lastUpdatedMs = 0
    }
    if (pollInBackground || panelOpen) refresh()
  }

  Component.onCompleted: {
    lastAppliedSignature = configSignature
    lastAppliedSource = activeSource
    ready_ = true
  }

  function resolvedScriptPath(name) {
    const url = String(Qt.resolvedUrl(name))
    if (url.indexOf("file://") !== 0) return ""
    return decodeURIComponent(url.slice(7))
  }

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

  function buildCommand() {
    const home = Quickshell.env("HOME")
    const src = Model.resolveSource(sourceSetting)
    if (src.error !== "") return { command: [], error: src.error, source: Model.DEFAULT_SOURCE }

    if (src.source === "localthings") {
      if (localHelperPath === "") return { command: [], error: "failed", source: src.source }
      const venvRes = Model.resolveOptionalDirPath(localVenvPathSetting, home)
      if (venvRes.error !== "") return { command: [], error: venvRes.error, source: src.source }
      const devRes = Model.resolveOptionalPath(localDevicesFileSetting, home)
      if (devRes.error !== "") return { command: [], error: devRes.error, source: src.source }
      const certRes = Model.resolveOptionalPath(localCertPathSetting, home)
      if (certRes.error !== "") return { command: [], error: certRes.error, source: src.source }
      const keyRes = Model.resolveOptionalPath(localKeyPathSetting, home)
      if (keyRes.error !== "") return { command: [], error: keyRes.error, source: src.source }

      const cmd = ["/usr/bin/python3", "-I", "-B", localHelperPath]
      if (venvRes.path !== "") cmd.push("--venv=" + venvRes.path)
      if (localHostsSetting !== "") cmd.push("--hosts=" + localHostsSetting)
      if (devRes.path !== "") cmd.push("--devices-file=" + devRes.path)
      if (certRes.path !== "") cmd.push("--cert=" + certRes.path)
      if (keyRes.path !== "") cmd.push("--key=" + keyRes.path)
      return { command: cmd, error: "", source: src.source }
    }

    if (src.source === "homeassistant") {
      if (haHelperPath === "") return { command: [], error: "failed", source: src.source }
      const urlRes = Model.validateHaUrl(haUrlSetting)
      if (urlRes.error !== "") return { command: [], error: urlRes.error, source: src.source }
      const tokRes = Model.resolveCliPath(haTokenFileSetting, home)
      if (tokRes.error !== "") return { command: [], error: tokRes.error, source: src.source }
      const intRes = Model.validateHaIntegration(haIntegrationSetting)
      if (intRes.error !== "") return { command: [], error: intRes.error, source: src.source }
      return {
        command: [
          "/usr/bin/python3", "-I", "-B", haHelperPath,
          "--url=" + urlRes.url,
          "--token-file=" + tokRes.path,
          "--integration=" + intRes.integration
        ],
        error: "",
        source: src.source
      }
    }

    // SmartThings CLI backend (legacy cloud API)
    if (verifyHelperPath === "") return { command: [], error: "unverified", source: src.source }
    const pathResult = Model.resolveCliPath(cliPathSetting, home)
    if (pathResult.error !== "") return { command: [], error: pathResult.error, source: src.source }
    const digestResult = Model.allowedCliDigests(cliSha256Setting)
    if (digestResult.error !== "") return { command: [], error: digestResult.error, source: src.source }
    return {
      command: [
        "/usr/bin/python3", "-I", "-B", verifyHelperPath,
        pathResult.path, digestResult.digests.join(",")
      ],
      error: "",
      source: src.source
    }
  }

  function refresh() {
    if (busy || destroying) return
    const built = buildCommand()
    if (built.error !== "") {
      fail(built.error)
      return
    }
    pollGeneration += 1
    proc.generation_ = pollGeneration
    proc.started_ = false
    proc.timedOut = false
    proc.overflowed = false
    proc.stdoutReceived = false
    proc.stderrReceived = false
    proc.source_ = built.source
    proc.command = built.command
    proc.running = true
    watchdog.restart()
  }

  function fail(kind) {
    // Keep showing the last good data; never store or display raw process stderr.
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

  property Process cliProcess: Process {
    id: proc
    stdinEnabled: false
    property int generation_: 0
    property bool started_: false
    property bool timedOut: false
    property bool overflowed: false
    property bool stdoutReceived: false
    property bool stderrReceived: false
    property string source_: Model.DEFAULT_SOURCE

    stdout: StdioCollector {
      id: out
      waitForEnd: false
      onDataChanged: {
        if (proc.generation_ !== root.pollGeneration) return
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
        if (proc.generation_ !== root.pollGeneration) return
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
      if (proc.generation_ !== root.pollGeneration) return
      if (!root.destroying && !proc.started_ && !proc.timedOut && !proc.overflowed) {
        root.fail(proc.source_ === "smartthings" ? "unverified" : "failed")
      }
    }
    onExited: function(exitCode) {
      root.watchdog.stop()
      root.nowMs = Date.now()
      if (root.destroying || proc.timedOut || proc.overflowed || proc.generation_ !== root.pollGeneration) return
      if (exitCode !== 0) {
        const stderrText = proc.stderrReceived && root.byteLength(err.data) <= root.maxStderrBytes
          ? String(err.text || "") : ""
        if (exitCode === 125) {
          const backendErr = Model.parseBackendError(stderrText)
          const fallbackErr = proc.source_ === "smartthings" ? "unverified" : "failed"
          root.fail(backendErr !== "" ? backendErr : fallbackErr)
          return
        }
        if (proc.source_ === "smartthings" && root.isAuthFailure(stderrText)) {
          root.fail("auth")
          return
        }
        root.fail("failed")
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

  // Force-stop a stuck poll rather than let it block every later refresh.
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
