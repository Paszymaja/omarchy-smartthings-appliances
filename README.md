# SmartThings Appliances

<p align="center">
  <img src="preview.png" alt="The SmartThings Appliances panel: a washer rinsing with 32 minutes left, and the dryer, fridge and dishwasher below" width="360">
</p>

A quick-glance Omarchy bar widget for SmartThings appliances. The SmartThings
logo sits in the bar, with a dot on it while an appliance is running (red if a
fridge door is left open). Click it to see what's running, which phase it's
in, how long it has left and when it will be done, plus the state of every
other device, fridge and freezer temperatures included.

It is read-only and built for Samsung appliances: washers, dryers and
dishwashers report their cycle through Samsung's `samsungce.*` capabilities,
with a fallback to the standard SmartThings ones. Other devices show their
on/off state or temperature. If you want to *control* devices (lights, AC,
TVs), see [omarchy-smartthings](https://github.com/artur-hash/omarchy-smartthings).

- **Left click**: open or close the panel
- **Right or middle click**: refresh now
- **In the panel**: `R` refreshes, `Esc` closes, `Tab` moves to the next bar panel

## Requirements & Mandatory Manual Setup

This plugin requires **mandatory manual setup** before it can poll devices.
It never installs anything, never starts a login flow, and refuses to execute
any CLI binary that fails SHA-256 verification.

- Omarchy 4 (Quattro)
- `python3` (`/usr/bin/python3`, standard library only, included on Omarchy)
- Pinned external dependency: **SmartThings CLI `3.0.1`**
  - Upstream repository: `https://github.com/SmartThingsCommunity/smartthings-cli`
  - Release tag: [`@smartthings/cli@3.0.1`](https://github.com/SmartThingsCommunity/smartthings-cli/releases/tag/%40smartthings/cli%403.0.1)
  - Source commit: [`27581cf266026bfa3dc6fd2ef0fe40db13a875e8`](https://github.com/SmartThingsCommunity/smartthings-cli/commit/27581cf266026bfa3dc6fd2ef0fe40db13a875e8)
  - Build workflow: `.github/workflows/cd.yaml` (`src/build-tools/build-binaries.ts`)

| Architecture | Release Archive (`@smartthings/cli@3.0.1`) | Archive SHA-256 | Extracted `smartthings` Binary SHA-256 |
|---|---|---|---|
| `linux-x64` | `smartthings-linux-x64.tgz` | `0d5d870f161e07cf04767681c37d5738404bf50a22ea79643744037218d36cae` | `be0dd9fb09a56e205d605654ea1441d67d88d975fd15643252cda5f715451de7` |
| `linux-arm64` | `smartthings-linux-arm64.tgz` | `57623f90485ceacb7b7ff7c665846bc7b51223aaac2e5374821d58715b2be153` | `a8c3d33e5f6e8ee1ac053bc917c02d2ff0fb292f6a8a7b78797faf623adc4f15` |

### Step 1: Install and verify SmartThings CLI `3.0.1`

#### Option A: Official standalone Linux binary (recommended, no Node.js required)

For `x86_64` (`linux-x64`):

```bash
tmpdir=$(mktemp -d)
curl -fSL -o "$tmpdir/smartthings.tgz" \
  https://github.com/SmartThingsCommunity/smartthings-cli/releases/download/%40smartthings/cli%403.0.1/smartthings-linux-x64.tgz \
  && printf '%s  %s\n' \
    0d5d870f161e07cf04767681c37d5738404bf50a22ea79643744037218d36cae \
    "$tmpdir/smartthings.tgz" | sha256sum -c - \
  && tar -xzf "$tmpdir/smartthings.tgz" -C "$tmpdir" smartthings \
  && printf '%s  %s\n' \
    be0dd9fb09a56e205d605654ea1441d67d88d975fd15643252cda5f715451de7 \
    "$tmpdir/smartthings" | sha256sum -c - \
  && install -Dm755 "$tmpdir/smartthings" "$HOME/.local/bin/smartthings"
rm -rf "$tmpdir"
```

For `aarch64` (`linux-arm64`), substitute `smartthings-linux-arm64.tgz` and the
`linux-arm64` archive and binary SHA-256 digests from the table above.

#### Option B: Build from the pinned source commit

If you prefer local source-to-binary compilation instead of the prebuilt
standalone binary (requires Node.js `>= 24.22.1`):

```bash
git clone https://github.com/SmartThingsCommunity/smartthings-cli.git \
  && cd smartthings-cli \
  && git checkout --detach 27581cf266026bfa3dc6fd2ef0fe40db13a875e8 \
  && npm ci \
  && npm run build \
  && npm run package
```

Then install the packaged standalone binary (for example
`dist_bin/linux-x64/smartthings`) into a user-owned, non-group/world-writable
directory such as `~/.local/bin/smartthings`, compute its digest with
`sha256sum ~/.local/bin/smartthings`, and set `cliSha256` (and `cliPath` if
stored elsewhere) in widget settings.

### Step 2: Log in once manually

```bash
~/.local/bin/smartthings devices
```

This opens your browser to sign in and stores the OAuth session under
`~/.local/share/@smartthings/cli`. The plugin never launches a login flow on
its own.

### Step 3: Install the plugin

```bash
omarchy plugin add https://github.com/Paszymaja/omarchy-smartthings-appliances.git --enable
```

To place it somewhere else in the bar:

```bash
omarchy bar move io.github.paszymaja.smartthings-appliances --section right
```

## Remove

```bash
omarchy plugin remove io.github.paszymaja.smartthings-appliances
```

This removes the plugin and its bar entry. To remove the SmartThings CLI and
its stored login as well, delete `~/.local/bin/smartthings`,
`~/.config/@smartthings/cli`, and `~/.local/share/@smartthings/cli`.

## Settings

Set these on the widget's entry in `~/.config/omarchy/shell.json`, or from the
shell's widget settings:

| Key | Default | What it does |
|---|---|---|
| `refreshIntervalSec` | `60` | How often to poll, 15–3600 seconds. Drops to 30 s while the panel is open and something is running. |
| `pollInBackground` | `true` | Poll while the panel is closed, so the running dot stays current. With `false` it only refreshes when you open it. |
| `showRemaining` | `false` | Show the soonest finishing time (e.g. `32m`) next to the icon. Horizontal bars only. |
| `cliPath` | `"~/.local/bin/smartthings"` | Absolute path (or `~/...`) to the SmartThings CLI executable. Bare `$PATH` names, `..` segments, and locations modifiable by other accounts are rejected. |
| `cliSha256` | `""` | Optional 64-hex SHA-256 digest for a custom source-built CLI. Leave empty to enforce the pinned `3.0.1` release digests. |

## What it runs & Security Model

Each refresh runs a single direct-argv process with no shell and
`stdinEnabled: false`:

```text
/usr/bin/python3 -I -B verify_exec.py <resolved cliPath> <allowed sha256 list>
```

1. **Zero-TOCTOU single-open verification & execution**: `verify_exec.py` walks
   every path component from `/` to `<resolved cliPath>` using `openat` with
   `O_NOFOLLOW`, rejecting any directory, symlink, or file owned by another
   non-root account or writable by group/others (`mode & 0o022 != 0`), as well
   as non-regular or setuid/setgid files. It hashes the **exact open file
   descriptor** with SHA-256, compares it in constant time against the pinned
   `3.0.1` release digests (or `cliSha256`), clears `DISPLAY`,
   `WAYLAND_DISPLAY`, and `BROWSER` (`NO_COLOR=1`), and replaces itself in
   place via `os.execve(fd, [canonical_path, "devices", "--status", "--health", "--json"], env)`.
   Verification and execution therefore always refer to the exact same file
   descriptor, and no other account can swap the binary or any parent path.
2. **Live streaming output bounds & watchdog**: Both `stdout` (4 MiB cap) and
   `stderr` (16 KiB cap) are enforced incrementally while reading (`waitForEnd:
   false`). Exceeding either limit or the 45 s watchdog immediately kills the
   process with `SIGKILL` and fails closed.

Raw CLI `stderr` is never displayed in the UI or over IPC; failures map to
fixed translated messages. All remote strings are stripped of control,
bidi-override, zero-width, and angle-bracket characters, and all `Text`
elements render with `Text.PlainText`. The plugin makes no other network
requests and writes nothing to disk.

Each bar instance polls on its own, so with several monitors the CLI runs once
per monitor per interval.

## IPC

```bash
omarchy-shell io.github.paszymaja.smartthings-appliances toggle
omarchy-shell io.github.paszymaja.smartthings-appliances refresh
omarchy-shell io.github.paszymaja.smartthings-appliances status   # "Washer: Rinsing, 32 min"
```

## Development

```bash
node --test tests/
omarchy plugin validate .
/usr/lib/qt6/bin/qmllint -I "$OMARCHY_PATH/shell" *.qml
qs log -p "$OMARCHY_PATH/shell" --tail 100 | grep -i smartthings
```

`Model.js` holds all the parsing, path/digest validation, and sanitization in
plain JavaScript, so the tests run it under Node. Remaining time comes from the
reported completion time when it is current. Otherwise the reported minutes are
counted down from the last poll, so the countdown keeps moving between refreshes.

Translations live in `i18n/` (English and Polish). Missing strings fall back to
English.

## License

MIT, see [LICENSE](LICENSE).

The SmartThings mark is from [Simple Icons](https://simpleicons.org) (CC0).
SmartThings is a trademark of Samsung. This project is not affiliated with or
endorsed by Samsung.
