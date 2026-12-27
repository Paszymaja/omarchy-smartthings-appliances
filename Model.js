.pragma library

// Pure helpers that normalize device payloads from:
//   1. SmartThings CLI (`smartthings devices --status --health --json`)
//   2. Direct LocalThings LAN polling (`localthings_poll.py`, schema "localthings-ocf")
//   3. Home Assistant + LocalThings (`ha_poll.py`, schema "localthings-ha")
// into the small, bounded records the panel draws. No QML types in here, so
// the same file runs under `node --test` (see tests/model.test.mjs).

var MAX_DEVICES = 50
var MAX_COMPONENTS = 32
var MAX_CAPABILITIES = 128
var MAX_ENTITIES = 128
var MAX_STDOUT_BYTES = 4 * 1024 * 1024
var MAX_LABEL = 64
var MAX_JOB = 32
var MAX_CYCLE_MIN = 24 * 60
var MIN_TEMP = -100
var MAX_TEMP = 600

// Pinned external dependency versions.
// SmartThings CLI (@smartthings/cli@3.0.1, commit 27581cf266026bfa3dc6fd2ef0fe40db13a875e8)
var CLI_VERSION = "3.0.1"
var CLI_COMMIT = "27581cf266026bfa3dc6fd2ef0fe40db13a875e8"
var CLI_DEFAULT_PATH = "~/.local/bin/smartthings"
var CLI_BINARY_SHA256 = {
  "linux-x64": "be0dd9fb09a56e205d605654ea1441d67d88d975fd15643252cda5f715451de7",
  "linux-arm64": "a8c3d33e5f6e8ee1ac053bc917c02d2ff0fb292f6a8a7b78797faf623adc4f15"
}

// LocalThings / smartthings-local pinned reference versions.
var LOCALTHINGS_VERSION = "0.43.0"
var SMARTTHINGS_LOCAL_VERSION = "0.1.29"

var DEFAULT_SOURCE = "smartthings"
var VALID_SOURCES = {
  smartthings: true,
  localthings: true,
  homeassistant: true
}

var LOCAL_DEFAULT_VENV = "~/.local/share/omarchy-smartthings-appliances/venv"
var LOCAL_DEFAULT_CERT = "~/.config/omarchy-smartthings-appliances/certs/client_fullchain.pem"
var LOCAL_DEFAULT_KEY = "~/.config/omarchy-smartthings-appliances/certs/client.key"
var LOCAL_DEFAULT_DEVICES_FILE = "~/.config/omarchy-smartthings-appliances/devices.json"

var HA_DEFAULT_URL = "http://homeassistant.local:8123"
var HA_DEFAULT_TOKEN_FILE = "~/.config/omarchy-smartthings-appliances/ha_token"
var HA_DEFAULT_INTEGRATION = "localthings"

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

// Maps OCF / LocalThings progress phase names to the plugin's i18n job keys.
var JOB_ALIASES = {
  wash: "wash",
  washing: "washing",
  prewash: "preWash",
  pre_wash: "preWash",
  rinse: "rinse",
  rinsing: "rinsing",
  spin: "spin",
  spinning: "spin",
  dry: "drying",
  drying: "drying",
  cool: "cooling",
  cooling: "cooling",
  wrinkleprevent: "wrinklePrevent",
  wrinkle_prevent: "wrinklePrevent",
  weightsensing: "weightSensing",
  weight_sensing: "weightSensing",
  airwash: "airWash",
  air_wash: "airWash",
  delaywash: "delayWash",
  delay_wash: "delayWash",
  delayedstart: "delayWash",
  finish: "finish",
  finished: "finished"
}

var OCF_BOARD_TOKENS = {
  REF: "fridge",
  ADW: "dishwasher",
  RAC: "aircon",
  PRAC: "aircon",
  KRAC: "aircon",
  WAC: "aircon",
  FAC: "aircon",
  CAWW: "aircon",
  CAC: "aircon",
  DUCT: "aircon",
  RHS: "aircon",
  ARA: "aircon"
}

