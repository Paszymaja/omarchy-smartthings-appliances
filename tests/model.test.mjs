// Run with: node --test tests/
import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import http from "node:http"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"

const REPO_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const VERIFY_EXEC = join(REPO_DIR, "verify_exec.py")
const HA_POLL = join(REPO_DIR, "ha_poll.py")
const LOCAL_POLL = join(REPO_DIR, "localthings_poll.py")
const MINT_CERT = join(REPO_DIR, "mint_local_cert.py")

// Model.js is a QML `.pragma library` file; drop the pragma and evaluate it
// as a CommonJS module.
const src = readFileSync(new URL("../Model.js", import.meta.url), "utf8").replace(/^\.pragma library\s*$/m, "")
const mod = { exports: {} }
vm.runInNewContext(src, { module: mod, Math, Date, JSON, String, Array, Object, isFinite, parseFloat, parseInt })
const NOW = Date.parse("2026-11-28T08:44:00Z")
const M = mod.exports
const parse = (devices, polled = NOW) => M.parseDevices(JSON.stringify(devices), polled).devices

const cap = (id, status) => ({ id, status: Object.fromEntries(Object.entries(status).map(([k, v]) => [k, typeof v === "object" && v !== null && "value" in v ? v : { value: v }])) })
const device = (id, label, type, components, health = "ONLINE") => ({
  deviceId: id, label, ocfDeviceType: type, healthState: { state: health },
  components: Object.entries(components).map(([cid, caps]) => ({ id: cid, capabilities: caps }))
})

const fixture = [
  device("d1", "Washer", "oic.d.washer", { main: [
    cap("washerOperatingState", { machineState: "run", washerJobState: "wash", completionTime: "2026-11-28T09:27:49Z" }),
    cap("samsungce.washerOperatingState", { operatingState: "running", progress: { value: 73, unit: "%" }, remainingTime: { value: 46, unit: "min" }, washerJobPhase: "wash" })
  ] }),
  device("d2", "Zmywarka", "oic.d.dishwasher", { main: [
    cap("dishwasherOperatingState", { machineState: "stop", completionTime: "2026-11-28T12:49:52Z" }),
    cap("samsungce.dishwasherOperation", { operatingState: "ready", progressPercentage: 1, remainingTime: 314 }),
    cap("samsungce.dishwasherJobState", { dishwasherJobState: "none" })
  ] }),
  device("d3", "Lodówka", "oic.d.refrigerator", {
    main: [cap("contactSensor", { contact: "closed" }), cap("refrigeration", {})],
    cooler: [cap("contactSensor", { contact: "open" }), cap("temperatureMeasurement", { temperature: { value: 6, unit: "C" } })],
    freezer: [cap("temperatureMeasurement", { temperature: { value: -18, unit: "C" } })]
  }),
  device("d4", "Dryer\u202ex", "oic.d.dryer", { main: [
    cap("samsungce.dryerOperatingState", { operatingState: "paused", progress: 40, remainingTime: 50, dryerJobState: "drying" })
  ] }),
  device("d5", "Lamp", "oic.d.light", { main: [cap("switch", { switch: "on" })] }, "OFFLINE")
]

function runAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d) => { stdout += d.toString("utf8") })
    child.stderr.on("data", (d) => { stderr += d.toString("utf8") })
    child.on("error", reject)
    child.on("close", (status) => resolve({ status, stdout, stderr }))
  })
}

test("normalizes a running washer", () => {
  const [w] = M.parseDevices(JSON.stringify(fixture), NOW).devices
  assert.equal(w.kind, "washer")
  assert.equal(w.state, "running")
  assert.equal(w.active, true)
  assert.equal(w.job, "wash")
  assert.equal(w.progress, 73)
  assert.equal(M.remainingMinutes(w, NOW), 44)  // from the completion time, not the stale 46
})

test("idle dishwasher drops stale programme numbers", () => {
  const d = M.parseDevices(JSON.stringify(fixture), NOW).devices[1]
  assert.equal(d.state, "ready")
  assert.equal(d.active, false)
  assert.equal(d.remainingMin, null)
  assert.equal(M.remainingMinutes(d, NOW), null)
})

test("fridge reports zone temperatures and an open door", () => {
  const f = M.parseDevices(JSON.stringify(fixture), NOW).devices[2]
  assert.equal(JSON.stringify(f.temps.map(t => [t.zone, t.value])), JSON.stringify([["cooler", 6], ["freezer", -18]]))
  assert.equal(f.doorOpen, true)
})

test("paused dryer uses reported minutes and strips bidi overrides from labels", () => {
  const d = M.parseDevices(JSON.stringify(fixture), NOW).devices[3]
  assert.equal(d.state, "paused")
  assert.equal(M.remainingMinutes(d, NOW), 50)
  assert.equal(M.finishMs(d, NOW), null)
  assert.equal(d.label, "Dryerx")
})

test("offline devices are never active", () => {
  const l = M.parseDevices(JSON.stringify(fixture), NOW).devices[4]
  assert.equal(l.online, false)
  assert.equal(l.state, "offline")
})

test("sorting puts running devices first, soonest first", () => {
  const sorted = M.sortDevices(M.parseDevices(JSON.stringify(fixture), NOW).devices, NOW)
  assert.equal(sorted.slice(0, 2).map(d => d.id).join(","), "d1,d4")
})

test("bad input is reported, not thrown", () => {
  assert.equal(M.parseDevices("not json").error, "parse")
  assert.equal(M.parseDevices("{}").error, "parse")
  assert.equal(M.parseDevices(JSON.stringify({ schema: "unknown", devices: [] })).error, "parse")
  assert.equal(M.parseDevices("[]").devices.length, 0)
})

test("long labels are bounded", () => {
  assert.ok(M.cleanText("x".repeat(500), 64).length <= 64)
})

test("stale completion time counts reported minutes down from the poll", () => {
  const dev = device("w", "W", "oic.d.washer", { main: [
    cap("washerOperatingState", { machineState: "run", completionTime: "2026-11-28T07:00:00Z" }),
    cap("samsungce.washerOperatingState", { operatingState: "running", remainingTime: 60 })
  ] })
  const [w] = parse([dev])
  assert.equal(M.remainingMinutes(w, NOW), 60)
  assert.equal(M.remainingMinutes(w, NOW + 10 * 60000), 50)
  assert.equal(M.finishMs(w, NOW + 10 * 60000), NOW + 60 * 60000)
})

