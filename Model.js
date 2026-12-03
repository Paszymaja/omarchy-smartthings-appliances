.pragma library

// Pure helpers that turn `smartthings devices --status --health --json` into
// the small, bounded records the panel draws. No QML types in here, so the
// same file runs under `node --test` (see tests/model.test.mjs).

var MAX_DEVICES = 50
var MAX_COMPONENTS = 32
var MAX_CAPABILITIES = 128
var MAX_STDOUT_BYTES = 4 * 1024 * 1024
var MAX_LABEL = 64
var MAX_JOB = 32
var MAX_CYCLE_MIN = 24 * 60
var MIN_TEMP = -100
var MAX_TEMP = 600

// Pinned SmartThings CLI release (@smartthings/cli@3.0.1, built from commit
// 27581cf266026bfa3dc6fd2ef0fe40db13a875e8 by .github/workflows/cd.yaml).
var CLI_VERSION = "3.0.1"
var CLI_COMMIT = "27581cf266026bfa3dc6fd2ef0fe40db13a875e8"
var CLI_DEFAULT_PATH = "~/.local/bin/smartthings"
var CLI_BINARY_SHA256 = {
  "linux-x64": "be0dd9fb09a56e205d605654ea1441d67d88d975fd15643252cda5f715451de7",
  "linux-arm64": "a8c3d33e5f6e8ee1ac053bc917c02d2ff0fb292f6a8a7b78797faf623adc4f15"
}

var GLYPHS = {
  washer: "\u{f072a}",      // md-washing_machine
  dryer: "\u{f0917}",       // md-tumble_dryer
  dishwasher: "\u{f0aac}",  // md-dishwasher
  fridge: "\u{f0290}",      // md-fridge
  light: "\u{f0335}",       // md-lightbulb
  tv: "\u{f0502}",          // md-television
  aircon: "\u{f001b}",      // md-air_conditioner
  vacuum: "\u{f070d}",      // md-robot_vacuum
  plug: "\u{f06a5}",        // md-power_plug
  other: "\u{f07d1}"        // md-home_automation
}

// Each laundry-style appliance reports the same story through two
// capabilities: Samsung's rich `samsungce.*` one (progress, remaining minutes,
// phase) and the standard one (machine state, completion time).
var APPLIANCES = {
  washer: {
    rich: "samsungce.washerOperatingState", std: "washerOperatingState",
    progress: "progress", job: ["washerJobPhase", "washerJobState"], stdJob: "washerJobState"
  },
  dryer: {
    rich: "samsungce.dryerOperatingState", std: "dryerOperatingState",
    progress: "progress", job: ["dryerJobState"], stdJob: "dryerJobState"
  },
  dishwasher: {
    rich: "samsungce.dishwasherOperation", std: "dishwasherOperatingState",
    progress: "progressPercentage", job: [], stdJob: "dishwasherJobState",
    jobCap: "samsungce.dishwasherJobState"
  }
}

function hasOwn(obj, key) {
  return !!obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key)
}

function cleanText(value, max) {
  var limit = typeof max === "number" && max > 0 ? max : MAX_LABEL
  var s = String(value === undefined || value === null ? "" : value)
  // Strip control, soft-hyphen, zero-width, bidi-override, interlinear format
  // characters and angle brackets so remote strings stay inert even if ever
  // routed through a shared UI component without Text.PlainText.
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb<>]/g, "").trim()
  if (s.length <= limit) return s
  return limit === 1 ? "…" : s.slice(0, limit - 1) + "…"
}

function isSafeKey(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(value)
}

function hasPathControlChars(s) {
  return /[\u0000-\u001f\u007f]/.test(s)
}

function normalizeAbsoluteFilePath(path) {
  if (typeof path !== "string" || path.length === 0 || path.length > 4096) return ""
  if (hasPathControlChars(path)) return ""
  if (path.charAt(0) !== "/" || path.charAt(path.length - 1) === "/") return ""
  var rawParts = path.split("/")
  var parts = []
  for (var i = 0; i < rawParts.length; i++) {
    var seg = rawParts[i]
    if (seg === "" || seg === ".") continue
    if (seg === "..") return ""
    parts.push(seg)
  }
  return parts.length > 0 ? "/" + parts.join("/") : ""
}

