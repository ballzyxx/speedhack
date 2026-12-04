# Speedster — Changelog

> Renamed from Speedhack to Speedster on 2026-12-02. GitHub: ballzyxx/speedster. Chat command: `/8 spd` (alias `/8 speedster`).

## 2.78 (2026-12-04)

### Added
- **No fall damage**, on by default. Real falls from the client (`C_PLAYER_LOCATION` type 2 and type 10) are not sent to the server, whether the boost is on or off.
  - This is the same thing proxy-menu and Teleport do, so speedster no longer needs either of them.
  - Fake falls sent by other mods (the drop-HP trick) still go through.
  - Turn it off with `/8 spd nofall off` (or `/8 spd nofall` to flip it), or with the "No fall damage" switch in the GUI. `/8 spd s` shows `nofall=`.
- Settings version 13 adds `noFallDamage: true` to existing configs.

## 2.77 (2026-12-04)

### Changed
- speedster now keeps its own boosted runs from the server. Before, this only happened because the "no fall damage" hooks in proxy-menu and Teleport drop every type-2 packet.
  - A new hook at order 50 drops exactly the packet speedster just rewrote to type 2. It's matched by position, so a real stop or a real fall is never dropped.
  - While proxy-menu or Teleport is installed, they still drop the runs first, as a second layer.
  - Other mods at order 0 still see your runs before they're dropped.

## 2.76 (2026-12-04)

### Fixed
- Mobs and NPCs now show up while you run boosted with the `C_PLAYER_LOCATION` tick on.
  - The rewritten type-2 runs are dropped by the "no fall damage" hooks in proxy-menu and Teleport, so the server only learned where you were when you stopped or used a skill.
  - speedster now sends your real position as one stop packet every 2.5 s while the ground rewrite is active.
  - Real stops that come sooner than that are held back and sent the same way.
  - The server's speed check throws away positions that far apart. 1.5, 2 and 2.1 s were tested and got kicked.
- After a reload, the first position pulse waits 2.5 s.

## 2.75 (2026-12-04)

### Changed
- The flying step cap never goes above 700/s. Before, steering, hovering, landing, and taking off again could raise the learned cruise speed past the server's 750/s flying limit and get you kicked. Boost-only flying is unchanged.
- Auto-update is off. The GitHub repo is private now, so Toolbox can't download from it.

## 2.74 (2026-12-02)

### Changed
- With the `C_PLAYER_FLYING_LOCATION` tick on, every flying packet is sent as type 4 (boost) instead of type 7. The step cap is unchanged. A saved tick from 2.73 or earlier stays on.

## 2.73 (2026-12-02)

### Changed
- With the `C_PLAYER_LOCATION` tick on, blocked jump (6), swim (8), and fall-after-jump (10) are also sent as type 2, along with run, walk, and jump. Still only while walk or run is boosted.

## 2.72 (2026-12-02)

### Fixed
- The AHK hotkey only works while the TERA window is in front. Before, the default `-` toggled speed while typing in any program.
- Unloading the mod (closing or reloading Toolbox) no longer sends 1.0x speed packets when speedster is off.

### Removed
- `settings_structure.js`. Toolbox never read it.

## 2.71 (2026-12-02)

### Changed
- With the `C_PLAYER_FLYING_LOCATION` tick on, every flying type is sent as type 7 again, as in 2.69 and earlier. The step cap is unchanged.

### Fixed
- The GUI and `/8 spd s` say every flying type becomes type 7.

## 2.70 (2026-12-02)

### Changed
- With the `C_PLAYER_FLYING_LOCATION` tick on, only hover (0), forward (2), backward (3), and boost (4) are sent as type 7. Take off (5), ascend (6), descend (7), land (8), and type 1 keep their real type. The step cap is unchanged.

### Fixed
- The GUI and `/8 spd s` describe the ticks correctly: the ground tick applies only while speedster is on, the flying tick whenever it is ticked.

## 2.69 (2026-12-02)

### Changed
- `C_PLAYER_FLYING_LOCATION` handling is back to 2.67 exactly: the same type 7 rewrite, cruise step cap, and landing as before. The 2.68 flying changes are removed, including the landing catch-up and the `fly:` line in `/8 spd s`.
- The 2.68 ground packet changes and settings cleanup stay.