test("absurd remaining times are treated as unknown", () => {
  const dev = device("w", "W", "oic.d.washer", { main: [
    cap("samsungce.washerOperatingState", { operatingState: "running", remainingTime: 1e12 })
  ] })
  const [w] = parse([dev])
  assert.equal(w.remainingMin, null)
  assert.equal(M.remainingMinutes(w, NOW), null)
})

test("parseDurationMinutes handles HH:MM:SS, HH:MM, and numeric minutes accurately", () => {
  assert.equal(M.parseDurationMinutes("01:30:00"), 90)
  assert.equal(M.parseDurationMinutes("01:30:01"), 91)
  assert.equal(M.parseDurationMinutes("01:30"), 90)
  assert.equal(M.parseDurationMinutes("00:45"), 45)
  assert.equal(M.parseDurationMinutes(25), 25)
  assert.equal(M.parseDurationMinutes("01:99"), null)
  assert.equal(M.parseDurationMinutes("01:30:75"), null)
  assert.equal(M.parseDurationMinutes("99:00:00"), null)
})

test("offline appliances drop their cycle numbers", () => {
  const dev = device("w", "W", "oic.d.washer", { main: [
    cap("samsungce.washerOperatingState", { operatingState: "running", progress: 50, remainingTime: 30, washerJobPhase: "rinse" })
  ] }, "OFFLINE")
  const [w] = parse([dev])
  assert.equal(w.active, false)
  assert.equal(w.remainingMin, null)
  assert.equal(w.progress, null)
  assert.equal(w.job, "")
})

test("next finish skips paused machines", () => {
  const sorted = M.sortDevices(parse(fixture), NOW)
  assert.equal(M.nextFinish(M.activeDevices(sorted), NOW), Date.parse("2026-11-28T09:27:49Z"))
})

test("cleanText strips HTML angle brackets, control chars, soft hyphens and bidi overrides", () => {
  assert.equal(M.cleanText("<img src=x onerror=evil>Lamp\u00ad\u061c\u202e\nInjected", 64), "img src=x onerror=evilLampInjected")
  assert.equal(M.cleanText("<b>Washer</b>", 64), "bWasher/b")
  assert.equal(M.humanize("<script>wash\n</script>"), "Scriptwash/script")
})

test("isSafeKey rejects traversal, prototype keys and special characters", () => {
  assert.equal(M.isSafeKey("wash"), true)
  assert.equal(M.isSafeKey("pre_wash-1"), true)
  assert.equal(M.isSafeKey("../error.auth"), false)
  assert.equal(M.isSafeKey("a.b"), false)
  assert.equal(M.isSafeKey(""), false)
  assert.equal(M.isSafeKey("a".repeat(33)), false)
})

test("resolveCliPath requires normalized absolute paths and rejects PATH lookups and traversal", () => {
  assert.deepEqual(
    JSON.parse(JSON.stringify(M.resolveCliPath("~/.local/bin/smartthings", "/home/alice"))),
    { path: "/home/alice/.local/bin/smartthings", error: "" }
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(M.resolveCliPath("/usr/local/bin//smartthings", "/home/alice"))),
    { path: "/usr/local/bin/smartthings", error: "" }
  )
  assert.equal(M.resolveCliPath("smartthings", "/home/alice").error, "badPath")
  assert.equal(M.resolveCliPath("./smartthings", "/home/alice").error, "badPath")
  assert.equal(M.resolveCliPath("~/.local/bin/../bin/smartthings", "/home/alice").error, "badPath")
  assert.equal(M.resolveCliPath("/home/alice/.local/bin/", "/home/alice").error, "badPath")
  assert.equal(M.resolveCliPath("/home/alice/smart\nthings", "/home/alice").error, "badPath")
  assert.equal(M.resolveCliPath("-f", "/home/alice").error, "badPath")
  assert.equal(M.resolveCliPath("~/.local/bin/smartthings", "").error, "badPath")
  assert.equal(M.resolveCliPath("~/.local/bin/smartthings", "relative/home").error, "badPath")
})

test("resolveSource, validateHaUrl, validateHaIntegration, resolveOptionalPath and resolveOptionalDirPath validate inputs strictly", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(M.resolveSource(""))), { source: "smartthings", error: "" })
  assert.deepEqual(JSON.parse(JSON.stringify(M.resolveSource("LocalThings"))), { source: "localthings", error: "" })
  assert.deepEqual(JSON.parse(JSON.stringify(M.resolveSource("homeassistant"))), { source: "homeassistant", error: "" })
  assert.equal(M.resolveSource("cloud").error, "badSource")

  assert.deepEqual(JSON.parse(JSON.stringify(M.resolveOptionalPath("", "/home/alice"))), { path: "", error: "" })
  assert.deepEqual(
    JSON.parse(JSON.stringify(M.resolveOptionalPath("~/.config/app/devices.json", "/home/alice"))),
    { path: "/home/alice/.config/app/devices.json", error: "" }
  )
  assert.equal(M.resolveOptionalPath("relative.json", "/home/alice").error, "badPath")
  assert.deepEqual(
    JSON.parse(JSON.stringify(M.resolveOptionalDirPath("~/.local/share/venv/", "/home/alice"))),
    { path: "/home/alice/.local/share/venv", error: "" }
  )

  assert.deepEqual(
    JSON.parse(JSON.stringify(M.validateHaUrl("http://homeassistant.local:8123/"))),
    { url: "http://homeassistant.local:8123", error: "" }
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(M.validateHaUrl("https://ha.example.com/sub/"))),
    { url: "https://ha.example.com/sub", error: "" }
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(M.validateHaUrl("http://[::ffff:192.168.1.10]:8123"))),
    { url: "http://[::ffff:192.168.1.10]:8123", error: "" }
  )
  assert.equal(M.validateHaUrl("ftp://homeassistant.local").error, "badUrl")
  assert.equal(M.validateHaUrl("http://user:pass@homeassistant.local:8123").error, "badUrl")
  assert.equal(M.validateHaUrl("http://@homeassistant.local:8123").error, "badUrl")
  assert.equal(M.validateHaUrl("http://homeassistant.local:0").error, "badUrl")
  assert.equal(M.validateHaUrl("http://homeassistant.local:").error, "badUrl")
  assert.equal(M.validateHaUrl("http://homeassistant.local:99999").error, "badUrl")
  assert.equal(M.validateHaUrl("http://homeassistant.local:8123?foo=bar").error, "badUrl")
  assert.equal(M.validateHaUrl("http://..:8123").error, "badUrl")
  assert.equal(M.validateHaUrl("http://---:8123").error, "badUrl")

  assert.deepEqual(JSON.parse(JSON.stringify(M.validateHaIntegration(""))), { integration: "localthings", error: "" })
  assert.deepEqual(JSON.parse(JSON.stringify(M.validateHaIntegration("localthings"))), { integration: "localthings", error: "" })
  assert.equal(M.validateHaIntegration("local things").error, "badIntegration")
  assert.equal(M.validateHaIntegration("localthings')").error, "badIntegration")
})

