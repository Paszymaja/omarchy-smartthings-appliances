// Run with: node --test tests/
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import vm from "node:vm"

// Model.js is a QML `.pragma library` file; drop the pragma and evaluate it
// as a CommonJS module.
const src = readFileSync(new URL("../Model.js", import.meta.url), "utf8").replace(/^\.pragma library\s*$/m, "")
const mod = { exports: {} }
vm.runInNewContext(src, { module: mod, Math, Date, JSON, String, Array, Object, isFinite, parseFloat })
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
  // The finish time is a fixed point; it doesn't drift as time passes.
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
  // Capability past MAX_CAPABILITIES (128) is ignored rather than scanned unboundedly.
  assert.equal(x.state, "idle")
})

test("parseDevices rejects payloads larger than MAX_STDOUT_BYTES", () => {
  const oversized = " ".repeat(M.MAX_STDOUT_BYTES + 1)
  assert.equal(M.parseDevices(oversized).error, "parse")
})