// Resolves cliPath to a normalized absolute file path. Rejects bare command
// names (no $PATH lookup), relative paths, ".." traversal and control chars.
function resolveCliPath(rawPath, homeDir) {
  var s = String(rawPath === undefined || rawPath === null ? "" : rawPath).trim()
  if (s === "" || hasPathControlChars(s) || s.charAt(0) === "-") {
    return { path: "", error: "badPath" }
  }
  if (s.indexOf("~/") === 0) {
    var home = String(homeDir === undefined || homeDir === null ? "" : homeDir).trim()
    if (home === "" || home.charAt(0) !== "/" || hasPathControlChars(home)) {
      return { path: "", error: "badPath" }
    }
    var homeParts = home.split("/")
    for (var i = 0; i < homeParts.length; i++) {
      if (homeParts[i] === "..") return { path: "", error: "badPath" }
    }
    s = home.replace(/\/+$/, "") + s.slice(1)
  }
  var normalized = normalizeAbsoluteFilePath(s)
  if (normalized === "") return { path: "", error: "badPath" }
  return { path: normalized, error: "" }
}

function allowedCliDigests(customSha256) {
  var s = String(customSha256 === undefined || customSha256 === null ? "" : customSha256).trim()
  if (s === "") {
    return {
      digests: [CLI_BINARY_SHA256["linux-x64"], CLI_BINARY_SHA256["linux-arm64"]],
      error: ""
    }
  }
  if (!/^[0-9a-f]{64}$/i.test(s)) {
    return { digests: [], error: "badSha256" }
  }
  return { digests: [s.toLowerCase()], error: "" }
}

function parseSha256Output(raw) {
  if (typeof raw !== "string") return ""
  var line = raw.split(/\r?\n/)[0] || ""
  var m = /^\\?([0-9a-f]{64}) [ *]/i.exec(line)
  return m ? m[1].toLowerCase() : ""
}

function verifySha256(raw, allowedDigests) {
  if (!Array.isArray(allowedDigests) || allowedDigests.length === 0) return false
  var digest = parseSha256Output(raw)
  if (digest === "") return false
  for (var i = 0; i < allowedDigests.length; i++) {
    if (allowedDigests[i] === digest) return true
  }
  return false
}

var VERIFY_ERRORS = {
  missing: true,
  badPath: true,
  badSha256: true,
  unsafePath: true,
  unverified: true
}

function parseVerifyError(stderrText) {
  if (typeof stderrText !== "string") return ""
  var line = stderrText.split(/\r?\n/)[0] || ""
  var m = /^ST_VERIFY_ERR:([A-Za-z0-9]+)$/.exec(line.trim())
  return m && hasOwn(VERIFY_ERRORS, m[1]) ? m[1] : ""
}

function findComponent(device, id) {
  var comps = device && Array.isArray(device.components) ? device.components : []
  var limit = Math.min(comps.length, MAX_COMPONENTS)
  for (var i = 0; i < limit; i++) if (comps[i] && comps[i].id === id) return comps[i]
  return null
}

function attr(device, componentId, capId, name) {
  var comp = findComponent(device, componentId)
  if (!comp || !Array.isArray(comp.capabilities)) return undefined
  var limit = Math.min(comp.capabilities.length, MAX_CAPABILITIES)
  for (var i = 0; i < limit; i++) {
    var cap = comp.capabilities[i]
    if (!cap || cap.id !== capId || !cap.status || typeof cap.status !== "object") continue
    if (!hasOwn(cap.status, name)) return undefined
    var a = cap.status[name]
    return a && typeof a === "object" && a.value !== null ? a.value : undefined
  }
  return undefined
}

function hasCap(device, capId) {
  var comps = device && Array.isArray(device.components) ? device.components : []
  var compLimit = Math.min(comps.length, MAX_COMPONENTS)
  for (var i = 0; i < compLimit; i++) {
    var caps = comps[i] && Array.isArray(comps[i].capabilities) ? comps[i].capabilities : []
    var capLimit = Math.min(caps.length, MAX_CAPABILITIES)
    for (var j = 0; j < capLimit; j++) if (caps[j] && caps[j].id === capId) return true
  }
  return false
}

function deviceKind(device) {
  var t = String(device && device.ocfDeviceType || "")
  if (t === "oic.d.washer") return "washer"
  if (t === "oic.d.dryer") return "dryer"
  if (t === "oic.d.dishwasher") return "dishwasher"
  if (t === "oic.d.refrigerator") return "fridge"
  if (t === "oic.d.light") return "light"
  if (t === "oic.d.tv") return "tv"
  if (t === "oic.d.airconditioner") return "aircon"
  if (t === "oic.d.robotcleaner") return "vacuum"
  if (t === "oic.d.smartplug") return "plug"
  if (hasCap(device, "washerOperatingState")) return "washer"
  if (hasCap(device, "dryerOperatingState")) return "dryer"
  if (hasCap(device, "dishwasherOperatingState")) return "dishwasher"
  if (hasCap(device, "refrigeration")) return "fridge"
  return "other"
}

