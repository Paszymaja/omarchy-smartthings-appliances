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

## Requirements

- Omarchy 4 (Quattro)
- Node.js and the [SmartThings CLI](https://developer.smartthings.com/docs/sdks/cli),
  installed by following its own instructions and logged in to your account.
  Running `smartthings devices` once in a terminal opens a browser to log in.

The plugin never installs anything and never starts a login. It runs the CLI
you already have, using the login the CLI already holds.

## Install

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

This removes the plugin and its bar entry. The SmartThings CLI and its login
are left alone. To remove those too, uninstall the CLI the way you installed
it and delete `~/.config/@smartthings/cli` and `~/.local/share/@smartthings/cli`.

## Settings

Set these on the widget's entry in `~/.config/omarchy/shell.json`, or from the
shell's widget settings:

| Key | Default | What it does |
|---|---|---|
| `refreshIntervalSec` | `60` | How often to poll, 15–3600 seconds. Drops to 30 s while the panel is open and something is running. |
| `pollInBackground` | `true` | Poll while the panel is closed, so the running dot stays current. With `false` it only refreshes when you open it. |
| `showRemaining` | `false` | Show the soonest finishing time (e.g. `32m`) next to the icon. Horizontal bars only. |
| `cliPath` | `"smartthings"` | Command used to run the SmartThings CLI. |

## What it runs

Each refresh runs one process, `smartthings devices --status --health --json`,
as an argument list with no shell involved. A run that hasn't finished after
45 seconds is stopped. The plugin makes no other network requests and writes
nothing to disk; the CLI talks to the SmartThings API on its behalf.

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

`Model.js` holds all the parsing and is plain JavaScript, so the tests run it
under Node. Remaining time comes from the reported completion time when it is
current. Otherwise the reported minutes are counted down from the last poll,
so the countdown keeps moving between refreshes.

Translations live in `i18n/` (English and Polish). Missing strings fall back to
English.

## License

MIT, see [LICENSE](LICENSE).

The SmartThings mark is from [Simple Icons](https://simpleicons.org) (CC0).
SmartThings is a trademark of Samsung. This project is not affiliated with or
endorsed by Samsung.