## 2.68 (2026-12-02)

### Fixed
- `C_PLAYER_LOCATION` and `C_PLAYER_FLYING_LOCATION` rewrites only run while speedster is on. The ground rewrite also needs walk or run above 1.0x. Before, a ticked box rewrote every packet even when the mod was off or suspended in combat.
- Flying no longer ends in one big jump at landing. The mod tracks your real position apart from the one it reports. Normal flight closes the gap at 1.25x cruise. A landing with a gap left holds ground packets for up to 3s while catch-up flying steps go out every 50ms, then sends the newest one. A skill sends the held packet first. Taking off again, a teleport, or a relog cancels it.
- Learned cruise speed no longer creeps up after a boost. It is measured from your real positions, not the shortened ones.
- Slow flying packets are no longer cut down. The step allowance uses the real time between packets (16ms–3s) instead of a 250ms limit.
- Only boost (type 4) gets the hard cruise cap. Other flying packets may report up to 1.25x cruise, as the comment always said.
- Swimming (type 8) keeps its real type instead of being sent as falling.

### Added
- `/8 spd s` prints a `fly:` line with the rewrite state, learned cruise speed, and current gap.

### Removed
- Hide-jump code, fly modes 1–4, `jumpLocType`, and the old step-cap helpers. Their settings are removed from `config.json` on load.

## 2.67 (2026-12-02)

### Fixed
- Settings survive a `settingsVersion` bump. The migrator read Toolbox's arguments in the wrong order, so every bump reset `config.json` to defaults.
- GUI saves send only the setting you changed. Every click used to restart the AHK watcher (which could leave a held hotkey stuck on), re-send stats, and write back values changed by chat commands.
- The multiplier box takes decimals. A half-typed `3.` used to drop speed to 1.0x, then the next digit jumped to 10x. Dragging the slider sends at most ~10 updates a second and saves once.
- On/off no longer repaints old MP, class resource, drain, flight energy, combat status, or alive flag. Only HP was kept current before.
- A replaced AHK watcher can no longer orphan the new one. A hold that is down when the watcher stops is released.
- Changing the indicator id removes the old buff icon first. The GUI "Show buff icon" switch applies right away.
- `spd reset` puts speed back to 1.0x before it resets, and keeps the live stat cache so on/off still works.
- Closing and quickly reopening the GUI no longer loses track of the new window.
- The GUI only acts on messages from its own window, so two game clients no longer control each other.
- GUI presets come from `config.json`.

### Added
- Window hotkey setting: GUI row, Toolbox setting `uiHotkey`, and `/8 spd uihotkey <key|off>`. Default stays Ctrl+Shift+S. Blank turns the system-wide shortcut off. It no longer takes a key another mod registered.

### Removed
- Unused fly-inject code and its hooks on skill, `S_ACTION_STAGE`, and `S_ACTION_END` packets.

## 2.66 (2026-11-24)

### Changed
- With the `C_PLAYER_LOCATION` tick off, jump sends the original type. With the tick on, jump stays type 2. The arc is kept either way.

## 2.65 (2026-11-24)

### Changed
- Per-type overrides are walk and run only. This client has no mount or swim speed field, so those rows are gone. Run speed is also the ground mount speed.
- Chat no longer prints the repeating loc, jump, and fly type lines. Turning speedster on or off still says ON or OFF.

## 2.64 (2026-11-24)

### Changed
- GUI no longer has Modes 1–4 or the type lists. It shows two locked rows: `C_PLAYER_LOCATION` type **2** (fall) and `C_PLAYER_FLYING_LOCATION` type **7** (descend).
- Run, walk, and jump stay on ground type **2**. The jump arc is kept. Real fly stays on flying type **7**.
- `C_PLAYER_LOCATION` type **2** (fall) is a tick, on by default. Untick sends the original client type. Jump stays type 2 either way.
- The multiplier starts at **1.0**. A change in the GUI is written to `config.json`, so a Toolbox restart keeps it.
- `C_PLAYER_FLYING_LOCATION` starts unticked. Tick it to rewrite real fly to type **7**. That choice is saved too.
- Entering a character no longer turns the master switch off or rewrites the saved settings.

