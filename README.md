<h1 align="center">Homebridge Xiaomi 1C Vacuum</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/homebridge-1c-matter"><img src="https://img.shields.io/npm/v/homebridge-1c-matter.svg" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%5E22%20%7C%7C%20%5E24-339933.svg" alt="Node.js"></a>
  <a href="https://homebridge.io/"><img src="https://img.shields.io/badge/homebridge-2.x-purple.svg" alt="Homebridge"></a>
  <a href="https://csa-iot.org/all-solutions/matter/"><img src="https://img.shields.io/badge/Matter-robot%20vacuum-0f7fff.svg" alt="Matter"></a>
  <a href="#network-notes"><img src="https://img.shields.io/badge/control-local%20LAN-success.svg" alt="Local LAN"></a>
  <a href="https://github.com/johnwatso/homebridge-xiaomi-1c-vacuum/issues"><img src="https://img.shields.io/github/issues/johnwatso/homebridge-xiaomi-1c-vacuum.svg" alt="GitHub issues"></a>
</p>

<p align="center">
  <img src="assets/homebridge-1c-matter.png" alt="Homebridge 1C Matter" width="320">
</p>

Matter-native Homebridge 2.0 plugin for Xiaomi Mi Robot Vacuum-Mop 1C using Local LAN control.

