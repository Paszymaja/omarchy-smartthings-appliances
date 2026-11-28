.pragma library

// Pure helpers that turn `smartthings devices --status --health --json` into
// the small, bounded records the panel draws. No QML types in here, so the
// same file runs under `node --test` (see tests/model.test.mjs).

var MAX_DEVICES = 50
var MAX_LABEL = 64
var MAX_JOB = 32
var MAX_CYCLE_MIN = 24 * 60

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

function cleanText(value, max) {
  var s = String(value === undefined || value === null ? "" : value)
  // Every sink is PlainText, so markup is harmless; strip control, zero-width
  // and bidi-override characters that could reorder or hide text, and bound it.
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, "").trim()
  return s.length > max ? s.slice(0, max - 1) + "…" : s
}

function findComponent(device, id) {
  var comps = device && Array.isArray(device.components) ? device.components : []
  for (var i = 0; i < comps.length; i++) if (comps[i] && comps[i].id === id) return comps[i]
  return null
}

function attr(device, componentId, capId, name) {
  var comp = findComponent(device, componentId)
  if (!comp || !Array.isArray(comp.capabilities)) return undefined
  for (var i = 0; i < comp.capabilities.length; i++) {
    var cap = comp.capabilities[i]
    if (!cap || cap.id !== capId || !cap.status) continue
    var a = cap.status[name]
    return a && a.value !== null ? a.value : undefined
  }
  return undefined
}

function hasCap(device, capId) {
  var comps = device && Array.isArray(device.components) ? device.components : []
  for (var i = 0; i < comps.length; i++) {
    var caps = comps[i] && Array.isArray(comps[i].capabilities) ? comps[i].capabilities : []
    for (var j = 0; j < caps.length; j++) if (caps[j] && caps[j].id === capId) return true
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
  var n = typeof value === "number" ? value : parseFloat(value)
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
  if (value === null) return null
  var comp = findComponent(device, componentId)
  var unit = "C"
  if (comp) {
    for (var i = 0; i < comp.capabilities.length; i++) {
      var cap = comp.capabilities[i]
      if (cap && cap.id === "temperatureMeasurement" && cap.status && cap.status.temperature) {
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
    glyph: GLYPHS[kind] || GLYPHS.other,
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

  if (APPLIANCES[kind]) {
    var s = applianceState(device, kind)
    for (var k in s) record[k] = s[k]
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
  var data
  try {
    data = JSON.parse(String(raw || ""))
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
  var s = String(key || "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase()
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : ""
}

if (typeof module !== "undefined") {
  module.exports = {
    parseDevices: parseDevices, normalizeDevice: normalizeDevice, remainingMinutes: remainingMinutes,
    finishMs: finishMs, nextFinish: nextFinish, sortDevices: sortDevices, activeDevices: activeDevices,
    humanize: humanize, cleanText: cleanText
  }
}
