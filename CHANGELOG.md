# Changelog

All notable changes to `homebridge-christie-projector` are documented in this file.

## [1.0.15] - 2026-12-19

- **Socket Teardown Hardening:** Added a no-op `'error'` listener after `sock.removeAllListeners()` in `ChristieClient.disconnect()` so late socket errors during the 150ms `sock.end()` teardown window cannot crash the process.
- **Startup Power State Probe:** `ChristieClient.start()` now queries `(PWR?)` once at startup (after accessory listeners are attached in `ChristieProjectorPlatform.discoverDevices()`) so HomeKit immediately reflects a projector that is already powered on after a Homebridge restart.

## [1.0.14] - 2026-12-13

- **Homebridge Verified Readiness:** Added an early `config` null/object guard in `ChristieProjectorPlatform` constructor, aligned `README.md` / `config.schema.json` / `MAINTAINING.md` documentation, and expanded CI testing to Node `22`, `24`, and `26`.

## [1.0.13] - 2026-12-09

- **Reliable macOS / Multi-Homed Wake-on-LAN:** Upgraded `sendWakeOnLan()` with `resolveWolTargets()` and `computeIpv4BroadcastAddress()` to send a 3-round magic packet burst across ports `9` and `7` bound to each active IPv4 interface's directed subnet broadcast address (plus limited-broadcast fallbacks).
- **Graceful Socket Teardown:** Updated `disconnect()` to flush writable sockets with `sock.end()` and an `.unref()`'d 150ms force-destroy timer instead of immediately resetting active connections.

## [1.0.12] - 2026-12-08

- Added `CHANGELOG.md` and automated GitHub Release notes creation/updates in `.github/workflows/bump-version.yml` so Homebridge UI displays release notes for every version.

## [1.0.11] - 2026-12-08

- **Node.js 26.14 & Homebridge 2.5.1 Support:** Updated `engines` (`node: ^22.12.0 || ^24.0.0 || ^26.0.0`, `homebridge: ^1.8.0 || ^2.0.0`), added `"supports-hap"` keyword, and upgraded devDependencies (`@types/node@^26.6.11`, `homebridge@^2.5.1`, `typescript@^6.0.3`) with `ES2024` / `NodeNext`.
- Converted `'homebridge'` imports to `import type` so zero runtime `require('homebridge')` calls are emitted against ESM-only Homebridge 2.x.
- Added Homebridge 2.5+ `api.isHapEnabled()` guard in `discoverDevices()` and Node 26 / Homebridge 2.5.1 compatibility tests in `test-christie.mjs`.

## [1.0.10] - 2026-11-24

- Fixed cooldown handling during power OFF and deferred power ON until cooldown finishes.

## [1.0.9] - 2026-11-23

- Removed custom schema layout, enabled `fixArrays` / `strictValidation`, and fixed Draft-4 required fields in `config.schema.json`.

## [1.0.8] - 2026-11-23

- Sent standalone power-on command with stale-socket reset, retry, and clear logging.
