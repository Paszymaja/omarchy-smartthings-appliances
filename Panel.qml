import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Quickshell
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// SmartThings glance: the SmartThings mark in the bar, a dot on it while an
// appliance is running, and a popup listing what is running and how long it
// has left, followed by every other device's state.
Panel {
  id: root
  moduleName: "io.github.paszymaja.smartthings-appliances"
  ipcTarget: "io.github.paszymaja.smartthings-appliances"
  manageIpc: false

  readonly property color foreground: bar ? bar.foreground : Commons.Color.foreground
  readonly property color urgent: bar ? bar.urgent : Commons.Color.urgent
  readonly property color accent: Commons.Color.accent
  readonly property color dim: Qt.darker(foreground, 1.55)
  readonly property string fontFamily: bar ? bar.fontFamily : Style.font.family
  readonly property bool showRemaining: setting("showRemaining", false) === true
  readonly property var soonest: st.activeDevices.length > 0 ? st.activeDevices[0] : null
  readonly property string barLabel: showRemaining && soonest && !button.vertical
    ? compactDuration(Model.remainingMinutes(soonest, st.nowMs)) : ""

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  Service {
    id: st
    settings: root.settings
    panelOpen: root.opened
  }

  // ---------- text helpers (kept in bindings so language switches apply) ----------

  function duration(minutes) {
    if (minutes === null || minutes === undefined) return ""
    var h = Math.floor(minutes / 60), m = minutes % 60
    if (h === 0) return strings.t("duration.m").arg(Commons.I18n.formatNumber(m))
    return strings.t("duration.hm").arg(Commons.I18n.formatNumber(h)).arg(Commons.I18n.formatNumber(m))
  }

  function compactDuration(minutes) {
    if (minutes === null || minutes === undefined) return ""
    var h = Math.floor(minutes / 60), m = minutes % 60
    if (h === 0) return strings.t("bar.m").arg(Commons.I18n.formatNumber(m))
    return strings.t("bar.hm").arg(Commons.I18n.formatNumber(h)).arg((m < 10 ? "0" : "") + Commons.I18n.formatNumber(m))
  }

  function clockTime(ms) {
    if (!ms) return ""
    return new Date(ms).toLocaleTimeString(Qt.locale(Commons.I18n.formatLocale), Locale.ShortFormat)
  }

  function stateText(device) {
    var fallback = Model.humanize(device.state)
    return Model.isSafeKey(device.state) ? strings.t("state." + device.state, fallback) : fallback
  }

  function jobText(device) {
    if (!device.job) return stateText(device)
    var fallback = Model.humanize(device.job)
    if (!Model.isSafeKey(device.job)) return fallback
    // A kind-specific wording wins, so a dishwasher's "wash" can differ from a washer's.
    var generic = strings.t("job." + device.job, fallback)
    return Model.isSafeKey(device.kind) ? strings.t("job." + device.kind + "." + device.job, generic) : generic
  }

  function tempText(t) {
    return Commons.I18n.formatNumber(t.value, t.value % 1 === 0 ? 0 : 1) + "°" + t.unit
  }

  function deviceValue(device) {
    if (!device.online) return stateText(device)
    if (device.temps.length > 0) {
      const parts = []
      for (let i = 0; i < device.temps.length; i++) parts.push(root.tempText(device.temps[i]))
      return parts.join(" · ")
    }
    return stateText(device)
  }

  function deviceDetail(device) {
    if (!device.online) return ""
    if (device.temps.length > 1) {
      const names = []
      for (let i = 0; i < device.temps.length; i++) {
        names.push(strings.t("zone." + device.temps[i].zone, Model.humanize(device.temps[i].zone)))
      }
      return names.join(" · ")
    }
    return ""
  }

  readonly property string heroMeta: {
    if (!st.loaded && st.error === "") return strings.t("loading")
    if (st.anyActive) {
      const s = strings.tn("summary.running", st.activeDevices.length).arg(Commons.I18n.formatNumber(st.activeDevices.length))
      const fin = Model.nextFinish(st.activeDevices, st.nowMs)
      return fin ? strings.t("summary.runningUntil").arg(s).arg(root.clockTime(fin)) : s
    }
    if (st.loaded) return strings.t("summary.idle")
    return ""
  }

  readonly property string errorText: {
    if (st.error === "") return ""
    var fallback = strings.t("error.failed")
    return Model.isSafeKey(st.error) ? strings.t("error." + st.error, fallback) : fallback
  }

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  onOpenedChanged: if (opened) {
    st.refresh()
    if (panel.loadedContent) panel.loadedContent.panelFlick.contentY = 0
  }

  ShellIpc {
    target: root.ipcTarget
    function open(): void { root.open() }
    function close(): void { root.close() }
    function show(): void { root.open() }
    function hide(): void { root.close() }
    function toggle(): void { root.toggle() }
    function refresh(): string { st.refresh(); return "ok" }
    // One line per running appliance, handy for scripts and notifications.
    function status(): string {
      if (st.activeDevices.length === 0) return strings.t("summary.idle")
      var now = Date.now()
      return st.activeDevices.map(function(d) {
        var phase = d.state === "paused" ? root.stateText(d) : root.jobText(d)
        var left = root.duration(Model.remainingMinutes(d, now))
        return d.label + ": " + phase + (left !== "" ? ", " + left : "")
      }).join("\n")
    }
  }

  BarIconButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    labelText: root.barLabel
    slotSize: Style.bar.iconSlot * (root.barLabel !== "" ? 2.2 : 1)
    tooltipText: ""
    iconComponent: Component {
      Item {
        SmartThingsIcon {
          x: (parent.width - width) / 2
          y: (parent.height - height) / 2
          iconSize: button.iconSize * 0.92
          color: root.barForeground
          opacity: st.error !== "" && !st.loaded ? 0.55 : 1.0
          badge: st.anyActive || st.anyDoorOpen
          badgeColor: st.anyDoorOpen ? root.urgent : root.accent
        }
      }
    }
    onPressed: function(b) {
      if (b === Qt.RightButton || b === Qt.MiddleButton) st.refresh()
      else root.toggle()
    }
  }

  KeyboardPanel {
    id: panel
    anchorItem: button
    owner: root
    bar: root.bar
    open: root.opened
    focusTarget: panel.loadedContent
    contentWidth: panel.fittedContentWidth(Style.space(360))
    contentHeight: panel.fittedContentHeight(panel.loadedContentHeight, Style.space(560))

    content: PanelKeyCatcher {
      id: keyCatcher
      property alias panelFlick: panelFlick
      anchors.fill: parent
      implicitHeight: column.implicitHeight
      onMoveRequested: function(dx, dy) {
        if (dy !== 0 && panelFlick.interactive) {
          const maxY = Math.max(0, panelFlick.contentHeight - panelFlick.height)
          panelFlick.contentY = Math.max(0, Math.min(maxY, panelFlick.contentY + dy * Style.space(48)))
        }
      }
      onCloseRequested: root.close()
      onTabRequested: function(direction) { root.switchPanel(direction) }
      onTextKey: function(t) { if (t === "r" || t === "R") st.refresh() }

      Flickable {
        id: panelFlick
        anchors.fill: parent
        contentWidth: width
        contentHeight: column.implicitHeight
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        flickableDirection: Flickable.VerticalFlick
        interactive: contentHeight > height
        ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

        Column {
          id: column
          width: panelFlick.width
          spacing: Style.space(12)

          PanelHero {
            id: hero
            width: parent.width
            title: st.activeSource === "smartthings" ? strings.t("title") : strings.t("title.local")
            meta: root.heroMeta
            foreground: root.foreground
            fontFamily: root.fontFamily
            iconComponent: Component {
              SmartThingsIcon {
                iconSize: Style.font.display
                color: root.foreground
              }
            }
            trailingControl: Component {
              PanelActionButton {
                iconText: "\u{f0450}"  // md-refresh
                tooltipText: strings.t("refresh")
                foreground: root.foreground
                fontFamily: root.fontFamily
                enabled: !st.busy
                opacity: st.busy ? 0.5 : 1.0
                onClicked: st.refresh()
              }
            }
          }

          Text {
            visible: root.errorText !== ""
            width: parent.width
            text: root.errorText
            textFormat: Text.PlainText
            color: root.urgent
            font.family: root.fontFamily
            font.pixelSize: Style.font.bodySmall
            wrapMode: Text.WordWrap
          }

          // ---------- Running ----------
          Column {
            visible: st.activeDevices.length > 0
            width: parent.width
            spacing: Style.space(10)

            PanelSectionHeader {
              text: strings.t("section.running")
              foreground: root.foreground
              fontFamily: root.fontFamily
            }

            Repeater {
              model: st.activeDevices
              ActiveRow {
                required property var modelData
                width: parent.width
                device: modelData
              }
            }
          }

          PanelSeparator {
            visible: st.activeDevices.length > 0 && st.sortedDevices.length > st.activeDevices.length
            foreground: root.foreground
          }

          // ---------- Everything else ----------
          Column {
            visible: st.loaded
            width: parent.width
            spacing: Style.space(6)

            PanelSectionHeader {
              visible: st.sortedDevices.length > st.activeDevices.length
              text: strings.t("section.devices")
              foreground: root.foreground
              fontFamily: root.fontFamily
            }

            Text {
              visible: st.sortedDevices.length === 0
              width: parent.width
              text: strings.t("empty")
              textFormat: Text.PlainText
              color: root.dim
              font.family: root.fontFamily
              font.pixelSize: Style.font.body
              horizontalAlignment: Text.AlignHCenter
            }

            Repeater {
              model: st.idleDevices
              DeviceRow {
                required property var modelData
                width: parent.width
                device: modelData
              }
            }
          }

          Text {
            visible: st.lastUpdatedMs > 0
            width: parent.width
            text: strings.t("updated").arg(root.clockTime(st.lastUpdatedMs))
            textFormat: Text.PlainText
            color: root.dim
            font.family: root.fontFamily
            font.pixelSize: Style.font.caption
            horizontalAlignment: Text.AlignHCenter
          }
        }
      }
    }
  }

  // A running appliance: name, phase and big countdown, then a progress bar
  // and the clock time it should finish.
  component ActiveRow: Column {
    id: activeRow
    property var device: null
    readonly property var minutesLeft: device ? Model.remainingMinutes(device, st.nowMs) : null
    readonly property var finish: device ? Model.finishMs(device, st.nowMs) : null
    readonly property bool paused: !!device && device.state === "paused"
    spacing: Style.space(6)

    RowLayout {
      width: parent.width
      spacing: Style.space(10)

      Text {
        text: activeRow.device ? activeRow.device.glyph : ""
        textFormat: Text.PlainText
        color: root.foreground
        font.family: root.fontFamily
        font.pixelSize: Style.font.display
        Layout.alignment: Qt.AlignVCenter
      }

      ColumnLayout {
        Layout.fillWidth: true
        spacing: Style.space(1)

        Text {
          Layout.fillWidth: true
          text: activeRow.device ? activeRow.device.label : ""
          textFormat: Text.PlainText
          color: root.foreground
          font.family: root.fontFamily
          font.pixelSize: Style.font.title
          font.bold: true
          elide: Text.ElideRight
        }

        Text {
          Layout.fillWidth: true
          text: activeRow.device
            ? (activeRow.paused ? root.stateText(activeRow.device) : root.jobText(activeRow.device)).toUpperCase()
            : ""
          textFormat: Text.PlainText
          color: activeRow.paused ? root.urgent : root.dim
          font.family: root.fontFamily
          font.pixelSize: Style.font.caption
          font.bold: true
          font.letterSpacing: 1.2
          elide: Text.ElideRight
        }
      }

      Text {
        text: activeRow.minutesLeft !== null ? root.duration(activeRow.minutesLeft) : "—"
        textFormat: Text.PlainText
        color: root.foreground
        font.family: root.fontFamily
        font.pixelSize: Style.font.heading
        font.bold: true
        Layout.alignment: Qt.AlignVCenter
      }
    }

    Item {
      visible: !!activeRow.device && activeRow.device.progress !== null
      width: parent.width
      implicitHeight: Style.space(6)

      Rectangle {
        id: track
        anchors.fill: parent
        radius: height / 2
        color: Qt.rgba(root.foreground.r, root.foreground.g, root.foreground.b, 0.12)
      }

      Rectangle {
        anchors.left: track.left
        anchors.verticalCenter: track.verticalCenter
        height: track.height
        radius: track.radius
        color: activeRow.paused ? root.dim : root.foreground
        width: Math.max(track.height, track.width * ((activeRow.device && activeRow.device.progress) || 0) / 100)
        Behavior on width { NumberAnimation { duration: Style.duration(320); easing.type: Easing.OutCubic } }
      }
    }

    Row {
      width: parent.width

      Text {
        width: parent.width / 2
        text: activeRow.finish ? strings.t("finishesAt").arg(root.clockTime(activeRow.finish)) : ""
        textFormat: Text.PlainText
        color: root.dim
        font.family: root.fontFamily
        font.pixelSize: Style.font.caption
        elide: Text.ElideRight
      }

      Text {
        width: parent.width / 2
        text: activeRow.device && activeRow.device.progress !== null
          ? Commons.I18n.formatNumber(activeRow.device.progress) + "%" : ""
        textFormat: Text.PlainText
        color: root.dim
        font.family: root.fontFamily
        font.pixelSize: Style.font.caption
        horizontalAlignment: Text.AlignRight
      }
    }
  }

  // An idle device: glyph, name, and its state or temperatures on the right.
  component DeviceRow: RowLayout {
    id: deviceRow
    property var device: null
    spacing: Style.space(10)
    opacity: !!device && !device.online ? 0.5 : 1.0

    Text {
      text: deviceRow.device ? deviceRow.device.glyph : ""
      textFormat: Text.PlainText
      color: root.foreground
      font.family: root.fontFamily
      font.pixelSize: Style.font.iconLarge
      Layout.alignment: Qt.AlignVCenter
      Layout.preferredWidth: Style.font.iconLarge * 1.4
    }

    ColumnLayout {
      Layout.fillWidth: true
      spacing: Style.space(1)

      Text {
        Layout.fillWidth: true
        text: deviceRow.device ? deviceRow.device.label : ""
        textFormat: Text.PlainText
        color: root.foreground
        font.family: root.fontFamily
        font.pixelSize: Style.font.body
        elide: Text.ElideRight
      }

      Text {
        Layout.fillWidth: true
        visible: text !== ""
        text: deviceRow.device
          ? (deviceRow.device.doorOpen ? strings.t("doorOpen") : root.deviceDetail(deviceRow.device))
          : ""
        textFormat: Text.PlainText
        color: !!deviceRow.device && deviceRow.device.doorOpen ? root.urgent : root.dim
        font.family: root.fontFamily
        font.pixelSize: Style.font.caption
        elide: Text.ElideRight
      }
    }

    Text {
      text: deviceRow.device ? root.deviceValue(deviceRow.device) : ""
      textFormat: Text.PlainText
      color: root.foreground
      opacity: 0.75
      font.family: root.fontFamily
      font.pixelSize: Style.font.bodySmall
      Layout.alignment: Qt.AlignVCenter
    }
  }
}
