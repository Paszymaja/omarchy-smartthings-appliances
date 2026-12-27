# SmartThings / LocalThings Appliances

<p align="center">
  <img src="preview.png" alt="The Appliances panel: a washer rinsing with 32 minutes left, and the dryer, fridge and dishwasher below" width="360">
</p>

A quick-glance Omarchy bar widget for Samsung appliances. The SmartThings
mark sits in the bar, with a dot on it while an appliance is running (red if a
fridge door is left open). Click it to see what's running, which phase it's
in, how long it has left and when it will be done, plus the state of every
other device, fridge and freezer temperatures included.

Because Samsung introduced paid tiers for SmartThings cloud API access, this
widget supports **cloud-free local polling** alongside the legacy SmartThings
CLI:

1. **LocalThings — Direct LAN (`source: "localthings"`)**: Talks directly to
   compatible Samsung appliances over your local network via CoAP-DTLS using
   [`smartthings-local`](https://github.com/QuiteYellow/SmartThings-Local)
   (the Python protocol library behind
   [LocalThings](https://github.com/mbillow/localthings)). No Samsung cloud
   account, no API fees, and no Home Assistant required.
2. **LocalThings — Home Assistant (`source: "homeassistant"`)**: Reads your
   Samsung appliances from an existing Home Assistant instance running the
   [`mbillow/localthings`](https://github.com/mbillow/localthings) integration
   over Home Assistant's REST API. Uses Python 3's standard library only (no
   `pip` packages required) and avoids competing with Home Assistant for an
   appliance's single DTLS session.
3. **SmartThings CLI (`source: "smartthings"`)**: Legacy cloud backend using
   the pinned, SHA-256 verified SmartThings CLI `3.0.1` standalone binary.

It is read-only and built for Samsung appliances (washers, dryers, dishwashers,
refrigerators, air conditioners, vacuums, switches, and more). If you want to
*control* devices via SmartThings, see
[omarchy-smartthings](https://github.com/artur-hash/omarchy-smartthings).

- **Left click**: open or close the panel
- **Right or middle click**: refresh now
- **In the panel**: `R` refreshes, `Esc` closes, `Tab` moves to the next bar panel

## Install the plugin

```bash
omarchy plugin add https://github.com/Paszymaja/omarchy-smartthings-appliances.git --enable
```

To place it somewhere else in the bar:

```bash
omarchy bar move io.github.paszymaja.smartthings-appliances --section right
```

## Choose a Backend (Mandatory Manual Setup)

This plugin never installs dependencies, never runs a login flow, and never
touches the network until you configure one of the three backends below.

### Option A (Recommended, no Home Assistant): LocalThings Direct LAN (`source: "localthings"`)

Uses [`smartthings-local` `0.1.29`](https://pypi.org/project/smartthings-local/)
over local CoAP-DTLS to poll your Samsung appliances directly on your LAN.

> **Important:** Samsung appliances allow only **one active DTLS session per
> peer**. If you already run `mbillow/localthings` in Home Assistant, use
> **Option B (`homeassistant`)** instead so the two clients do not disconnect
> each other.

1. **Install hash-verified `smartthings-local` into a dedicated virtualenv:**

   Every direct and transitive dependency in `requirements-local.txt` is pinned
   to an exact release with its PyPI SHA-256 digests (`--require-hashes --no-deps`):

   ```bash
   python3 -m venv ~/.local/share/omarchy-smartthings-appliances/venv
   ~/.local/share/omarchy-smartthings-appliances/venv/bin/pip install \
     --require-hashes --no-deps \
     -r ~/.config/omarchy/plugins/io.github.paszymaja.smartthings-appliances/requirements-local.txt
   ```

2. **Mint an offline client certificate (AC14K_M-compatible firmware, ~2022+):**

   ```bash
   python3 ~/.config/omarchy/plugins/io.github.paszymaja.smartthings-appliances/mint_local_cert.py
   ```

   This atomically writes `~/.config/omarchy-smartthings-appliances/certs/client_fullchain.pem`
   and `client.key` (`chmod 600`) completely offline with `openssl`.

3. **Configure the widget** in `~/.config/omarchy/shell.json` (or Omarchy widget settings):

   - Set `source` to `"localthings"`.
   - Set `localHosts` to a comma-separated list of appliance IPs (optional `Label=` and `:port`), e.g.:
     `"Washer=192.168.1.50, Dryer=192.168.1.51, Fridge=192.168.1.52"`
   - For advanced per-device options (`fragmenting: true` for models requiring
     DTLS `max_fragment_length`, custom `port`, per-device certs, or `pskIdentity`/`pskKey`
     for OCF-PKI/PSK appliances), create `~/.config/omarchy-smartthings-appliances/devices.json`
     (`chmod 600` if it includes PSK credentials):

     ```json
     [
       { "host": "192.168.1.50", "label": "Washer" },
       { "host": "192.168.1.51", "label": "Dryer", "fragmenting": true },
       { "host": "192.168.1.52", "label": "Fridge", "port": 49154 }
     ]
     ```

### Option B (Recommended with Home Assistant): LocalThings via Home Assistant (`source: "homeassistant"`)

Reads appliances managed by [`mbillow/localthings` (`v0.43.0+`)](https://github.com/mbillow/localthings)
from Home Assistant (`2025.2+`) using Python 3's standard library only — no
extra packages needed, works for every appliance LocalThings supports (including
legacy TCP 8888, OCF-PKI, TVs, and multi-unit ACs), and keeps a single DTLS
session on Home Assistant.

1. In Home Assistant, create a **Long-Lived Access Token** (Profile -> Security).
2. Save it to an owner-only file (`chmod 600`):

   ```bash
   install -dm700 ~/.config/omarchy-smartthings-appliances
   umask 077
   printf '%s\n' 'YOUR_LONG_LIVED_TOKEN' > ~/.config/omarchy-smartthings-appliances/ha_token
   ```

3. **Configure the widget** in `~/.config/omarchy/shell.json` (or widget settings):
   - Set `source` to `"homeassistant"`.
   - Set `haUrl` to your Home Assistant URL (e.g. `"http://homeassistant.local:8123"`).
   - Keep `haIntegration` as `"localthings"` (default).

### Option C (Legacy Cloud): SmartThings CLI `3.0.1` (`source: "smartthings"`)

Retained for existing setups and users with a SmartThings API plan. Refuses to
execute any CLI binary that fails SHA-256 verification.

- Pinned external dependency: **SmartThings CLI `3.0.1`** (still the latest upstream release)
  - Upstream repository: `https://github.com/SmartThingsCommunity/smartthings-cli`
  - Release tag: [`@smartthings/cli@3.0.1`](https://github.com/SmartThingsCommunity/smartthings-cli/releases/tag/%40smartthings/cli%403.0.1)
  - Source commit: [`27581cf266026bfa3dc6fd2ef0fe40db13a875e8`](https://github.com/SmartThingsCommunity/smartthings-cli/commit/27581cf266026bfa3dc6fd2ef0fe40db13a875e8)
  - Build workflow: `.github/workflows/cd.yaml` (`src/build-tools/build-binaries.ts`)

| Architecture | Release Archive (`@smartthings/cli@3.0.1`) | Archive SHA-256 | Extracted `smartthings` Binary SHA-256 |
|---|---|---|---|
| `linux-x64` | `smartthings-linux-x64.tgz` | `0d5d870f161e07cf04767681c37d5738404bf50a22ea79643744037218d36cae` | `be0dd9fb09a56e205d605654ea1441d67d88d975fd15643252cda5f715451de7` |
| `linux-arm64` | `smartthings-linux-arm64.tgz` | `57623f90485ceacb7b7ff7c665846bc7b51223aaac2e5374821d58715b2be153` | `a8c3d33e5f6e8ee1ac053bc917c02d2ff0fb292f6a8a7b78797faf623adc4f15` |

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

Then log in once manually:

```bash
~/.local/bin/smartthings devices
```

## Dependencies

| Dependency | Pinned / Reference Version | Used By |
|---|---|---|
| Omarchy | 4 (Quattro) | All backends |
| `python3` (`/usr/bin/python3`) | Standard library | All backends |
| `smartthings-local` (`QuiteYellow/SmartThings-Local`) | `0.1.29` (hash-locked in `requirements-local.txt`) | `source: "localthings"` |
| `cbor2` / `pyopenssl` / `cryptography` / `cffi` / `pycparser` | `6.3.0` / `26.5.1` / `51.0.1` / `2.1.1` / `3.12` (hash-locked) | `source: "localthings"` |
| `mbillow/localthings` (Home Assistant integration) | `v0.43.0+` (HA `2025.2+`) | `source: "homeassistant"` |
| SmartThings CLI (`@smartthings/cli`) | `3.0.1` | `source: "smartthings"` |

## Remove

```bash
omarchy plugin remove io.github.paszymaja.smartthings-appliances
```

To also remove local setup files, delete `~/.config/omarchy-smartthings-appliances`,
`~/.local/share/omarchy-smartthings-appliances`, and (if installed)
`~/.local/bin/smartthings`, `~/.config/@smartthings/cli`, and
`~/.local/share/@smartthings/cli`.

## Settings

Set these on the widget's entry in `~/.config/omarchy/shell.json`, or from the
shell's widget settings:

| Key | Default | What it does |
|---|---|---|
| `source` | `"smartthings"` | Backend: `"localthings"` (direct LAN), `"homeassistant"` (HA + LocalThings), or `"smartthings"` (SmartThings CLI). |
| `refreshIntervalSec` | `60` | How often to poll, 15–3600 seconds. Drops to 30 s while the panel is open and something is running. |
| `pollInBackground` | `true` | Poll while the panel is closed, so the running dot stays current. With `false` it only refreshes when you open it. |
| `showRemaining` | `false` | Show the soonest finishing time (e.g. `32m`) next to the icon. Horizontal bars only. |
| `localHosts` | `""` | Comma-separated LAN appliance hosts (`IP`, `Label=IP`, or `Label=IP:port`) for `source: "localthings"`. |
| `localDevicesFile` | `"~/.config/omarchy-smartthings-appliances/devices.json"` | Optional JSON list of per-appliance settings for `source: "localthings"`. |
| `localCertPath` | `"~/.config/omarchy-smartthings-appliances/certs/client_fullchain.pem"` | Client X.509 certificate PEM for `source: "localthings"`. |
| `localKeyPath` | `"~/.config/omarchy-smartthings-appliances/certs/client.key"` | Client private key PEM (`chmod 600`) for `source: "localthings"`. |
| `localVenvPath` | `"~/.local/share/omarchy-smartthings-appliances/venv"` | Virtualenv directory whose verified `site-packages` holds `smartthings-local`. |
| `haUrl` | `"http://homeassistant.local:8123"` | Base URL for Home Assistant (`http://` or `https://`, no embedded credentials). |
| `haTokenFile` | `"~/.config/omarchy-smartthings-appliances/ha_token"` | Path to an owner-only (`chmod 600`) file containing your Home Assistant Long-Lived Access Token. |
| `haIntegration` | `"localthings"` | Home Assistant integration slug to query via `/api/template`. |
| `cliPath` | `"~/.local/bin/smartthings"` | Absolute path (or `~/...`) to the SmartThings CLI executable. |
| `cliSha256` | `""` | Optional 64-hex SHA-256 digest override for `source: "smartthings"`. Leave empty for pinned `3.0.1`. |

## What it runs & Security Model

Every refresh runs a single direct-argv `/usr/bin/python3 -I -B` process with
no shell and `stdinEnabled: false`:

- **`source: "localthings"`**: `localthings_poll.py` always runs inside system
  `/usr/bin/python3 -I -B` and never executes any third-party binary. It walks
  every directory component from `/` down to `localVenvPath`'s `site-packages`
  (plus `pyvenv.cfg` and top-level `site-packages` entries), `localCertPath`,
  `localKeyPath`, and `localDevicesFile` with `openat` + `O_NOFOLLOW` +
  `O_NONBLOCK`, rejecting FIFOs/non-regular files and paths owned by another
  non-root account or writable by group/others (`mode & 0o022 != 0`). Private
  keys (and `devices.json` when holding PSK credentials, checked via single-open
  `fstat`) must be owner-only (`mode & 0o077 == 0`). CBOR replies are capped at
  256 KiB per read, and only an allowlist of read-only appliance state OCF
  hrefs is forwarded to `Model.js` — Wi-Fi passwords, serial numbers, MAC
  addresses, and `/oic/sec/*` resources are never emitted.
- **`source: "homeassistant"`**: `ha_poll.py` verifies `haTokenFile` via
  `openat` + `O_NOFOLLOW` + `O_NONBLOCK` with strict owner-only permissions
  (`mode & 0o077 == 0`), validates `haUrl` and `haIntegration`, disables HTTP
  proxies and redirects so bearer tokens cannot leak across hosts, enforces a
  15 s HTTP timeout and 4 MiB response cap, and sends a fixed read-only Jinja
  template to `/api/template`.
- **`source: "smartthings"`**: `verify_exec.py` performs zero-TOCTOU
  single-open path verification, constant-time SHA-256 checking on the open
  file descriptor, clears GUI/browser env vars, and executes that exact fd via
  `os.execve(fd, ...)`.
- **Live streaming output bounds & watchdog**: Both `stdout` (4 MiB cap) and
  `stderr` (16 KiB cap) are enforced incrementally while reading (`waitForEnd:
  false`). Exceeding either limit or the 45 s watchdog immediately kills the
  process with `SIGKILL` and fails closed.

Raw stderr is never displayed in the UI or over IPC; failures map to fixed
translated messages. All remote strings are stripped of control, bidi-override,
zero-width, and angle-bracket characters, and all `Text` elements render with
`Text.PlainText`.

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

`Model.js` holds all parsing, validation, and sanitization for all three
backends in plain JavaScript, so the tests run it under Node. Translations
live in `i18n/` (English and Polish). Missing strings fall back to English.

## License

MIT, see [LICENSE](LICENSE).

The SmartThings mark is from [Simple Icons](https://simpleicons.org) (CC0).
SmartThings is a trademark of Samsung. This project is not affiliated with or
endorsed by Samsung.