var OCF_CONSUMER_PREFIXES = {
  WW: "washer",
  WD: "washer",
  WF: "washer",
  WV: "washer",
  WA: "washer",
  DV: "dryer",
  DW: "dishwasher"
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

function normalizeAbsolutePath(path, allowTrailingSlash) {
  if (typeof path !== "string" || path.length === 0 || path.length > 4096) return ""
  if (hasPathControlChars(path)) return ""
  if (path.charAt(0) !== "/") return ""
  if (!allowTrailingSlash && path.charAt(path.length - 1) === "/") return ""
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

function resolvePathInternal(rawPath, homeDir, allowTrailingSlash) {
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
  var normalized = normalizeAbsolutePath(s, allowTrailingSlash)
  if (normalized === "") return { path: "", error: "badPath" }
  return { path: normalized, error: "" }
}

// Resolves a file path to a normalized absolute file path. Rejects bare command
// names (no $PATH lookup), relative paths, ".." traversal and control chars.
function resolveCliPath(rawPath, homeDir) {
  return resolvePathInternal(rawPath, homeDir, false)
}

function resolveOptionalPath(rawPath, homeDir) {
  var s = String(rawPath === undefined || rawPath === null ? "" : rawPath).trim()
  if (s === "") return { path: "", error: "" }
  return resolvePathInternal(s, homeDir, false)
}

function resolveOptionalDirPath(rawPath, homeDir) {
  var s = String(rawPath === undefined || rawPath === null ? "" : rawPath).trim()
  if (s === "") return { path: "", error: "" }
  return resolvePathInternal(s, homeDir, true)
}

function resolveSource(rawSource) {
  var s = String(rawSource === undefined || rawSource === null ? "" : rawSource).trim().toLowerCase()
  if (s === "") return { source: DEFAULT_SOURCE, error: "" }
  if (!hasOwn(VALID_SOURCES, s)) return { source: "", error: "badSource" }
  return { source: s, error: "" }
}

function isValidUrlHost(host) {
  if (!host || host.length > 253) return false
  if (host.charAt(0) === "[" && host.charAt(host.length - 1) === "]") {
    var inner = host.slice(1, -1)
    return inner.length >= 2 && inner.indexOf(":") !== -1 && /^[0-9a-fA-F:.]+$/.test(inner)
  }
  if (host.charAt(0) === "." || host.charAt(host.length - 1) === ".") return false
  var labels = host.split(".")
  for (var i = 0; i < labels.length; i++) {
    var lbl = labels[i]
    if (!lbl || lbl.length > 63) return false
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(lbl)) return false
  }
  return true
}

function validateHaUrl(rawUrl) {
  var s = String(rawUrl === undefined || rawUrl === null ? "" : rawUrl).trim()
  if (s === "" || s.length > 512 || /[\u0000-\u0020\u007f]/.test(s)) {
    return { url: "", error: "badUrl" }
  }
  var m = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(s)
  if (!m) return { url: "", error: "badUrl" }
  var scheme = m[1].toLowerCase()
  var authority = m[2]
  var path = (m[3] || "").replace(/\/+$/, "")
  if (authority.indexOf("@") !== -1) return { url: "", error: "badUrl" }

  var host = authority
  var portStr = ""
  if (authority.charAt(0) === "[") {
    var closeBracket = authority.indexOf("]")
    if (closeBracket < 0) return { url: "", error: "badUrl" }
    host = authority.slice(0, closeBracket + 1)
    var rest = authority.slice(closeBracket + 1)
    if (rest !== "") {
      if (rest.charAt(0) !== ":" || rest.length === 1) return { url: "", error: "badUrl" }
      portStr = rest.slice(1)
    }
  } else {
    var colon = authority.lastIndexOf(":")
    if (colon !== -1) {
      if (authority.indexOf(":") !== colon) return { url: "", error: "badUrl" }
      host = authority.slice(0, colon)
      portStr = authority.slice(colon + 1)
      if (portStr === "") return { url: "", error: "badUrl" }
    }
  }

  if (!isValidUrlHost(host)) return { url: "", error: "badUrl" }
  if (portStr !== "") {
    if (!/^[0-9]{1,5}$/.test(portStr)) return { url: "", error: "badUrl" }
    var port = parseInt(portStr, 10)
    if (!isFinite(port) || port < 1 || port > 65535) return { url: "", error: "badUrl" }
  }
  return { url: scheme + "://" + authority + path, error: "" }
}

function validateHaIntegration(rawIntegration) {
  var s = String(rawIntegration === undefined || rawIntegration === null ? "" : rawIntegration).trim()
  if (s === "") return { integration: HA_DEFAULT_INTEGRATION, error: "" }
  if (!/^[a-z0-9_]{1,48}$/.test(s)) return { integration: "", error: "badIntegration" }
  return { integration: s, error: "" }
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

var BACKEND_ERRORS = {
  missing: true,
  badPath: true,
  badSha256: true,
  unsafePath: true,
  unverified: true,
  badSource: true,
  badHost: true,
  badUrl: true,
  badIntegration: true,
  localNoDevices: true,
  localMissingDep: true,
  localMissingCert: true,
  localUnsafeKey: true,
  haMissingToken: true,
  haUnsafeToken: true,
  haAuth: true,
  haNotFound: true,
  timeout: true,
  overflow: true,
  parse: true,
  failed: true
}

function parseVerifyError(stderrText) {
  if (typeof stderrText !== "string") return ""
  var line = stderrText.split(/\r?\n/)[0] || ""
  var m = /^ST_VERIFY_ERR:([A-Za-z0-9]+)$/.exec(line.trim())
  return m && hasOwn(VERIFY_ERRORS, m[1]) ? m[1] : ""
}

function parseBackendError(stderrText) {
  if (typeof stderrText !== "string") return ""
  var line = stderrText.split(/\r?\n/)[0] || ""
  var m = /^(?:ST_VERIFY_ERR|LT_ERR):([A-Za-z0-9]+)$/.exec(line.trim())
  return m && hasOwn(BACKEND_ERRORS, m[1]) ? m[1] : ""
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

function kindFromOicType(t) {
  var s = String(t || "").toLowerCase()
  if (s === "oic.d.washer" || s === "x.com.st.d.washer") return "washer"
  if (s === "oic.d.dryer" || s === "x.com.st.d.dryer") return "dryer"
  if (s === "oic.d.dishwasher" || s === "x.com.st.d.dishwasher") return "dishwasher"
  if (s === "oic.d.refrigerator" || s === "x.com.st.d.refrigerator" || s === "x.com.st.d.winecellar" || s === "x.com.st.d.kimchirefrigerator") return "fridge"
  if (s === "oic.d.light") return "light"
  if (s === "oic.d.tv") return "tv"
  if (s === "oic.d.airconditioner" || s === "x.com.st.d.airconditioner") return "aircon"
  if (s === "oic.d.robotcleaner" || s === "x.com.st.d.robotcleaner") return "vacuum"
  if (s === "oic.d.smartplug") return "plug"
  return ""
}

function deviceKind(device) {
  var byType = kindFromOicType(device && device.ocfDeviceType)
  if (byType) return byType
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
  var lower = s.toLowerCase()
  if (s === "" || lower === "none" || lower === "unknown" || lower === "idle" || lower === "unavailable") return ""
  return s
}

function normalizeJobKey(value) {
  var s = meaningfulJob(value)
  if (s === "") return ""
  var compact = s.toLowerCase().replace(/[^a-z0-9_]/g, "")
  if (hasOwn(JOB_ALIASES, compact)) return JOB_ALIASES[compact]
  var noUnderscore = compact.replace(/_/g, "")
  if (hasOwn(JOB_ALIASES, noUnderscore)) return JOB_ALIASES[noUnderscore]
  return s
}

function parseDurationMinutes(raw) {
  if (typeof raw === "number") {
    return isFinite(raw) && raw >= 0 && raw <= MAX_CYCLE_MIN ? Math.round(raw) : null
  }
  if (typeof raw !== "string" || raw.length > 32) return null
  var s = raw.trim()
  if (s === "") return null
  if (s.indexOf(":") !== -1) {
    var parts = s.split(":")
    if (parts.length !== 2 && parts.length !== 3) return null
    var nums = []
    for (var i = 0; i < parts.length; i++) {
      if (!/^\d{1,3}$/.test(parts[i])) return null
      nums.push(parseInt(parts[i], 10))
    }
    // Samsung OCF reports remainingTime / delayEndTime as "HH:MM:SS" or "HH:MM".
    if (nums[1] >= 60) return null
    if (parts.length === 3 && nums[2] >= 60) return null
    var totalSec = parts.length === 3
      ? nums[0] * 3600 + nums[1] * 60 + nums[2]
      : nums[0] * 3600 + nums[1] * 60
    if (!isFinite(totalSec) || totalSec < 0) return null
    var mins = Math.ceil(totalSec / 60)
    return mins <= MAX_CYCLE_MIN ? mins : null
  }
  var n = finiteNumber(s)
  return n !== null && n >= 0 && n <= MAX_CYCLE_MIN ? Math.round(n) : null
}

function normalizeTempUnit(raw) {
  var s = String(raw || "").trim().toUpperCase().replace(/^°/, "")
  return s.indexOf("F") === 0 ? "F" : "C"
}

function makeTempRecord(zone, rawValue, rawUnit) {
  var value = finiteNumber(rawValue)
  if (value === null || value < MIN_TEMP || value > MAX_TEMP) return null
  return { zone: zone, value: Math.round(value * 10) / 10, unit: normalizeTempUnit(rawUnit) }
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

function makeBaseRecord(id, label, kind, online, polledAtMs) {
  var resolvedKind = hasOwn(GLYPHS, kind) ? kind : "other"
  return {
    id: cleanText(id, 64),
    label: cleanText(label, MAX_LABEL) || "Device",
    kind: resolvedKind,
    glyph: GLYPHS[resolvedKind],
    online: online !== false,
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
}

function applyOffline(record) {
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

function normalizeDevice(device, polledAtMs) {
  var kind = deviceKind(device)
  var health = device && device.healthState ? device.healthState.state : "ONLINE"
  var record = makeBaseRecord(
    device && device.deviceId,
    device && (device.label || device.name),
    kind,
    health !== "OFFLINE",
    polledAtMs
  )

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

  return applyOffline(record)
}

// ---------- Direct LocalThings OCF (`localthings-ocf`) normalizer ----------

// Matches Samsung board tokens (e.g. `TP1X_REF_21K`, `TP2X_RAC_20K`) and
// consumer model codes requiring a trailing digit (e.g. `WW90T`, `DW8000F`,
// `DV90T`) against hardware model/description fields only — never free-form
// user labels like "Wall Lamp" or "DVD TV".
function kindFromBoardText(modelNum, description) {
  var sources = [
    String(modelNum || "").split("|")[0],
    String(description || "").split("/")[0]
  ]
  for (var s = 0; s < sources.length; s++) {
    var tokens = sources[s].toUpperCase().split(/[^A-Z0-9]+/)
    for (var i = 0; i < tokens.length; i++) {
      if (tokens[i] && hasOwn(OCF_BOARD_TOKENS, tokens[i])) {
        return OCF_BOARD_TOKENS[tokens[i]]
      }
    }
  }
  for (var m = 0; m < sources.length; m++) {
    var modelTokens = sources[m].toUpperCase().split(/[^A-Z0-9]+/)
    for (var j = 0; j < modelTokens.length; j++) {
      var tok = modelTokens[j]
      var match = /^(WW|WD|WF|WV|WA|DV|DW)\d/.exec(tok)
      if (match && hasOwn(OCF_CONSUMER_PREFIXES, match[1])) {
        return OCF_CONSUMER_PREFIXES[match[1]]
      }
    }
  }
  return ""
}

function ocfDeviceKind(device) {
  var types = Array.isArray(device && device.deviceTypes) ? device.deviceTypes : []
  for (var i = 0; i < types.length; i++) {
    var k = kindFromOicType(types[i])
    if (k) return k
  }
  var res = device && device.resources && typeof device.resources === "object" ? device.resources : {}
  var info = hasOwn(res, "/information/vs/0") && res["/information/vs/0"] ? res["/information/vs/0"] : {}
  var bySub = kindFromOicType(info["x.com.samsung.da.deviceSubType"])
  if (bySub) return bySub
  var byModel = kindFromBoardText(
    info["x.com.samsung.da.modelNum"] || (device && device.model),
    info["x.com.samsung.da.description"]
  )
  if (byModel) return byModel
  if (hasOwn(res, "/dishwasher/vs/0")) return "dishwasher"
  if (hasOwn(res, "/refrigeration/vs/0") || hasOwn(res, "/refrigeration/0")) return "fridge"
  var hrefs = Object.keys(res)
  for (var h = 0; h < hrefs.length; h++) {
    if (hrefs[h].indexOf("/temperature/current/cooler/") === 0 || hrefs[h].indexOf("/temperature/current/freezer/") === 0) {
      return "fridge"
    }
  }
  if (hasOwn(res, "/oven/vs/0") || hasOwn(res, "/cooktop/status/vs/0")
      || hasOwn(res, "/cooktopmonitoring/vs/0") || hasOwn(res, "/hood/fanspeed/vs/0")) {
    return "other"
  }
  if (hasOwn(res, "/operational/state/vs/0")) return "washer"
  return "other"
}

function ocfZoneFromHref(href) {
  var lower = String(href || "").toLowerCase()
  if (lower.indexOf("freezer") !== -1) return "freezer"
  if (lower.indexOf("cooler") !== -1 || lower.indexOf("fridge") !== -1) return "cooler"
  return "main"
}

function extractOcfTemps(res, kind) {
  var byZone = {}
  var hrefs = Object.keys(res)
  for (var i = 0; i < hrefs.length; i++) {
    var href = hrefs[i]
    if (href.indexOf("/temperature/current/") !== 0) continue
    var rep = res[href]
    if (!rep || typeof rep !== "object") continue
    var zone = ocfZoneFromHref(href)
    if (hasOwn(byZone, zone)) continue
    var t = makeTempRecord(zone, rep.temperature, rep.units || rep.unit)
    if (t) byZone[zone] = t
  }

  if (Object.keys(byZone).length === 0 && hasOwn(res, "/temperatures/vs/0")) {
    var tref = res["/temperatures/vs/0"]
    var items = tref && Array.isArray(tref["x.com.samsung.da.items"]) ? tref["x.com.samsung.da.items"] : []
    for (var j = 0; j < items.length; j++) {
      var item = items[j]
      if (!item || typeof item !== "object") continue
      var itemId = String(item["x.com.samsung.da.id"] === undefined ? "" : item["x.com.samsung.da.id"])
      var desc = String(item["x.com.samsung.da.name"] || item["x.com.samsung.da.description"] || "").toLowerCase()
      var z = "main"
      if (desc.indexOf("freezer") !== -1 || (kind === "fridge" && itemId === "0")) z = "freezer"
      else if (desc.indexOf("fridge") !== -1 || desc.indexOf("cooler") !== -1 || (kind === "fridge" && itemId === "1")) z = "cooler"
      if (hasOwn(byZone, z)) continue
      var rec = makeTempRecord(z, item["x.com.samsung.da.current"], item["x.com.samsung.da.unit"])
      if (rec) byZone[z] = rec
    }
  }

  var ordered = []
  var order = kind === "fridge" ? ["cooler", "freezer", "main"] : ["main", "cooler", "freezer"]
  for (var o = 0; o < order.length; o++) {
    if (hasOwn(byZone, order[o])) ordered.push(byZone[order[o]])
  }
  return ordered
}

function ocfDoorOpen(res) {
  var hrefs = Object.keys(res)
  for (var i = 0; i < hrefs.length; i++) {
    var href = hrefs[i]
    var rep = res[href]
    if (!rep || typeof rep !== "object") continue
    if (href.indexOf("/door/") === 0) {
      var openState = rep.openState !== undefined ? rep.openState : rep["x.com.samsung.da.openState"]
      if (String(openState || "").toLowerCase() === "open") return true
    } else if (href === "/doors/vs/0") {
      var items = Array.isArray(rep["x.com.samsung.da.items"]) ? rep["x.com.samsung.da.items"] : []
      for (var j = 0; j < items.length; j++) {
        var it = items[j]
        if (it && typeof it === "object" && String(it["x.com.samsung.da.openState"] || "").toLowerCase() === "open") {
          return true
        }
      }
    }
  }
  return false
}

function normalizeOcfDevice(device, polledAtMs) {
  var kind = ocfDeviceKind(device)
  var res = device && device.resources && typeof device.resources === "object" ? device.resources : {}
  var record = makeBaseRecord(
    device && (device.id || device.host),
    device && (device.label || device.model || device.host),
    kind,
    device && device.online !== false,
    polledAtMs
  )

  if (hasOwn(APPLIANCES, kind)) {
    var op = hasOwn(res, "/operational/state/vs/0") && res["/operational/state/vs/0"] ? res["/operational/state/vs/0"] : {}
    var rawState = String(op["x.com.samsung.da.state"] || "").toLowerCase()
    var state = "ready"
    if (rawState === "run" || rawState === "running" || rawState === "active") state = "running"
    else if (rawState === "pause" || rawState === "paused") state = "paused"

    var rawProgress = op["x.com.samsung.da.progress"]
    var job = normalizeJobKey(rawProgress)
    if (job === "finish" || job === "finished") {
      state = "ready"
    }
    var active = state === "running" || state === "paused"
    var pct = finiteNumber(op["x.com.samsung.da.progressPercentage"])
    var rawRem = job === "delayWash" && parseDurationMinutes(op["x.com.samsung.da.delayEndTime"])
      ? op["x.com.samsung.da.delayEndTime"]
      : (op["x.com.samsung.da.remainingTime"] !== undefined ? op["x.com.samsung.da.remainingTime"] : op.remainingTime)
    var remMin = parseDurationMinutes(rawRem)

    record.state = state
    record.active = active
    record.job = active ? job : ""
    record.progress = active && pct !== null ? Math.max(0, Math.min(100, pct)) : null
    record.remainingMin = active ? remMin : null
  } else if (kind === "fridge") {
    record.temps = extractOcfTemps(res, kind)
    record.state = "on"
  } else {
    var power0 = hasOwn(res, "/power/0") ? res["/power/0"] : null
    var powerVs = hasOwn(res, "/power/vs/0") ? res["/power/vs/0"] : null
    if (power0 && typeof power0.value === "boolean") {
      record.state = power0.value ? "on" : "off"
    } else if (powerVs && typeof powerVs["x.com.samsung.da.power"] === "string") {
      var pv = powerVs["x.com.samsung.da.power"].toLowerCase()
      if (pv === "on" || pv === "off") record.state = pv
    }
    record.temps = extractOcfTemps(res, kind)
  }

  record.doorOpen = ocfDoorOpen(res)
  return applyOffline(record)
}

// ---------- Home Assistant + LocalThings (`localthings-ha`) normalizer ----------

function haEntitySuffix(entityId) {
  var s = String(entityId || "").toLowerCase()
  var dot = s.indexOf(".")
  return dot >= 0 ? s.slice(dot + 1) : s
}

function haEntityDomain(entityId) {
  var s = String(entityId || "").toLowerCase()
  var dot = s.indexOf(".")
  return dot >= 0 ? s.slice(0, dot) : ""
}

function haStateUsable(state) {
  var s = String(state === undefined || state === null ? "" : state).trim().toLowerCase()
  return s !== "" && s !== "unavailable" && s !== "unknown" && s !== "none"
}

function haDeviceKind(device, entities) {
  var byModel = kindFromBoardText(device && device.model, "")
  if (byModel) return byModel

  var text = (String(device && device.name || "") + " " + String(device && device.model || "")).toLowerCase()
  if (/\b(washer|washing|pralka|pralko\w*)\b/.test(text)) return "washer"
  if (/\b(dryer|suszarka)\b/.test(text)) return "dryer"
  if (/\b(dishwasher|zmywarka)\b/.test(text)) return "dishwasher"
  if (/\b(fridge|refrigerator|freezer|lod[oó]wka|ch[lł]odziarka|wine\s*cellar)\b/.test(text)) return "fridge"
  if (/\b(air\s*conditioner|ac|klimatyza\w*)\b/.test(text)) return "aircon"
  if (/\b(vacuum|jet\s*bot|odkurzacz)\b/.test(text)) return "vacuum"
  if (/\b(tv|television|telewizor)\b/.test(text)) return "tv"

  var hasMachine = false
  var hasDishHints = false
  var hasDryerHints = false
  var hasFridgeHints = false
  var hasClimate = false
  var hasVacuum = false
  var hasMedia = false
  var hasLight = false

  for (var i = 0; i < entities.length; i++) {
    var e = entities[i]
    var dom = haEntityDomain(e.entity_id)
    var suf = haEntitySuffix(e.entity_id)
    if (dom === "climate") hasClimate = true
    if (dom === "vacuum") hasVacuum = true
    if (dom === "media_player") hasMedia = true
    if (dom === "light") hasLight = true
    if (/(?:^|_)(machine_state|completion_minutes|cycle_active|progress_percentage)$/.test(suf)) hasMachine = true
    if (/(?:^|_)(rinse_aid|storm_wash|zone_booster|sanitize|auto_release_dry|speed_booster)/.test(suf)) hasDishHints = true
    if (/(?:^|_)(wrinkle_prevent|dry_level|damp_alert)/.test(suf)) hasDryerHints = true
    if (/(?:^|_)(cooler|freezer|fridge|rapid_fridge|rapid_freezing|ice_maker|defrost_delay)/.test(suf)) hasFridgeHints = true
  }

  if (hasFridgeHints && !hasMachine) return "fridge"
  if (hasMachine) {
    if (hasDishHints) return "dishwasher"
    if (hasDryerHints) return "dryer"
    return "washer"
  }
  if (hasClimate) return "aircon"
  if (hasVacuum) return "vacuum"
  if (hasMedia) return "tv"
  if (hasLight) return "light"
  return "other"
}

function normalizeHaDevice(device, polledAtMs) {
  var rawEntities = Array.isArray(device && device.entities) ? device.entities : []
  var entities = rawEntities.slice(0, MAX_ENTITIES).filter(function(e) {
    return e && typeof e === "object" && typeof e.entity_id === "string"
  })

  var anyUsable = false
  var connOffline = false
  for (var u = 0; u < entities.length; u++) {
    var eu = entities[u]
    var sufU = haEntitySuffix(eu.entity_id)
    var stU = String(eu.state || "").trim().toLowerCase()
    if (/(?:^|_)connection_mode$/.test(sufU)) {
      if (stU === "offline" || stU === "unavailable") connOffline = true
      continue
    }
    if (haStateUsable(eu.state)) anyUsable = true
  }

  var online = entities.length === 0 ? true : (anyUsable && !connOffline)
  var kind = haDeviceKind(device, entities)
  var record = makeBaseRecord(
    device && device.id,
    device && (device.name || device.model || device.id),
    kind,
    online,
    polledAtMs
  )

  if (hasOwn(APPLIANCES, kind)) {
    var state = "ready"
    var seenMachineState = false
    var cycleActive = false
    var job = ""
    var progress = null
    var remMin = null
    var compMs = null
    var fallbackCompMs = null

    for (var i = 0; i < entities.length; i++) {
      var e = entities[i]
      var dom = haEntityDomain(e.entity_id)
      var suf = haEntitySuffix(e.entity_id)
      if (!haStateUsable(e.state)) continue
      var stLower = String(e.state).trim().toLowerCase()

      if (dom === "sensor" && /(?:^|_)machine_state$/.test(suf)) {
        seenMachineState = true
        if (stLower === "active" || stLower === "running" || stLower === "run") state = "running"
        else if (stLower === "pause" || stLower === "paused") state = "paused"
        else state = "ready"
      } else if (dom === "binary_sensor" && /(?:^|_)cycle_active$/.test(suf)) {
        cycleActive = stLower === "on"
      } else if (dom === "sensor" && /(?:^|_)progress$/.test(suf)) {
        job = normalizeJobKey(e.state)
      } else if (dom === "sensor" && /(?:^|_)progress_percentage$/.test(suf)) {
        var pct = finiteNumber(e.state)
        if (pct !== null) progress = Math.max(0, Math.min(100, pct))
      } else if (dom === "sensor" && /(?:^|_)(completion_minutes|remaining_time)$/.test(suf)) {
        remMin = parseDurationMinutes(e.state)
      } else if (dom === "sensor" && /(?:^|_)(finish_time|completion_time|end_time)$/.test(suf) && !/delay/.test(suf)) {
        compMs = parseTime(e.state)
      } else if (dom === "sensor" && e.device_class === "timestamp" && fallbackCompMs === null
                 && !/(start|last|updated|seen|delay|created|reset)/.test(suf)) {
        fallbackCompMs = parseTime(e.state)
      }
    }

    if (!seenMachineState && cycleActive) state = "running"
    if (job === "finish" || job === "finished") state = "ready"
    var active = state === "running" || state === "paused"
    record.state = state
    record.active = active
    record.job = active ? job : ""
    record.progress = active ? progress : null
    record.remainingMin = active ? remMin : null
    record.completionMs = active ? (compMs !== null ? compMs : fallbackCompMs) : null
  } else if (kind === "fridge") {
    var byZone = {}
    for (var f = 0; f < entities.length; f++) {
      var ef = entities[f]
      if (haEntityDomain(ef.entity_id) !== "sensor" || !haStateUsable(ef.state)) continue
      var sf = haEntitySuffix(ef.entity_id)
      if (/(setpoint|target|desired)/.test(sf)) continue
      var isTemp = ef.device_class === "temperature" || /(?:^|_)temperature$/.test(sf)
      if (!isTemp) continue
      var labelHint = (sf + " " + String(ef.friendly_name || "")).toLowerCase()
      var zone = "main"
      if (labelHint.indexOf("freezer") !== -1 || labelHint.indexOf("zamra") !== -1) zone = "freezer"
      else if (labelHint.indexOf("cooler") !== -1 || labelHint.indexOf("fridge") !== -1
               || labelHint.indexOf("chłod") !== -1 || labelHint.indexOf("chlod") !== -1) zone = "cooler"
      if (hasOwn(byZone, zone)) continue
      var t = makeTempRecord(zone, ef.state, ef.unit)
      if (t) byZone[zone] = t
    }
    var fridgeOrder = ["cooler", "freezer", "main"]
    for (var fo = 0; fo < fridgeOrder.length; fo++) {
      if (hasOwn(byZone, fridgeOrder[fo])) record.temps.push(byZone[fridgeOrder[fo]])
    }
    record.state = "on"
  } else {
    var climateTempFallback = null
    for (var o = 0; o < entities.length; o++) {
      var eo = entities[o]
      if (!haStateUsable(eo.state)) continue
      var domO = haEntityDomain(eo.entity_id)
      var sufO = haEntitySuffix(eo.entity_id)
      var stO = String(eo.state).trim().toLowerCase()

      if (domO === "climate") {
        record.state = stO === "off" ? "off" : "on"
        if (eo.current_temperature !== undefined && eo.current_temperature !== null && climateTempFallback === null) {
          climateTempFallback = makeTempRecord("main", eo.current_temperature, eo.unit)
        }
      } else if (domO === "vacuum") {
        if (stO === "cleaning" || stO === "returning") record.state = "running"
        else if (stO === "paused") record.state = "paused"
        else record.state = "idle"
      } else if ((domO === "switch" || domO === "binary_sensor") && /(?:^|_)(power_switch|power)$/.test(sufO)) {
        if (stO === "on" || stO === "off") record.state = stO
      } else if ((domO === "light" || domO === "media_player") && record.state === "idle") {
        record.state = stO === "off" || stO === "standby" ? "off" : "on"
      } else if (domO === "sensor" && (eo.device_class === "temperature" || /(?:^|_)temperature$/.test(sufO)) && !/(setpoint|target|desired)/.test(sufO) && record.temps.length === 0) {
        var mt = makeTempRecord("main", eo.state, eo.unit)
        if (mt) record.temps.push(mt)
      }
    }
    if (record.temps.length === 0 && climateTempFallback !== null) {
      record.temps.push(climateTempFallback)
    }
  }

  for (var d = 0; d < entities.length; d++) {
    var ed = entities[d]
    if (haEntityDomain(ed.entity_id) !== "binary_sensor" || !haStateUsable(ed.state)) continue
    var sufD = haEntitySuffix(ed.entity_id)
    if (/(auto_door|door_alert|door_lock|child_lock|kids_lock)/.test(sufD)) continue
    if (ed.device_class === "door" || /(?:^|_)(door|door_open|open)$/.test(sufD)) {
      if (String(ed.state).trim().toLowerCase() === "on") {
        record.doorOpen = true
        break
      }
    }
  }

  return applyOffline(record)
}

// Raw poller stdout -> { devices: [...], error: "" }.
// Accepts SmartThings CLI device arrays, `localthings-ocf` snapshots, or
// `localthings-ha` snapshots.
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

  var out = []
  if (Array.isArray(data)) {
    for (var i = 0; i < data.length && out.length < MAX_DEVICES; i++) {
      if (data[i] && typeof data[i] === "object") out.push(normalizeDevice(data[i], polledAtMs))
    }
    return { devices: out, error: "" }
  }

  if (data && typeof data === "object" && Array.isArray(data.devices)) {
    if (data.schema === "localthings-ocf") {
      for (var j = 0; j < data.devices.length && out.length < MAX_DEVICES; j++) {
        if (data.devices[j] && typeof data.devices[j] === "object") {
          out.push(normalizeOcfDevice(data.devices[j], polledAtMs))
        }
      }
      return { devices: out, error: "" }
    }
    if (data.schema === "localthings-ha") {
      for (var k = 0; k < data.devices.length && out.length < MAX_DEVICES; k++) {
        if (data.devices[k] && typeof data.devices[k] === "object") {
          out.push(normalizeHaDevice(data.devices[k], polledAtMs))
        }
      }
      return { devices: out, error: "" }
    }
  }

  return { devices: [], error: "parse" }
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

// Active first (soonest to finish first), then the rest in the poller's order.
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
    LOCALTHINGS_VERSION: LOCALTHINGS_VERSION, SMARTTHINGS_LOCAL_VERSION: SMARTTHINGS_LOCAL_VERSION,
    DEFAULT_SOURCE: DEFAULT_SOURCE,
    LOCAL_DEFAULT_VENV: LOCAL_DEFAULT_VENV, LOCAL_DEFAULT_CERT: LOCAL_DEFAULT_CERT,
    LOCAL_DEFAULT_KEY: LOCAL_DEFAULT_KEY, LOCAL_DEFAULT_DEVICES_FILE: LOCAL_DEFAULT_DEVICES_FILE,
    HA_DEFAULT_URL: HA_DEFAULT_URL, HA_DEFAULT_TOKEN_FILE: HA_DEFAULT_TOKEN_FILE,
    HA_DEFAULT_INTEGRATION: HA_DEFAULT_INTEGRATION,
    parseDevices: parseDevices, normalizeDevice: normalizeDevice,
    normalizeOcfDevice: normalizeOcfDevice, normalizeHaDevice: normalizeHaDevice,
    parseDurationMinutes: parseDurationMinutes, normalizeJobKey: normalizeJobKey,
    remainingMinutes: remainingMinutes, finishMs: finishMs, nextFinish: nextFinish,
    sortDevices: sortDevices, activeDevices: activeDevices,
    humanize: humanize, cleanText: cleanText, isSafeKey: isSafeKey,
    resolveCliPath: resolveCliPath, resolveOptionalPath: resolveOptionalPath,
    resolveOptionalDirPath: resolveOptionalDirPath,
    resolveSource: resolveSource, validateHaUrl: validateHaUrl,
    validateHaIntegration: validateHaIntegration,
    allowedCliDigests: allowedCliDigests,
    parseSha256Output: parseSha256Output, verifySha256: verifySha256,
    parseVerifyError: parseVerifyError, parseBackendError: parseBackendError
  }
}
