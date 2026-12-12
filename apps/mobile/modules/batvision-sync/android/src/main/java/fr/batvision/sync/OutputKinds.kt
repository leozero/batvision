package fr.batvision.sync

import android.media.AudioDeviceInfo

/** Which of Android's outputs the player offers, and how one is known (D126). */
object OutputKinds {
  /** The outputs worth offering for a video, by kind; null for the rest (earpiece, calls…). */
  fun kindOf(type: Int): String? =
    when (type) {
      AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "speaker"
      AudioDeviceInfo.TYPE_WIRED_HEADSET,
      AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
      AudioDeviceInfo.TYPE_LINE_ANALOG,
      AudioDeviceInfo.TYPE_LINE_DIGITAL,
      AudioDeviceInfo.TYPE_AUX_LINE -> "wired"
      AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
      AudioDeviceInfo.TYPE_BLE_HEADSET,
      AudioDeviceInfo.TYPE_BLE_SPEAKER,
      AudioDeviceInfo.TYPE_BLE_BROADCAST -> "bluetooth"
      AudioDeviceInfo.TYPE_USB_HEADSET,
      AudioDeviceInfo.TYPE_USB_DEVICE,
      AudioDeviceInfo.TYPE_USB_ACCESSORY -> "usb"
      AudioDeviceInfo.TYPE_HDMI,
      AudioDeviceInfo.TYPE_HDMI_ARC,
      AudioDeviceInfo.TYPE_HDMI_EARC -> "hdmi"
      AudioDeviceInfo.TYPE_DOCK,
      AudioDeviceInfo.TYPE_DOCK_ANALOG -> "dock"
      else -> null
    }

  /** The same output keeps its id across reconnections (Android's own id changes). */
  fun keyOf(kind: String, name: String): String = "$kind:$name"
}
