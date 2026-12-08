---
name: home-assistant-device-control
description: Read before turning Home Assistant devices on or off or changing their settings, and before telling the user whether a command worked.
---

# Confirming a device command

Home Assistant answers `action_done` when it accepts a command. The device reports its new state afterwards: usually within a few seconds, and longer for cloud-connected devices. A state read straight after the command can still show the old state.

1. Treat `action_done` with the device listed under `success` as accepted, not yet confirmed.
2. Wait about 5 seconds, then read the device's state.
3. If it still shows the old state, wait another 10 seconds and read it again.
4. Say the command didn't take effect only when that later read still shows the old state, and say how long you waited. Otherwise report the new state.