test("allowedCliDigests defaults to pinned 3.0.1 digests and validates custom SHA-256", () => {
  const def = M.allowedCliDigests("")
  assert.equal(def.error, "")
  assert.equal(def.digests.length, 2)
  assert.ok(def.digests.includes(M.CLI_BINARY_SHA256["linux-x64"]))
  assert.ok(def.digests.includes(M.CLI_BINARY_SHA256["linux-arm64"]))

  const upper = "A".repeat(64)
  const custom = M.allowedCliDigests(upper)
  assert.equal(custom.error, "")
  assert.equal(custom.digests[0], "a".repeat(64))

  assert.equal(M.allowedCliDigests("not-a-hash").error, "badSha256")
  assert.equal(M.allowedCliDigests("a".repeat(63)).error, "badSha256")
  assert.equal(M.allowedCliDigests("g".repeat(64)).error, "badSha256")
})

test("parseSha256Output and verifySha256 match standard and escaped sha256sum lines", () => {
  const x64 = M.CLI_BINARY_SHA256["linux-x64"]
  const allowed = M.allowedCliDigests("").digests
  assert.equal(M.parseSha256Output(`${x64}  /home/alice/.local/bin/smartthings\n`), x64)
  assert.equal(M.parseSha256Output(`\\${x64} */home/alice/.local/bin/smartthings\n`), x64)
  assert.equal(M.verifySha256(`${x64}  /home/alice/.local/bin/smartthings\n`, allowed), true)
  assert.equal(M.verifySha256(`${"0".repeat(64)}  /home/alice/.local/bin/smartthings\n`, allowed), false)
  assert.equal(M.verifySha256("garbage output", allowed), false)
})

test("absurd temperatures and prototype-polluted status keys are rejected", () => {
  const dev = device("f", "Fridge", "oic.d.refrigerator", {
    cooler: [cap("temperatureMeasurement", { temperature: { value: 1e9, unit: "C" } })],
    freezer: [cap("temperatureMeasurement", { temperature: { value: -500, unit: "C" } })]
  })
  const [f] = parse([dev])
  assert.equal(f.temps.length, 0)

  const protoDev = device("p", "Plug", "oic.d.smartplug", {
    main: [{ id: "switch", status: {} }]
  })
  const [p] = parse([protoDev])
  assert.equal(p.state, "idle")
})

test("oversized component and capability arrays are bounded", () => {
  const manyCaps = Array.from({ length: 500 }, (_, i) => cap(`dummy.${i}`, {}))
  manyCaps.push(cap("switch", { switch: "on" }))
  const dev = device("x", "Big", "oic.d.smartplug", { main: manyCaps })
  const [x] = parse([dev])
  assert.equal(x.state, "idle")
})

test("parseDevices rejects payloads larger than MAX_STDOUT_BYTES", () => {
  const oversized = " ".repeat(M.MAX_STDOUT_BYTES + 1)
  assert.equal(M.parseDevices(oversized).error, "parse")
})

test("parseVerifyError and parseBackendError only accept documented sentinel codes", () => {
  assert.equal(M.parseVerifyError("ST_VERIFY_ERR:unsafePath\n"), "unsafePath")
  assert.equal(M.parseVerifyError("ST_VERIFY_ERR:unverified\n"), "unverified")
  assert.equal(M.parseVerifyError("ST_VERIFY_ERR:missing\n"), "missing")
  assert.equal(M.parseVerifyError("ST_VERIFY_ERR:badPath\n"), "badPath")
  assert.equal(M.parseVerifyError("ST_VERIFY_ERR:badSha256\n"), "badSha256")
  assert.equal(M.parseVerifyError("ST_VERIFY_ERR:__proto__\n"), "")
  assert.equal(M.parseVerifyError("ST_VERIFY_ERR:unknown\n"), "")
  assert.equal(M.parseVerifyError("random stderr"), "")

  assert.equal(M.parseBackendError("ST_VERIFY_ERR:unverified\n"), "unverified")
  assert.equal(M.parseBackendError("LT_ERR:localNoDevices\n"), "localNoDevices")
  assert.equal(M.parseBackendError("LT_ERR:localMissingDep\n"), "localMissingDep")
  assert.equal(M.parseBackendError("LT_ERR:localMissingCert\n"), "localMissingCert")
  assert.equal(M.parseBackendError("LT_ERR:localUnsafeKey\n"), "localUnsafeKey")
  assert.equal(M.parseBackendError("LT_ERR:haAuth\n"), "haAuth")
  assert.equal(M.parseBackendError("LT_ERR:haUnsafeToken\n"), "haUnsafeToken")
  assert.equal(M.parseBackendError("LT_ERR:__proto__\n"), "")
  assert.equal(M.parseBackendError("LT_ERR:notReal\n"), "")
})