## 2.63 (2026-09-14)

### Changed
- Module identity is `speedster`. Chat command is `/8 spd` (alias `speedster`). GUI hotkey is Ctrl+Shift+S.
- Ground loc test is type **2** (fall) only. At 3.0x, types **0, 1, 3, 4, 5, 6, 7, 8** all kick. Fly modes still reset on login.
- Run/walk stay type **2**. Jump is separate: **hide** (floor as type 2), real type 5, or its own type (`/8 spd jumptype`).
- Real mount-fly keeps type 2 on the ground. `C_PLAYER_FLYING_LOCATION` is rewritten to flying type **7** (Mode 4 air rule) without turning Modes 1–4 on.

### Added
- **Ground loc types** — rewrite `C_PLAYER_LOCATION.type` and keep the packet as a ground loc. Fly modes 1–4 were flying packets; this path was never tried.
- GUI dropdown and `/8 spd loctype <0..8|off>`. Off = real type. Exclusive with fly modes. Run/walk/jump (0 / 1 / 5 / 8) are rewritten; stop stays real.
- GUI jump dropdown and `/8 spd jumptype <0..8|off|hide>`. Hide flattens the jump arc onto the floor as type 2.

---
## 2.62 (2026-09-12)

### Changed
- Ground mount steps are capped to the last on-foot cruise speed (same idea as air boost). Mode 4 at 3.0x on a mount no longer trips the 10s average.

---
## 2.61 (2026-09-12)

### Added
- **Mode 4** — foot/ground type **7**, mount and fly type **7**. 3.0x on foot stayed connected; type 8 at 3.0x kicked.

---
## 2.60 (2026-09-12)

### Added
- Exclusive **Mode 1 / 2 / 3** ticks (one at a time, off by default).
- Mode 1 foot type **1**, Mode 2 foot type **8**, Mode 3 foot type **3**. Mount and real fly stay type **7** on all three.

### Changed
- Air boost no longer sends the real boost step. It stays type 7 and is capped to the last cruise-fly speed so the 10s average does not kick.

---
## 2.59 (2026-09-12)

### Added
- **Flying-loc mode** — opt-in GUI tick / `/8 spd flytest`. Off = normal ground packets.
- Foot run uses fly type **1** (needs more testing). Ground mount and real fly use type **7**.
- Stop / skill sends a real ground plant so you stay on the floor.
- `/8 spd rl` reloads the module in-game so type/code edits apply without leaving the world. `/8 spd reloadcfg` only rereads settings.

---
## 2.58 (2026-09-08)

### Fixed
- Live HP tracking uses the same bigint/number-safe id compare as movement, so a toggle no longer stamps a stale bar.
- Enable then disable before the first STAT packet now applies off, not the queued on.
- `S_EXIT` kick reports are no longer overwritten by a later `leave_game` logout.
- `spd reload` re-arms the AHK hotkey after rereading `config.json`.

---
## 2.57 (2026-09-08)

### Fixed
- Blank hotkey stays off. It is no longer forced back to `-` on load.
- `spd reset` re-arms the default `-` hotkey instead of leaving AHK stopped.
- Combat auto-disable hides the buff icon while speed is suspended, and shows it again when combat ends.
- AHK restart no longer busy-waits the proxy for 80ms (uses a timer instead).
- Leftover `gatherSpeed` config key is stripped. Gathering is still not multiplied.
- If `S_USER_MOVETYPE` is missing or arrives before gameId, locomotion is seeded from the live STAT block so on/off still refreshes walk/run.

---
## 2.56 (2026-08-31)

### Added
- **Current-server auto-detect** — reads the live Toolbox connection (server-list name, planet id, IP). The GUI pill and `/8 spd s` show Asura, Agaia, or your private world. Planet id 2800 is not treated as Agaia.

### Removed
- **Safe movement** — no location forge, no `ServerConfig.xml` reader, no `spd safe` commands. Positions go to the server as the client sent them. Use this on a World with the speed checker off.

---
## 2.55 (2026-08-31)