Published on npm as [`homebridge-1c-matter`](https://www.npmjs.com/package/homebridge-1c-matter).

## About
Homebridge Xiaomi 1C Vacuum brings the Xiaomi Mi Robot Vacuum-Mop 1C (`dreame.vacuum.mc1808`) into Apple Home as a native Matter robotic vacuum. It talks directly to the vacuum over your local network using Xiaomi's miIO/MIoT protocol, so day-to-day controls do not depend on Xiaomi Cloud.

I built and maintain this plugin around my own Xiaomi Mi Robot Vacuum-Mop 1C, so it intentionally focuses on making that specific model work well in Apple Home.

The plugin focuses on the controls that make sense in Apple Home: start, pause, resume, return to dock, suction mode, battery, charging state, fault status, consumable status, Siri, scenes, and automations. Your existing Xiaomi map, no-go zones, and saved cleaning rules remain managed by the Mi Home app and are respected by the vacuum during normal whole-home cleans.

## Supported Models
This plugin is built and tested for the Xiaomi Mi Robot Vacuum-Mop 1C.

Known identifiers for the supported model:

- Xiaomi Mi Robot Vacuum-Mop 1C
- Xiaomi model `STYTJ01ZHM`
- Dreame/MIoT model `dreame.vacuum.mc1808`
- Hardware model `1C Vacuum (MC1808)`

Other Xiaomi, Mi, Dreame, or Roborock vacuums may work but they are untested, I personally own the 1C (STYTJ01ZHM) and have built this plugin for that exact model. If you would like more vacuums added, please let me know though keep in mind I wouldn't be able to test them.

## Features
- **Native HomeKit Vacuum Support:** Appears as a native vacuum in the Home app (iOS 18+ / Homebridge 2.0+).
- **Local Control:** Bypasses Xiaomi Cloud for instant response and better privacy.
- **Cleaning Controls:** Start cleaning, pause, resume, and return to dock.
- **Suction Modes:** Quiet, Default, Medium, and Strong cleaning modes.
- **Status Updates:** Reports idle, cleaning, paused, error, and returning-to-dock states.
- **Fault Labels:** Logs common vacuum fault codes with readable descriptions.
- **Find Vacuum:** Apple Home identify requests and the local check command can trigger the vacuum's locate prompt.
- **Consumable Status:** Logs main brush, side brush, and filter life when status changes.
- **Consumable Resets:** Local helper can reset main brush, side brush, and filter counters after replacement.
- **Power Status:** Reports battery percentage and charging/docked state.
- **Apple Home Automations:** Works with Siri, scenes, and Apple Home automations through Matter.
- **Local Connectivity Check:** Includes a command-line check to verify local IP, token, and device ID access before pairing.

## Installation
Install from npm: [homebridge-1c-matter](https://www.npmjs.com/package/homebridge-1c-matter)

1. Install Homebridge 2.0 or later.
2. Search for `homebridge-1c-matter` and install.
3. Obtain your vacuum's **IP Address** and **32-character Token**.

## Configuration
Add the following to your Homebridge `config.json`:

```json
{
  "platform": "OneCMatter",
  "name": "OneCMatter",
  "ip": "10.11.3.248",
  "token": "YOUR_32_CHARACTER_TOKEN",
  "deviceId": "YOUR_DEVICE_ID",
  "pollInterval": 30,
  "connectAttempts": 5
}
```

### How to get your Token
You can use the **[Xiaomi-Cloud-Tokens-Extractor](https://github.com/PiotrMachowski/Xiaomi-Cloud-Tokens-Extractor)** to easily get the IP, Token, and Device ID for all your Xiaomi devices.

## Network Notes
This plugin talks directly to the vacuum over the local Xiaomi miIO protocol on UDP port `54321`.

If Homebridge and the vacuum are on the same VLAN/subnet, no special network rules should normally be required.

If they are on different VLANs or subnets, basic ping may work while miIO still times out. Allow the Homebridge host to reach the vacuum on UDP `54321`. Some Xiaomi vacuums only respond reliably when the request appears to come from their own subnet; if a normal allow rule is not enough, add a tightly scoped source NAT/masquerade rule for this traffic.

| Setting | Value |
| :--- | :--- |
| Source | Homebridge host IP |
| Destination | Vacuum IP |
| Protocol | UDP |
| Destination Port | `54321` |
| Action | Allow |
| If cross-subnet miIO still times out | Add source NAT/masquerade for this same source, destination, protocol, and port |

You can test local connectivity outside Homebridge with:

```bash
XIAOMI_TOKEN=<token> npm run check:local -- <vacuum-ip> <device-id>
# or pass the token as an argument:
npm run check:local -- <vacuum-ip> <token> <device-id>
```

Using `XIAOMI_TOKEN` avoids storing the token in shell history or process arguments. Add `--raw` to print the raw MIoT response instead of the human-readable summary.

To trigger the vacuum's locate prompt:

```bash
npm run check:local -- <vacuum-ip> <token> <device-id> --find
```

After replacing a consumable, reset its counter with:

```bash
npm run check:local -- <vacuum-ip> <token> <device-id> --reset main-brush
npm run check:local -- <vacuum-ip> <token> <device-id> --reset filter
npm run check:local -- <vacuum-ip> <token> <device-id> --reset side-brush
```

## Pairing
Once Homebridge starts, check the logs for the **Matter QR Code**. Scan this code with your Home app to add the vacuum.

## Mi Home Remote Control and Siri
If you use Mi Home's manual remote control to move the vacuum away from its dock—for example, to retrieve it from under furniture—Homebridge refreshes the core operational state every five seconds. On version 1.1.6 or later, Siri should then be able to send the vacuum back to its dock normally.

If Apple Home still shows an old state, wait a few seconds after moving the vacuum before asking Siri. For a dedicated Home tile, enable **Show Return to Dock Switch** (`enableReturnToDockSwitch`) and restart the plugin. The tile is a Matter outlet named **Return to Dock** on the Homebridge Matter bridge. If you paired only the vacuum, also pair that bridge with Home. Turn the tile on to send the vacuum home. It switches itself off after the command succeeds and can be used in scenes and automations.

## Vacuum & Mop modes
Enable **Enable Vacuum & Mop Modes** (`enableMopModes`) if you use the 1C mop attachment. This exposes **Vacuum & Mop (Low / Medium / High)** clean modes in Apple Home alongside the standard vacuum suction levels, controlling both suction and water flow (`siid 18, piid 20`).

## Room cleaning
Enable **Room Cleaning (Experimental)** and configure the room IDs from the vacuum’s saved map (plus an optional **Map Name**, **Room Type**, and **Floor Number**—room types are auto-detected from names like Kitchen, Bedroom, or Hallway when left unset). Select the rooms in your Matter controller, then press Start. You can edit the selection before starting. Clear it to return to whole-home cleaning. Room runs use the configured room suction and repeat count (or the active Apple Home clean mode if just selected).

## Support
If you run into setup problems, local miIO timeouts, Homebridge/Matter pairing issues, or model-specific quirks, please open a [GitHub issue](https://github.com/johnwatso/homebridge-xiaomi-1c-vacuum/issues).

Use the **Bug report** form for a reproducible problem and the **Feature request** form to share a useful workflow or missing control. Please never include your Xiaomi token in an issue.

When reporting an issue, include your vacuum model, Homebridge version, Node.js version, network layout, and the output of:

```bash
npm run check:local -- <vacuum-ip> <token> <device-id> --raw
```

## License
MIT