test("parseDevices normalizes direct LocalThings OCF snapshots (localthings-ocf)", () => {
  const ocfPayload = {
    schema: "localthings-ocf",
    devices: [
      {
        id: "uuid-washer",
        host: "192.168.1.50",
        label: "<b>Washer</b>",
        deviceTypes: ["oic.wk.d", "oic.d.washer"],
        online: true,
        resources: {
          "/operational/state/vs/0": {
            "x.com.samsung.da.state": "Run",
            "x.com.samsung.da.progress": "Rinse",
            "x.com.samsung.da.progressPercentage": "68",
            "x.com.samsung.da.remainingTime": "00:32:10"
          }
        }
      },
      {
        id: "uuid-delayed",
        host: "192.168.1.51",
        label: "Delayed Washer",
        deviceTypes: ["oic.wk.d"],
        online: true,
        resources: {
          "/information/vs/0": { "x.com.samsung.da.description": "WW90T684DLH/S6" },
          "/operational/state/vs/0": {
            "x.com.samsung.da.state": "Run",
            "x.com.samsung.da.progress": "Delaywash",
            "x.com.samsung.da.remainingTime": "01:30",
            "x.com.samsung.da.delayEndTime": "03:00"
          }
        }
      },
      {
        id: "uuid-dryer-done",
        host: "192.168.1.52",
        label: "Dryer",
        deviceTypes: ["oic.d.dryer"],
        online: true,
        resources: {
          "/operational/state/vs/0": {
            "x.com.samsung.da.state": "Run",
            "x.com.samsung.da.progress": "Finished",
            "x.com.samsung.da.progressPercentage": 100,
            "x.com.samsung.da.remainingTime": "00:01:00"
          }
        }
      },
      {
        id: "uuid-fridge",
        host: "192.168.1.53",
        label: "Kitchen Fridge",
        deviceTypes: ["oic.wk.d"],
        online: true,
        resources: {
          "/information/vs/0": { "x.com.samsung.da.modelNum": "TP1X_REF_21K|1234" },
          "/temperature/current/cooler/0": { temperature: 4, units: "C" },
          "/temperature/current/freezer/0": { temperature: -19, units: "C" },
          "/door/cooler/0": { openState: "Open" }
        }
      },
      {
        id: "uuid-fridge-fallback",
        host: "192.168.1.54",
        label: "Garage Fridge",
        deviceTypes: ["oic.d.refrigerator"],
        online: true,
        resources: {
          "/temperatures/vs/0": {
            "x.com.samsung.da.items": [
              { "x.com.samsung.da.id": "0", "x.com.samsung.da.name": "Freezer", "x.com.samsung.da.current": "0", "x.com.samsung.da.unit": "Fahrenheit" },
              { "x.com.samsung.da.id": "1", "x.com.samsung.da.name": "Fridge", "x.com.samsung.da.current": "37", "x.com.samsung.da.unit": "Fahrenheit" }
            ]
          },
          "/doors/vs/0": {
            "x.com.samsung.da.items": [
              { "x.com.samsung.da.openState": "Closed" },
              { "x.com.samsung.da.openState": "Open" }
            ]
          }
        }
      },
      {
        id: "uuid-oven",
        host: "192.168.1.55",
        label: "Wall Oven",
        deviceTypes: ["oic.wk.d"],
        online: true,
        resources: {
          "/oven/vs/0": { "x.com.samsung.da.mode": "Bake" },
          "/operational/state/vs/0": { "x.com.samsung.da.state": "Ready" },
          "/power/0": { value: false }
        }
      },
      {
        id: "uuid-ac",
        host: "192.168.1.56",
        label: "Living Room AC",
        deviceTypes: ["oic.d.airconditioner"],
        online: true,
        resources: {
          "/power/0": { value: true },
          "/temperature/current/0": { temperature: 22.5, units: "C" }
        }
      },
      {
        id: "uuid-offline",
        host: "192.168.1.57",
        label: "Offline Dish",
        deviceTypes: ["oic.d.dishwasher"],
        online: false,
        resources: {
          "/operational/state/vs/0": { "x.com.samsung.da.state": "Run", "x.com.samsung.da.remainingTime": "00:30:00" }
        }
      }
    ]
  }

  const parsed = M.parseDevices(JSON.stringify(ocfPayload), NOW)
  assert.equal(parsed.error, "")
  const [w, delayed, doneDryer, fridge, garageFridge, oven, ac, offline] = parsed.devices

  assert.equal(w.kind, "washer")
  assert.equal(w.label, "bWasher/b")
  assert.equal(w.state, "running")
  assert.equal(w.active, true)
  assert.equal(w.job, "rinse")
  assert.equal(w.progress, 68)
  assert.equal(w.remainingMin, 33)

  assert.equal(delayed.kind, "washer")
  assert.equal(delayed.job, "delayWash")
  assert.equal(delayed.remainingMin, 180)

  assert.equal(doneDryer.kind, "dryer")
  assert.equal(doneDryer.state, "ready")
  assert.equal(doneDryer.active, false)
  assert.equal(doneDryer.remainingMin, null)

  assert.equal(fridge.kind, "fridge")
  assert.equal(fridge.doorOpen, true)
  assert.deepEqual(
    JSON.parse(JSON.stringify(fridge.temps)),
    [{ zone: "cooler", value: 4, unit: "C" }, { zone: "freezer", value: -19, unit: "C" }]
  )

  assert.equal(garageFridge.kind, "fridge")
  assert.equal(garageFridge.doorOpen, true)
  assert.deepEqual(
    JSON.parse(JSON.stringify(garageFridge.temps)),
    [{ zone: "cooler", value: 37, unit: "F" }, { zone: "freezer", value: 0, unit: "F" }]
  )

  // Oven with /oven/vs/0 and /operational/state/vs/0 must NOT be misclassified as washer
  assert.equal(oven.kind, "other")
  assert.equal(oven.state, "off")

  assert.equal(ac.kind, "aircon")
  assert.equal(ac.state, "on")
  assert.deepEqual(JSON.parse(JSON.stringify(ac.temps)), [{ zone: "main", value: 22.5, unit: "C" }])

  assert.equal(offline.online, false)
  assert.equal(offline.state, "offline")
  assert.equal(offline.active, false)
  assert.equal(offline.remainingMin, null)
})