### Added
- **ServerConfig auto-detect** — `safeMode auto` reads the running server's `ServerConfig.xml` (local process, mapped drives, UNC shares) and only forges when `SpeedHack` / `SpeedHackAlt` is actually on.
- **Remote servers you own** — `spd safe declare on|off` records a host when the config file is unreachable. Learned profiles remember a kick or a long clean run.
- **Channel / spawn guards** — zone changes no longer treat spawn teleports as speed corrections.

### Changed
- Skill packets stay unmodified. Position snap-backs are blocked at `S_INSTANT_MOVE` instead of rewriting skill loc/dest.
- Skill-cancel suppression only applies for 1s after a real position correction, so normal skill ends and "cannot use" replies still arrive.

### Fixed
- Login no longer blocks the proxy on a process probe / disk scan.
- Dead `forgeBurstMs` / `forgeQuietMs` knobs removed.

---
## 2.54 (2026-08-25)

### Fixed
- **Auto-update** — Toolbox now pulls from GitHub `main`, so later versions download on Toolbox start.

## 2.53 (2026-08-24)

### Changed
- Asura locations back to 1.0x wall-clock. 2.52 proved packet-time stretch does not matter: a 2.0x run with no hit and no fakes still kicked (`68` units in `206` ms). Hits snap only under 80. Agaia is unchanged.

---
## 2.52 (2026-08-24)

### Changed
- Asura: still 2.0x locations with packet time stretched to 1.0x, but no fake trail and no hit snap. 2.51 kicked on a mob hit (`lastSkillGap=28.6`, 5 same-tick fakes). Agaia is unchanged.

---
## 2.51 (2026-08-24)

### Changed
- Asura: 2.0x locations with packet time stretched to 1.0x. A teleport-sized gap is filled with fake 70-unit steps, then movement/hits continue. Agaia is unchanged.

---
## 2.50 (2026-08-24)

### Changed
- Asura back to 1.0x locations. 1.35x running kicked (allow=259). No extra catch-up packets. Hit snap still skipped over 80. Agaia is unchanged.

---
## 2.49 (2026-08-24)

### Fixed
- Asura NPC wait: catch-up now starts when you actually stop moving, not only on a type-7 stop packet. Walking into an NPC often never sent that packet so Asura stayed behind.

---
## 2.48 (2026-08-24)

### Changed
- Asura movement no longer teleports. Screen stays 2.0x. Locations are 1.35x (under the 1.5 check). After you stop, small legal steps walk Asura to you. Hit snap still only under 80. Agaia is unchanged.

---
## 2.47 (2026-08-24)

### Changed
- Asura hit snap only if the gap is under 80. A 402 snap after a long 2.0x run was the last kick. Hits in a fight still instant. Agaia is unchanged.

---
## 2.46 (2026-08-24)

### Changed
- Restored the exact Asura 1.0x clamp from 2.42 after 2.45 still kicked (idle injector + hit snap). Hits stay instant. Agaia is unchanged.

---
## 2.45 (2026-08-24)

### Changed
- Reverted Asura locations to 1.0x after a foot 2.0x run kicked (allow=340, no teleport). Hits stay instant. Agaia is unchanged.

---
## 2.44 (2026-08-24)

### Changed
- Asura: send 2.0x locations (under stock SpeedHack avg 450). dest is pinned. Instant hits still snap if a gap remains. Mount 2.0x is capped at 430 because that is over 450. Agaia is unchanged.

---
## 2.42 (2026-08-24)

### Removed
- Gathering speed. Node time is server-side and cannot be sped up from Toolbox.

---
## 2.41 (2026-08-24)

### Fixed
- Stopped sending an early gather cancel. That was the "Gathering interrupted" message. The bar can still be fast. The node finishes on the server timer so you get the items.

---
## 2.40 (2026-08-24)

### Fixed
- Gather 10x was only the progress bar. The character stayed in the gather animation until the server timer. Speedster now also speeds the gather action and sends pick-end at the fast time so the node actually finishes.

---
## 2.39 (2026-08-24)