function finiteNumber(value) {
  if (typeof value === "number") return isFinite(value) ? value : null
  if (typeof value !== "string" || value.length > 32) return null
  var n = parseFloat(value)
  return isFinite(n) ? n : null
}

function parseTime(value) {
  if (typeof value !== "string" || value.length > 40) return null
  var ms = Date.parse(value)
  return isFinite(ms) ? ms : null
}

function meaningfulJob(value) {
  var s = cleanText(value, MAX_JOB)
  return s === "" || s === "none" || s === "unknown" ? "" : s
}

function applianceState(device, kind) {
  var spec = APPLIANCES[kind]
  var state = attr(device, "main", spec.rich, "operatingState")
  if (state !== "ready" && state !== "running" && state !== "paused") {
    var machine = attr(device, "main", spec.std, "machineState")
    state = machine === "run" ? "running" : machine === "pause" ? "paused" : "ready"
  }

  var job = ""
  for (var i = 0; i < spec.job.length && job === ""; i++) job = meaningfulJob(attr(device, "main", spec.rich, spec.job[i]))
  if (job === "" && spec.jobCap) job = meaningfulJob(attr(device, "main", spec.jobCap, spec.stdJob))
  if (job === "") job = meaningfulJob(attr(device, "main", spec.std, spec.stdJob))

  var progress = finiteNumber(attr(device, "main", spec.rich, spec.progress))
  var remaining = finiteNumber(attr(device, "main", spec.rich, "remainingTime"))
  var active = state === "running" || state === "paused"
  return {
    state: state,
    active: active,
    // Idle machines keep the last programme's numbers around; drop them so a
    // ready dishwasher doesn't claim five hours remaining.
    job: active ? job : "",
    progress: active && progress !== null ? Math.max(0, Math.min(100, progress)) : null,
    // Bogus values (negative, or more than a day) are treated as unknown.
    remainingMin: active && remaining !== null && remaining >= 0 && remaining <= MAX_CYCLE_MIN ? Math.round(remaining) : null,
    completionMs: active ? parseTime(attr(device, "main", spec.std, "completionTime")) : null
  }
}

function temperature(device, componentId) {
  var value = finiteNumber(attr(device, componentId, "temperatureMeasurement", "temperature"))
  if (value === null || value < MIN_TEMP || value > MAX_TEMP) return null
  var comp = findComponent(device, componentId)
  var unit = "C"
  if (comp && Array.isArray(comp.capabilities)) {
    var limit = Math.min(comp.capabilities.length, MAX_CAPABILITIES)
    for (var i = 0; i < limit; i++) {
      var cap = comp.capabilities[i]
      if (cap && cap.id === "temperatureMeasurement" && cap.status && hasOwn(cap.status, "temperature") && cap.status.temperature) {
        unit = cap.status.temperature.unit === "F" ? "F" : "C"
      }
    }
  }
  return { zone: componentId, value: Math.round(value * 10) / 10, unit: unit }
}

function normalizeDevice(device, polledAtMs) {
  var kind = deviceKind(device)
  var health = device && device.healthState ? device.healthState.state : "ONLINE"
  var record = {
    id: cleanText(device && device.deviceId, 64),
    label: cleanText(device && (device.label || device.name), MAX_LABEL) || "Device",
    kind: kind,
    glyph: hasOwn(GLYPHS, kind) ? GLYPHS[kind] : GLYPHS.other,
    online: health !== "OFFLINE",
    state: "idle",
    active: false,
    job: "",
    progress: null,
    remainingMin: null,
    completionMs: null,
    temps: [],
    doorOpen: false,
    polledAtMs: isFinite(polledAtMs) ? polledAtMs : Date.now()
  }

  if (hasOwn(APPLIANCES, kind)) {
    var s = applianceState(device, kind)
    record.state = s.state
    record.active = s.active
    record.job = s.job
    record.progress = s.progress
    record.remainingMin = s.remainingMin
    record.completionMs = s.completionMs
  } else if (kind === "fridge") {
    var zones = ["cooler", "freezer"]
    for (var i = 0; i < zones.length; i++) {
      var t = temperature(device, zones[i])
      if (t) record.temps.push(t)
    }
    record.state = "on"
  } else {
    var sw = attr(device, "main", "switch", "switch")
    if (sw === "on" || sw === "off") record.state = sw
    var mt = temperature(device, "main")
    if (mt) record.temps.push(mt)
  }

  var doorZones = ["main", "cooler", "freezer"]
  for (var d = 0; d < doorZones.length; d++) {
    if (attr(device, doorZones[d], "contactSensor", "contact") === "open") record.doorOpen = true
  }

  if (!record.online) {
    record.state = "offline"
    record.active = false
    record.job = ""
    record.progress = null
    record.remainingMin = null
    record.completionMs = null
  }
  return record
}