test("parseDevices normalizes Home Assistant LocalThings snapshots without false name classification", () => {
  const haPayload = {
    schema: "localthings-ha",
    devices: [
      {
        id: "dev-washer",
        name: "Łazienka <img src=x>",
        model: "WW90T",
        entities: [
          { entity_id: "sensor.lazienka_machine_state", state: "active", device_class: "enum" },
          { entity_id: "sensor.lazienka_progress", state: "rinsing", device_class: "enum" },
          { entity_id: "sensor.lazienka_progress_percentage", state: "72", unit: "%" },
          { entity_id: "sensor.lazienka_completion_minutes", state: "28", unit: "min", device_class: "duration" },
          { entity_id: "sensor.lazienka_finish_time", state: "2026-11-28T09:10:00Z", device_class: "timestamp" },
          // Unrelated timestamp sensors must NOT overwrite finish_time
          { entity_id: "sensor.lazienka_last_updated", state: "2026-11-28T08:44:00Z", device_class: "timestamp" }
        ]
      },
      {
        id: "dev-dishwasher",
        name: "Kuchnia",
        model: "DW8000F",
        entities: [
          { entity_id: "sensor.kuchnia_machine_state", state: "active", device_class: "enum" },
          { entity_id: "sensor.kuchnia_progress", state: "finished", device_class: "enum" },
          { entity_id: "sensor.kuchnia_completion_minutes", state: "1", unit: "min" }
        ]
      },
      {
        id: "dev-fridge",
        name: "Fridge",
        model: "RF9000B",
        entities: [
          { entity_id: "sensor.fridge_chlodziarka_temperature", state: "3.5", unit: "°C", device_class: "temperature" },
          { entity_id: "sensor.fridge_freezer_temperature", state: "-18", unit: "°C", device_class: "temperature" },
          { entity_id: "number.fridge_cooler_setpoint", state: "4", unit: "°C", device_class: "temperature" },
          { entity_id: "binary_sensor.fridge_auto_door_opener", state: "on" },
          { entity_id: "binary_sensor.fridge_door_cooler_open", state: "on", device_class: "door" }
        ]
      },
      {
        id: "dev-ac",
        name: "Klimatyzacja salon",
        model: "AR12TX",
        entities: [
          { entity_id: "climate.salon_ac", state: "cool", unit: "°F", current_temperature: 72 },
          { entity_id: "sensor.salon_ac_temperature", state: "22.5", unit: "°C", device_class: "temperature" }
        ]
      },
      {
        id: "dev-wall-lamp",
        name: "Wall Lamp",
        model: "L100",
        entities: [
          { entity_id: "light.wall_lamp", state: "on" }
        ]
      },
      {
        id: "dev-offline",
        name: "Offline Dryer",
        model: "DV90T",
        entities: [
          { entity_id: "sensor.offline_dryer_connection_mode", state: "offline" },
          { entity_id: "sensor.offline_dryer_machine_state", state: "active" }
        ]
      }
    ]
  }

  const parsed = M.parseDevices(JSON.stringify(haPayload), NOW)
  assert.equal(parsed.error, "")
  const [w, dw, f, ac, lamp, off] = parsed.devices

  assert.equal(w.kind, "washer")
  assert.equal(w.label, "Łazienka img src=x")
  assert.equal(w.state, "running")
  assert.equal(w.active, true)
  assert.equal(w.job, "rinsing")
  assert.equal(w.progress, 72)
  assert.equal(M.remainingMinutes(w, NOW), 26)

  // Detected from DW8000F model code (not name), and "finished" flips to ready
  assert.equal(dw.kind, "dishwasher")
  assert.equal(dw.state, "ready")
  assert.equal(dw.active, false)
  assert.equal(dw.remainingMin, null)

  // ASCII "chlodziarka" maps to cooler zone
  assert.equal(f.kind, "fridge")
  assert.equal(f.doorOpen, true)
  assert.deepEqual(
    JSON.parse(JSON.stringify(f.temps)),
    [{ zone: "cooler", value: 3.5, unit: "C" }, { zone: "freezer", value: -18, unit: "C" }]
  )

  // Polish "Klimatyzacja" maps to aircon, and sensor.*_temperature wins over climate.current_temperature
  assert.equal(ac.kind, "aircon")
  assert.equal(ac.state, "on")
  assert.deepEqual(JSON.parse(JSON.stringify(ac.temps)), [{ zone: "main", value: 22.5, unit: "C" }])

  // "Wall Lamp" must NOT match WA washer consumer prefix
  assert.equal(lamp.kind, "light")
  assert.equal(lamp.state, "on")

  assert.equal(off.online, false)
  assert.equal(off.state, "offline")
  assert.equal(off.active, false)
})