### Added
- Gathering uses the speedster multiplier (2.0x = half node time). Override with `/8 spd gather <n|off>` or the Gather speed toggle in the GUI. Same on Agaia and Asura. Speedster off = normal gather time.

---
## 2.38 (2026-08-24)

### Fixed
- Landing from Fly Forever while still mounted now puts speedster 2.0x back on. You do not need to dismount. Fly speed in the air is unchanged. Agaia and Asura both get this.

---
## 2.37 (2026-08-24)

### Changed
- Reverted the Asura faster NPC catch-up after a late kick. Clamp is legal 1.0x again. Agaia is unchanged.

---
## 2.36 (2026-08-24)

### Changed
- Asura NPC wait is shorter after you stop: one small 80-unit catch-up, then 1.5x walk-up. Running stays legal 1.0x so it does not send the 2.0x that kicked. Agaia is unchanged.

---
## 2.35 (2026-08-24)

### Changed
- Reverted the Asura no-delay test after it kicked. Auto on Asura clamps again. Agaia is unchanged.

---
## 2.34 (2026-08-24)

### Changed
- Asura-only no-delay test: auto no longer clamps locations, so NPC/hits match 2.0x. Agaia is unchanged. `/8 spd safe on` puts the clamp back.

---
## 2.33 (2026-08-24)

### Changed
- GUI shows the server you are on (Asura / Agaia) and whether the clamp is active.
- Safe movement keeps Auto on both servers; the GUI now shows the live ON/OFF so Agaia does not look like Asura clamp is on.

---
## 2.32 (2026-08-24)

### Changed
- Auto server split: Asura keeps 2.0x + instant-hit catch-up. Agaia gets raw 2.0x with no clamp and no catch-up.

---
## 2.31 (2026-08-24)

### Fixed
- On/off now applies walk/run immediately. The client was keeping the old locomotion until mount/dismount; toggle now refreshes that the same way remount does.

---
## 2.30 (2026-08-23)

### Fixed
- Removed the movement-match that dropped you to 1.0x. Instant hits are unchanged. 2.0x is back.

---
## 2.29 (2026-08-23)

### Fixed
- Instant hits are unchanged. A long 2.0x run was opening a ~1000-unit gap, then the swing jumped that far and Asura kicked. Movement now matches Asura if that gap starts to open, so the same instant hit is a small step.

---
## 2.28 (2026-08-23)

### Fixed
- Instant hits restored: the swing again tells Asura you are fully on the mob. The 90-unit cap is gone. Movement clamp is unchanged.

---
## 2.27 (2026-08-23)

### Fixed
- Removed the lead tug that flickered you back and forth. Swing catch-up stays capped at 90 so it is not a 1067-unit teleport.

---
## 2.26 (2026-08-23)

### Fixed
- Movement kick was a 1067-unit swing teleport. Catch-up is capped at 90, and the client is kept from getting more than ~100 ahead of Asura so hits stay instant without that jump.

---
## 2.25 (2026-08-23)

### Changed
- Instant hits again: the first swing tells Asura you are at the mob. The skill is not held or rewritten.
- Small self rubberbands are hidden so 2.0x is not yanked back to 1x. Run packets stay clamped.

---
## 2.24 (2026-08-23)

### Fixed
- Skills are no longer held or dropped. That is why casts felt broken after a 2.0x run. Movement is still clamped; spells go through as normal.

---
## 2.23 (2026-08-23)

### Fixed
- First location packet after a reload could go out unclamped (1372 units). That packet is now clamped from your real loc.
- Skill logic no longer injects extra move packets. Toolbox had also cleared the `-` hotkey and set safeMode to auto; both are restored.

---
## 2.22 (2026-08-23)

### Fixed
- The swing no longer teleports you onto the mob (that 489–700 unit jump was the movement kick). The hit is held and Asura is walked there at real runSpeed, then the skill is sent.
- If the walk-in takes more than 4s, the held swing is dropped instead of firing from the far 2.0x loc.

---
## 2.21 (2026-08-23)

### Fixed
- After a 2.0x run, the first swing tells Asura you are at the mob (forward only). The skill loc is not rewritten, so you should not snap back.

---
## 2.20 (2026-08-23)