// Raw CLI stdout -> { devices: [...], error: "" }.
function parseDevices(raw, polledAtMs) {
  if (typeof raw !== "string" || raw.length > MAX_STDOUT_BYTES) {
    return { devices: [], error: "parse" }
  }
  var data
  try {
    data = JSON.parse(raw)
  } catch (e) {
    return { devices: [], error: "parse" }
  }
  if (!Array.isArray(data)) return { devices: [], error: "parse" }
  var out = []
  for (var i = 0; i < data.length && out.length < MAX_DEVICES; i++) {
    if (data[i] && typeof data[i] === "object") out.push(normalizeDevice(data[i], polledAtMs))
  }
  return { devices: out, error: "" }
}

// Minutes left right now. Prefer the completion timestamp; when it is stale
// (often left over from the previous cycle just after a start), count the
// reported minutes down from when they were polled. While paused, the
// reported minutes are the only meaningful figure.
function remainingMinutes(device, nowMs) {
  if (!device || !device.active) return null
  if (device.state !== "running") return device.remainingMin
  if (device.completionMs !== null) {
    var left = Math.ceil((device.completionMs - nowMs) / 60000)
    if (left >= 0 && left <= MAX_CYCLE_MIN) return left
  }
  if (device.remainingMin === null) return null
  var elapsed = Math.max(0, Math.floor((nowMs - device.polledAtMs) / 60000))
  return Math.max(0, device.remainingMin - elapsed)
}

function finishMs(device, nowMs) {
  if (!device || device.state !== "running") return null
  if (device.completionMs !== null && device.completionMs > nowMs
      && device.completionMs - nowMs <= MAX_CYCLE_MIN * 60000) return device.completionMs
  if (device.remainingMin === null) return null
  // Fixed point in time, so it doesn't drift as the clock ticks.
  return device.polledAtMs + device.remainingMin * 60000
}

// Active first (soonest to finish first), then the rest in the CLI's order.
function sortDevices(devices, nowMs) {
  var indexed = devices.map(function(d, i) { return { d: d, i: i } })
  indexed.sort(function(a, b) {
    if (a.d.active !== b.d.active) return a.d.active ? -1 : 1
    if (a.d.active) {
      var ra = remainingMinutes(a.d, nowMs), rb = remainingMinutes(b.d, nowMs)
      if (ra !== rb) return (ra === null ? 1e9 : ra) - (rb === null ? 1e9 : rb)
    }
    return a.i - b.i
  })
  return indexed.map(function(x) { return x.d })
}

function nextFinish(devices, nowMs) {
  for (var i = 0; i < devices.length; i++) {
    var ms = finishMs(devices[i], nowMs)
    if (ms !== null) return ms
  }
  return null
}

function activeDevices(devices) {
  return devices.filter(function(d) { return d.active })
}

function humanize(key) {
  var s = cleanText(key, MAX_JOB).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase()
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : ""
}

if (typeof module !== "undefined") {
  module.exports = {
    CLI_VERSION: CLI_VERSION, CLI_COMMIT: CLI_COMMIT, CLI_DEFAULT_PATH: CLI_DEFAULT_PATH,
    CLI_BINARY_SHA256: CLI_BINARY_SHA256, MAX_STDOUT_BYTES: MAX_STDOUT_BYTES,
    parseDevices: parseDevices, normalizeDevice: normalizeDevice, remainingMinutes: remainingMinutes,
    finishMs: finishMs, nextFinish: nextFinish, sortDevices: sortDevices, activeDevices: activeDevices,
    humanize: humanize, cleanText: cleanText, isSafeKey: isSafeKey,
    resolveCliPath: resolveCliPath, allowedCliDigests: allowedCliDigests,
    parseSha256Output: parseSha256Output, verifySha256: verifySha256,
    parseVerifyError: parseVerifyError
  }
}