test("verify_exec.py enforces safe path permissions, FIFO rejection, SHA-256 and fd-based fexecve", () => {
  const sha256 = (buf) => createHash("sha256").update(buf).digest("hex")
  const runVerify = (cliPath, digests) => spawnSync(
    "/usr/bin/python3", ["-I", "-B", VERIFY_EXEC, cliPath, digests],
    { encoding: "utf8", timeout: 5000, env: { ...process.env, DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-1", BROWSER: "firefox" } }
  )

  const base = mkdtempSync(join(REPO_DIR, ".test-verify-"))
  chmodSync(base, 0o700)
  try {
    const safeScript = "#!/usr/bin/env python3\nimport json, os, sys\nprint(json.dumps({'args': sys.argv[1:], 'env': {k: os.environ.get(k) for k in ['DISPLAY', 'WAYLAND_DISPLAY', 'BROWSER', 'NO_COLOR']}}))\n"
    const safePath = join(base, "cli.py")
    writeFileSync(safePath, safeScript)
    chmodSync(safePath, 0o700)
    const safeDigest = sha256(safeScript)

    const ok = runVerify(safePath, safeDigest)
    assert.equal(ok.status, 0, ok.stderr)
    const out = JSON.parse(ok.stdout)
    assert.deepEqual(out.args, ["devices", "--status", "--health", "--json"])
    assert.deepEqual(out.env, { DISPLAY: "", WAYLAND_DISPLAY: "", BROWSER: "", NO_COLOR: "1" })

    const marker = join(base, "ran")
    const pwnPath = join(base, "pwn.py")
    const pwnScript = `#!/usr/bin/env python3\nopen(${JSON.stringify(marker)}, 'w').close()\n`
    writeFileSync(pwnPath, pwnScript)
    chmodSync(pwnPath, 0o700)
    const badHash = runVerify(pwnPath, "0".repeat(64))
    assert.equal(badHash.status, 125)
    assert.equal(badHash.stderr.trim(), "ST_VERIFY_ERR:unverified")
    assert.equal(existsSync(marker), false)

    chmodSync(safePath, 0o770)
    const gwFile = runVerify(safePath, safeDigest)
    assert.equal(gwFile.status, 125)
    assert.equal(gwFile.stderr.trim(), "ST_VERIFY_ERR:unsafePath")
    chmodSync(safePath, 0o700)

    const gwDir = join(base, "gw")
    mkdirSync(gwDir)
    chmodSync(gwDir, 0o770)
    const inGwDir = join(gwDir, "cli.py")
    writeFileSync(inGwDir, safeScript)
    chmodSync(inGwDir, 0o700)
    const gwParent = runVerify(inGwDir, safeDigest)
    assert.equal(gwParent.status, 125)
    assert.equal(gwParent.stderr.trim(), "ST_VERIFY_ERR:unsafePath")

    // FIFO must fail immediately (O_NONBLOCK) as unsafePath instead of hanging
    const fifoPath = join(base, "pipe.fifo")
    spawnSync("mkfifo", ["-m", "0700", fifoPath], { encoding: "utf8" })
    const fifoRes = runVerify(fifoPath, safeDigest)
    assert.equal(fifoRes.status, 125)
    assert.equal(fifoRes.stderr.trim(), "ST_VERIFY_ERR:unsafePath")

    const tmpCli = join("/tmp", `st-unsafe-${process.pid}.py`)
    writeFileSync(tmpCli, safeScript)
    chmodSync(tmpCli, 0o700)
    try {
      const fromTmp = runVerify(tmpCli, safeDigest)
      assert.equal(fromTmp.status, 125)
      assert.equal(fromTmp.stderr.trim(), "ST_VERIFY_ERR:unsafePath")

      const linkToTmp = join(base, "link-to-tmp")
      symlinkSync(tmpCli, linkToTmp)
      const viaLink = runVerify(linkToTmp, safeDigest)
      assert.equal(viaLink.status, 125)
      assert.equal(viaLink.stderr.trim(), "ST_VERIFY_ERR:unsafePath")
    } finally {
      rmSync(tmpCli, { force: true })
    }

    const missing = runVerify(join(base, "does-not-exist"), safeDigest)
    assert.equal(missing.status, 125)
    assert.equal(missing.stderr.trim(), "ST_VERIFY_ERR:missing")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("ha_poll.py enforces token permissions, rejects redirects/proxies/bad URLs, resolves climate unit, and parses HA responses", async () => {
  const base = mkdtempSync(join(REPO_DIR, ".test-ha-"))
  chmodSync(base, 0o700)
  const tokenFile = join(base, "ha_token")
  writeFileSync(tokenFile, "test-secret-token-123\n")
  chmodSync(tokenFile, 0o600)

  let mode = "ok"
  let lastAuth = ""
  let lastTemplate = ""
  const server = http.createServer((req, res) => {
    lastAuth = req.headers.authorization || ""
    if (req.url === "/api/config") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ unit_system: { temperature: "°F" } }))
      return
    }
    let body = ""
    req.on("data", (chunk) => { body += chunk })
    req.on("end", () => {
      try { lastTemplate = JSON.parse(body).template || "" } catch {}
      if (mode === "401") {
        res.writeHead(401, { "Content-Type": "text/plain" })
        res.end("unauthorized")
        return
      }
      if (mode === "404") {
        res.writeHead(404, { "Content-Type": "text/plain" })
        res.end("not found")
        return
      }
      if (mode === "redirect") {
        res.writeHead(302, { Location: "http://evil.invalid/steal" })
        res.end()
        return
      }
      res.writeHead(200, { "Content-Type": "text/plain" })
      res.end(JSON.stringify([
        {
          device_id: "ha-dev-1",
          device_name: "Washer",
          model: "WW90T",
          manufacturer: "Samsung",
          entity_id: "sensor.washer_machine_state",
          state: "active",
          unit: "",
          device_class: "enum",
          friendly_name: "Washer Machine state"
        },
        {
          device_id: "ha-dev-1",
          device_name: "Washer",
          model: "WW90T",
          manufacturer: "Samsung",
          entity_id: "sensor.washer_completion_minutes",
          state: "40",
          unit: "min",
          device_class: "duration",
          friendly_name: "Washer Completion minutes"
        },
        {
          device_id: "ha-dev-2",
          device_name: "Bedroom AC",
          model: "TP2X_RAC_20K",
          manufacturer: "Samsung",
          entity_id: "climate.bedroom_ac",
          state: "cool",
          unit: "",
          device_class: "",
          friendly_name: "Bedroom AC",
          current_temperature: 72
        }
      ]))
    })
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  const url = `http://127.0.0.1:${port}`

  try {
    // 1. Happy path end-to-end (including ignoring HTTP_PROXY & fetching /api/config °F unit for climate)
    const ok = await runAsync("/usr/bin/python3", [
      "-I", "-B", HA_POLL, `--url=${url}`, `--token-file=${tokenFile}`, "--integration=localthings"
    ], { env: { ...process.env, HTTP_PROXY: "http://127.0.0.1:1", http_proxy: "http://127.0.0.1:1" } })
    assert.equal(ok.status, 0, ok.stderr)
    assert.equal(lastAuth, "Bearer test-secret-token-123")
    assert.ok(lastTemplate.includes("integration_entities('localthings')"))
    const parsed = M.parseDevices(ok.stdout, NOW)
    assert.equal(parsed.error, "")
    assert.equal(parsed.devices.length, 2)
    assert.equal(parsed.devices[0].kind, "washer")
    assert.equal(parsed.devices[0].remainingMin, 40)
    assert.equal(parsed.devices[1].kind, "aircon")
    assert.deepEqual(JSON.parse(JSON.stringify(parsed.devices[1].temps)), [{ zone: "main", value: 72, unit: "F" }])

    // 2. 401 -> haAuth
    mode = "401"
    const unauth = await runAsync("/usr/bin/python3", [
      "-I", "-B", HA_POLL, `--url=${url}`, `--token-file=${tokenFile}`
    ])
    assert.equal(unauth.status, 125)
    assert.equal(unauth.stderr.trim(), "LT_ERR:haAuth")

    // 3. 404 -> haNotFound
    mode = "404"
    const notFound = await runAsync("/usr/bin/python3", [
      "-I", "-B", HA_POLL, `--url=${url}`, `--token-file=${tokenFile}`
    ])
    assert.equal(notFound.status, 125)
    assert.equal(notFound.stderr.trim(), "LT_ERR:haNotFound")

    // 4. Redirect is refused (never leaks bearer token)
    mode = "redirect"
    const redir = await runAsync("/usr/bin/python3", [
      "-I", "-B", HA_POLL, `--url=${url}`, `--token-file=${tokenFile}`
    ])
    assert.equal(redir.status, 125)
    assert.equal(redir.stderr.trim(), "LT_ERR:failed")
    mode = "ok"

    // 5. Group-readable token file -> haUnsafeToken
    chmodSync(tokenFile, 0o640)
    const unsafeTok = await runAsync("/usr/bin/python3", [
      "-I", "-B", HA_POLL, `--url=${url}`, `--token-file=${tokenFile}`
    ])
    assert.equal(unsafeTok.status, 125)
    assert.equal(unsafeTok.stderr.trim(), "LT_ERR:haUnsafeToken")
    chmodSync(tokenFile, 0o600)

    // 6. FIFO token file fails immediately instead of hanging
    const fifoTok = join(base, "tok.fifo")
    spawnSync("mkfifo", ["-m", "0600", fifoTok], { encoding: "utf8" })
    const fifoRes = await runAsync("/usr/bin/python3", [
      "-I", "-B", HA_POLL, `--url=${url}`, `--token-file=${fifoTok}`
    ])
    assert.equal(fifoRes.status, 125)
    assert.equal(fifoRes.stderr.trim(), "LT_ERR:haUnsafeToken")

    // 7. Invalid URL variants (credentials, empty @, port 0, trailing :) & integration rejected
    for (const bad of [
      "http://user:pass@127.0.0.1:8123",
      "http://@127.0.0.1:8123",
      "http://127.0.0.1:0",
      "http://127.0.0.1:"
    ]) {
      const badUrl = await runAsync("/usr/bin/python3", [
        "-I", "-B", HA_POLL, `--url=${bad}`, `--token-file=${tokenFile}`
      ])
      assert.equal(badUrl.status, 125, `expected 125 for ${bad}`)
      assert.equal(badUrl.stderr.trim(), "LT_ERR:badUrl")
    }

    const badInt = await runAsync("/usr/bin/python3", [
      "-I", "-B", HA_POLL, `--url=${url}`, `--token-file=${tokenFile}`, "--integration=local;things"
    ])
    assert.equal(badInt.status, 125)
    assert.equal(badInt.stderr.trim(), "LT_ERR:badIntegration")
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(base, { recursive: true, force: true })
  }
})

test("localthings_poll.py verifies venv site-packages inside /usr/bin/python3, enforces key/PSK perms, caps CBOR/NaN, and handles 4.01/offline", () => {
  const base = mkdtempSync(join(REPO_DIR, ".test-lt-"))
  chmodSync(base, 0o700)
  try {
    // Build a verified venv directory matching the running Python minor version
    const pyVer = spawnSync("/usr/bin/python3", ["-c", "import sys; print(f'python{sys.version_info.major}.{sys.version_info.minor}')"], { encoding: "utf8" }).stdout.trim()
    const venvDir = join(base, "venv")
    const libDir = join(venvDir, "lib")
    const pyLibDir = join(libDir, pyVer)
    const siteDir = join(pyLibDir, "site-packages")
    mkdirSync(siteDir, { recursive: true })
    chmodSync(venvDir, 0o700)
    chmodSync(libDir, 0o700)
    chmodSync(pyLibDir, 0o700)
    chmodSync(siteDir, 0o700)
    const pyvenvCfg = join(venvDir, "pyvenv.cfg")
    writeFileSync(pyvenvCfg, "include-system-site-packages = false\n")
    chmodSync(pyvenvCfg, 0o600)

    // Stub cbor2
    const cborPath = join(siteDir, "cbor2.py")
    writeFileSync(cborPath, "import json\ndef loads(b): return json.loads(b.decode('utf-8'))\n")
    chmodSync(cborPath, 0o600)

    // Stub smartthings_local package
    const stlDir = join(siteDir, "smartthings_local")
    const stlProtoDir = join(stlDir, "protocol")
    mkdirSync(stlProtoDir, { recursive: true })
    chmodSync(stlDir, 0o700)
    chmodSync(stlProtoDir, 0o700)
    writeFileSync(join(stlDir, "__init__.py"), "")
    writeFileSync(join(stlProtoDir, "__init__.py"), "")
    writeFileSync(join(stlProtoDir, "auth.py"), [
      "class CertificateAuth:",
      "  @classmethod",
      "  def from_memory(cls, cert_pem, key_pem): return cls()",
      "class FragmentingCertificateAuth(CertificateAuth): pass",
      "class PskAuth:",
      "  def __init__(self, identity, key): self.identity = identity; self.key = key"
    ].join("\n") + "\n")
    writeFileSync(join(stlProtoDir, "ocf_discovery.py"), [
      "class Res:",
      "  def __init__(self, ports): self.ports = ports",
      "def discover_ocf_secure_ports(host, timeout=3.0, retries=1): return Res((49154,))"
    ].join("\n") + "\n")
    writeFileSync(join(stlProtoDir, "dtls_probe.py"), [
      "class Probe:",
      "  selected_port = 49154",
      "def probe_dtls_ports(host, ports, timeout=2.0, retries=1): return Probe()"
    ].join("\n") + "\n")
    writeFileSync(join(stlProtoDir, "dtls_session.py"), [
      "import json",
      "class DtlsCoapSession:",
      "  def __init__(self, host, port, auth=None): self.host = host",
      "  def connect(self, timeout=6.0): pass",
      "  def start_reader(self): pass",
      "  def close(self): pass",
      "  def get(self, segs, timeout=5.0):",
      "    if self.host == '192.168.1.99': return 0x81, b''",  // 4.01 Unauthorized
      "    if segs == ['oic', 'd']:",
      "      return 0x45, json.dumps({'n': 'Test Washer', 'di': 'dev-uuid-1', 'rt': ['oic.wk.d', 'oic.d.washer']}).encode()",
      "    if segs == ['oic', 'p']:",
      "      return 0x45, json.dumps({'mnmn': 'Samsung', 'mnmo': 'WW90T'}).encode()",
      "    if segs == ['device', '0']:",
      "      return 0x45, json.dumps([",
      "        {'href': '/WiFiConfResURI', 'rep': {'pw': 'SUPER_SECRET_WIFI_PASS'}},",
      "        {'href': '/information/vs/0', 'rep': {'x.com.samsung.da.modelNum': 'DA_WM_20', 'x.com.samsung.da.serialNum': 'SECRET_SERIAL'}},",
      "        {'href': '/operational/state/vs/0', 'rep': {'x.com.samsung.da.state': 'Run', 'x.com.samsung.da.progress': 'Spin', 'x.com.samsung.da.progressPercentage': 90, 'x.com.samsung.da.remainingTime': '00:08:00', 'badFloat': float('nan')}}",
      "      ]).encode()",
      "    return 0x84, b''"
    ].join("\n") + "\n")

    const certFile = join(base, "client_fullchain.pem")
    const keyFile = join(base, "client.key")
    writeFileSync(certFile, "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n")
    writeFileSync(keyFile, "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----\n")
    chmodSync(certFile, 0o644)
    chmodSync(keyFile, 0o600)

    // 1. Happy path + partial offline (4.01 device marked offline, NaN stripped, secrets stripped)
    const ok = spawnSync("/usr/bin/python3", [
      "-I", "-B", LOCAL_POLL,
      `--venv=${venvDir}`,
      "--hosts=Laundry=192.168.1.50, Unauth=192.168.1.99",
      `--cert=${certFile}`,
      `--key=${keyFile}`
    ], { encoding: "utf8" })
    assert.equal(ok.status, 0, ok.stderr)
    assert.equal(ok.stdout.includes("SUPER_SECRET_WIFI_PASS"), false)
    assert.equal(ok.stdout.includes("SECRET_SERIAL"), false)
    assert.equal(ok.stdout.includes("NaN"), false)

    const parsed = M.parseDevices(ok.stdout, NOW)
    assert.equal(parsed.error, "")
    assert.equal(parsed.devices.length, 2)
    assert.equal(parsed.devices[0].label, "Laundry")
    assert.equal(parsed.devices[0].kind, "washer")
    assert.equal(parsed.devices[0].state, "running")
    assert.equal(parsed.devices[0].job, "spin")
    assert.equal(parsed.devices[0].progress, 90)
    assert.equal(parsed.devices[0].remainingMin, 8)
    assert.equal(parsed.devices[1].label, "Unauth")
    assert.equal(parsed.devices[1].online, false)

    // 2. Group-writable site-packages is rejected as unsafePath
    chmodSync(siteDir, 0o770)
    const gwSite = spawnSync("/usr/bin/python3", [
      "-I", "-B", LOCAL_POLL,
      `--venv=${venvDir}`,
      "--hosts=192.168.1.50",
      `--cert=${certFile}`,
      `--key=${keyFile}`
    ], { encoding: "utf8" })
    assert.equal(gwSite.status, 125)
    assert.equal(gwSite.stderr.trim(), "LT_ERR:unsafePath")
    chmodSync(siteDir, 0o700)

    // 3. devices.json with inline PSK requires mode 0600 -> localUnsafeKey
    const devFile = join(base, "devices.json")
    writeFileSync(devFile, JSON.stringify([
      { host: "192.168.1.50", label: "PSK Washer", pskIdentity: "id1", pskKey: "hex:00112233445566778899aabbccddeeff" }
    ]))
    chmodSync(devFile, 0o644)
    const loosePsk = spawnSync("/usr/bin/python3", [
      "-I", "-B", LOCAL_POLL,
      `--venv=${venvDir}`,
      `--devices-file=${devFile}`
    ], { encoding: "utf8" })
    assert.equal(loosePsk.status, 125)
    assert.equal(loosePsk.stderr.trim(), "LT_ERR:localUnsafeKey")

    chmodSync(devFile, 0o600)
    const okPsk = spawnSync("/usr/bin/python3", [
      "-I", "-B", LOCAL_POLL,
      `--venv=${venvDir}`,
      `--devices-file=${devFile}`
    ], { encoding: "utf8" })
    assert.equal(okPsk.status, 0, okPsk.stderr)
    assert.equal(M.parseDevices(okPsk.stdout, NOW).devices[0].label, "PSK Washer")

    // 4. Dash-prefixed --hosts value fails with LT_ERR:badHost (not argparse exit 2)
    const dashHost = spawnSync("/usr/bin/python3", [
      "-I", "-B", LOCAL_POLL,
      `--venv=${venvDir}`,
      "--hosts=-badhost",
      `--cert=${certFile}`,
      `--key=${keyFile}`
    ], { encoding: "utf8" })
    assert.equal(dashHost.status, 125)
    assert.equal(dashHost.stderr.trim(), "LT_ERR:badHost")

    // 5. Group-readable private key -> localUnsafeKey
    chmodSync(keyFile, 0o644)
    const unsafeKey = spawnSync("/usr/bin/python3", [
      "-I", "-B", LOCAL_POLL,
      `--venv=${venvDir}`,
      "--hosts=192.168.1.50",
      `--cert=${certFile}`,
      `--key=${keyFile}`
    ], { encoding: "utf8" })
    assert.equal(unsafeKey.status, 125)
    assert.equal(unsafeKey.stderr.trim(), "LT_ERR:localUnsafeKey")
    chmodSync(keyFile, 0o600)

    // 6. No hosts and no devices file -> localNoDevices
    const noDev = spawnSync("/usr/bin/python3", [
      "-I", "-B", LOCAL_POLL,
      `--venv=${venvDir}`,
      `--cert=${certFile}`,
      `--key=${keyFile}`
    ], { encoding: "utf8" })
    assert.equal(noDev.status, 125)
    assert.equal(noDev.stderr.trim(), "LT_ERR:localNoDevices")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("mint_local_cert.py atomically generates an offline RSA-2048 cert and 0600 key and refuses symlinks", () => {
  const base = mkdtempSync(join(REPO_DIR, ".test-cert-"))
  chmodSync(base, 0o700)
  const outDir = join(base, "certs")
  try {
    const res = spawnSync("/usr/bin/python3", ["-I", "-B", MINT_CERT, "--out-dir", outDir], { encoding: "utf8" })
    assert.equal(res.status, 0, res.stderr)
    const keyPath = join(outDir, "client.key")
    const certPath = join(outDir, "client_fullchain.pem")
    assert.equal(existsSync(keyPath), true)
    assert.equal(existsSync(certPath), true)
    assert.equal(statSync(keyPath).mode & 0o777, 0o600)

    const subj = spawnSync("openssl", ["x509", "-noout", "-subject", "-in", certPath], { encoding: "utf8" })
    assert.equal(subj.status, 0, subj.stderr)
    assert.ok(subj.stdout.includes("uuid:ab0b0ac4-aae9-4958-a04d-8ec36fe1b2f9"))

    // Refuses to overwrite without --force
    const again = spawnSync("/usr/bin/python3", ["-I", "-B", MINT_CERT, "--out-dir", outDir], { encoding: "utf8" })
    assert.notEqual(again.status, 0)

    // Refuses to overwrite a symlink target even with --force
    const symDir = join(base, "symcerts")
    mkdirSync(symDir, { mode: 0o700 })
    const victim = join(base, "victim.txt")
    writeFileSync(victim, "untouched")
    symlinkSync(victim, join(symDir, "client.key"))
    const symAttempt = spawnSync("/usr/bin/python3", ["-I", "-B", MINT_CERT, "--out-dir", symDir, "--force"], { encoding: "utf8" })
    assert.notEqual(symAttempt.status, 0)
    assert.equal(readFileSync(victim, "utf8"), "untouched")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