### Fixed
- Casting a skill no longer rewrites the swing back to the server position. That was the snap-back. Skills are left alone again.

---
## 2.19 (2026-08-23)

### Fixed
- Hits were late again after the combat teleport was removed. A swing now takes at most an 80-unit legal step (the 278-unit snap is what kicked Asura), then walks the leftover gap at real runSpeed.

---
## 2.18 (2026-08-23)

### Fixed
- The combat catch-up was a 200+ unit teleport (`lastSkillGap` 278). Asura treats that as a speedhack. Skills keep their real hit loc; movement packets stay on the 1x path.

---
## 2.17 (2026-08-23)

### Fixed
- Attacks felt late on Asura because the server still had you a few steps behind the 2.0x client. Skill start now snaps that last gap, and skill-move packets are no longer clamped.

---
## 2.16 (2026-08-23)

### Fixed
- Asura lasted ~2 minutes then kicked because fast location packets still credited 50ms each and `dest` could stay 2x ahead. Movement is now a real wall-clock budget, and `dest` is pinned to the legal loc.

---
## 2.15 (2026-08-23)

### Fixed
- Asura clamp was using the boosted runSpeed after toggle replay, so the server still saw a 2x sprint. Clamp now uses only the real server speed from live `S_PLAYER_STAT_UPDATE`.

---
## 2.14 (2026-08-23)

### Fixed
- Enabling on Asura no longer freezes ground movement. Stop-updates and dropped location packets were blocking walk/run; mount still worked because it refreshes move state. Toggle now applies speed again, and foot movement keeps type 0/1.

---
## 2.13 (2026-08-23)

### Changed
- Asura forge now clamps every stop-update to real runSpeed. No 2.0x steps are sent to the server. Client still runs at 2.0x. Self rubberband (`S_INSTANT_MOVE`) is blocked.

---
## 2.12 (2026-08-23)

### Fixed
- Do not inject a big catch-up `C_PLAYER_LOCATION` after the quiet gap. That snap was still kicking Asura. Resume on the next real packet, clamped to legal distance.

---
## 2.11 (2026-08-23)

### Changed
- Asura location-forge: type-7 stop updates plus a short server-side quiet window so the leftover kick counter can decay. Client stays at 2.0x.
- Auto-update disabled so Toolbox cannot overwrite this local fix with GitHub 2.7.

---
## 2.7 (2026-08-23)

Version label set to 2.7.

---
## 2.2 (2026-08-23)

### Fixed
- Do not inject last session's `S_PLAYER_STAT_UPDATE` / move packets (or fake buffs) when the mod loads or when it turns itself off on login. That was dropping the client about a second after entering the world.

---

## 2.1 (2026-08-23)

### Changed
- First-install default multiplier is **1.0** (no speed boost until you raise it)

---

## 2.0 (2026-08-23)

Version label set to 2.0.

---

## 2.1 (2026-08-23)

GitHub username is now ballzyxx. Auto-update URLs follow that.

---

## 2.0 (2026-08-23)

Current release.

---

## 2.2 (2026-08-23)

### Fixed
- Auto-update now downloads from jsDelivr so GitHub's stale `/main/` cache cannot break the hash check

---

## 2.1 (2026-08-23)

### Fixed
- Auto-update hash mismatch on `module.json` (Windows line endings vs GitHub)

---

## 2.0 (2026-08-23)

Renumbered to 2.0.

---

## 1.2 (2026-08-23)

### Removed
- Speed ramp — multiplier applies instantly when you turn it on

### Added
- GUI remembers the last window position and size
- GUI can be resized

---

## 1.1 (2026-08-23)

### Changed
- No hotkey is bound on first install — set one in the GUI or with `spd hotkey <key>`

---

## 1.0 (2026-08-23)

### Added
- GUI (Ctrl+Shift+S / `spd ui`)
- Optional AHK v2 hotkey (toggle or hold); keyboard `-` also binds numpad minus if you choose that key
- Per-field walk / run / mount / swim overrides
- Instant reload: restores last speed after `toolbox reload speedster`
- Starts **off** when you join a character; turn on with your hotkey or `spd`
- Disconnect report written to `last-disconnect.json` (local only)
