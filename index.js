'use strict';

/*
 * speedhack
 * --------------------------------------------------------------------------
 * Server-believed move-speed multiplier for private-server testing.
 *
 * Hooks S_PLAYER_STAT_UPDATE (the packet that carries walk/run speed),
 * multiplies the speed fields by cfg.multiplier, and forwards it. On toggle
 * the cached STAT is replayed and an S_USER_MOVETYPE flip (gameId, w, type;
 * it carries no speed) makes the client rebuild locomotion from the new
 * numbers. Positions are sent as-is.
 *
 * Features:
 *   - Single global multiplier (1.0 .. 10.0)
 *   - Per-field speed overrides (walk/run)
 *   - AHK hotkey (toggle / hold)
 *   - Item-use trigger
 *   - Auto-disable in combat (opt-in)
 *   - Self-only buff icon indicator
 *   - GUI window (cfg.uiHotkey, default Ctrl+Shift+S)
 *   - Presets: walk / jog / sprint / dash / yeet
 *   - Auto-detects the live server (name / id / IP from the Toolbox connection)
 *
 * Commands (typed in /8 toolbox chat):
 *   spd                       → toggle on/off
 *   spd s                     → status line
 *   spd on | off              → explicit on/off
 *   spd mult <number>         → set multiplier (1..10)
 *   spd walk|run <n|off>  → per-field speed override
 *   spd preset <name>         → walk | jog | sprint | dash | yeet
 *   spd combat                → toggle auto-disable in combat
 *   spd ind [id]              → toggle indicator, or set abnormality id
 *   spd item <id>             → set trigger item id (0 disables)
 *   spd hotkey <key>          → set AHK hotkey ("" disables)
 *   spd hotkeymode toggle|hold
 *   spd reloadhk              → restart AHK watcher
 *   spd ui                    → open the GUI (also the window hotkey)
 *   spd uihotkey [accel|off]  → show / set the window hotkey (Electron accelerator)
 *   spd rl | reload           → reload this module (picks up index.js / GUI edits)
 *   spd reloadcfg             → re-read config.json only (does not load new code)
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

let electronMod = null;
try { electronMod = require('electron'); } catch (_) { /* unavailable in headless toolbox */ }

const MAX_MULTIPLIER = 10.0;
const MIN_MULTIPLIER = 1.0;
const INT16_MAX = 32767;

module.exports = function Speedhack(mod) {
    const cfg = mod.settings;

    // ----- runtime state -----
    let myGameId = 0n;
    let indicatorShownId = 0;    // abnormality id currently shown on the client (0 = none)
    let inCombat = false;
    let ahkProc = null;
    let hotkeyHeldOn = false;
    let lastHotkeyAt = 0;
    let uiWindow = null;
    let uiHotkeyRegistered = null;   // accelerator we registered, or null
    let persistTimer = null;
    // Cache of the last server-broadcast move-type values, so on disable we
    // can replay them at 1.0x and the server believes our base speed again.
    let lastMoveType = null;
    let lastStatUpdate = null;   // last real S_PLAYER_STAT_UPDATE (full block)
    let liveHp = null;           // latest real current HP (tracked separately)
    let liveMaxHp = null;        // latest real max HP
    // Other STAT fields that change through their own packets between STAT
    // updates (mp, stamina, drain, flightEnergy, status, alive). Cleared when
    // a real STAT arrives, since that is newer.
    let liveStat = {};
    // Disk cache is only for toolbox reload mid-session. Never inject those
    // packets until the server has sent a live stat/move packet on THIS
    // connection — a stale S_PLAYER_STAT_UPDATE (null fields, old HP, etc.)
    // crashes the client or drops the socket as soon as you enter the world.
    let statsFromThisConnection = false;
    let lastLocPacket = null;
    let mounted = false;
    let lastMountPacket = null;
    let flying = false;
    let lastClientFlyType = null;
    let lastRewrittenFlyType = null;
    let lastClientLocType = null;
    let lastRewrittenLocType = null;
    let lastLocMounted = null;
    let cruiseFlySpeed = 0;
    let flyReal = null;          // { loc, time } last flying position the client sent
    let flySent = null;          // { loc, time } last flying position the server got
    let injectingFly = false;
    let landing = null;          // landing catch-up in progress
    let landSpeedRestoreTimer = null;
    let applyingStatReplay = false;
    let replayRetryTimer = null;
    let replayRetryForce = undefined;
    let lastDisconnectReport = null;
    let locomotionRefreshPending = false;
    let ahkStartTimer = null;
    let ahkStartGen = 0;
    const diag = {
        lastReplayAt: 0,
        lastReplayErr: null,
        lastMovePacketAt: 0,
        lastStatPacketAt: 0,
        lastExit: null,
    };

    const log = (s) => mod.command.message(`[spd] ${s}`);
    const RUNTIME_CACHE_PATH = path.join(__dirname, 'runtime-cache.json');
    const FACTORY_RESET_FLAG = path.join(__dirname, '.factory-reset');
    const LOCAL_CACHE_FILES = [
        'runtime-cache.json',
        'last-disconnect.json',
        'server-profiles.json',
        path.join('ahk', 'hotkey.runtime.ahk'),
        path.join('ahk', 'hotkey.ipc'),
    ];

    function jsonReplacer(_k, v) {
        return typeof v === 'bigint' ? { __bi: v.toString() } : v;
    }
    function jsonReviver(_k, v) {
        return (v && typeof v === 'object' && v.__bi) ? BigInt(v.__bi) : v;
    }

    function grabGameId() {
        try {
            if (mod.game && mod.game.me && mod.game.me.gameId) {
                myGameId = mod.game.me.gameId;
                return true;
            }
        } catch (_) {}
        return false;
    }

    function sameId(a, b) {
        if (a == null || b == null || a === 0n || a === 0) return false;
        try { return BigInt(a) === BigInt(b); } catch (_) { return String(a) === String(b); }
    }

    function saveRuntimeCache() {
        try {
            fs.writeFileSync(RUNTIME_CACHE_PATH, JSON.stringify({
                gameId: myGameId,
                lastMoveType,
                lastStatUpdate,
                liveHp,
                liveMaxHp,
            }, jsonReplacer));
        } catch (_) {}
    }

    let cacheSaveTimer = null;
    function scheduleSaveRuntimeCache() {
        if (cacheSaveTimer) return;
        cacheSaveTimer = mod.setTimeout(() => {
            cacheSaveTimer = null;
            saveRuntimeCache();
        }, 250);
    }

    function loadRuntimeCache() {
        try {
            if (!fs.existsSync(RUNTIME_CACHE_PATH)) return false;
            const parsed = JSON.parse(fs.readFileSync(RUNTIME_CACHE_PATH, 'utf8'), jsonReviver);
            if (!parsed || typeof parsed !== 'object') return false;
            if (parsed.gameId && myGameId && myGameId !== 0n && !sameId(parsed.gameId, myGameId)) return false;
            if (parsed.gameId && (!myGameId || myGameId === 0n)) myGameId = parsed.gameId;
            if (parsed.lastMoveType) lastMoveType = parsed.lastMoveType;
            if (parsed.lastStatUpdate) lastStatUpdate = parsed.lastStatUpdate;
            if (parsed.liveHp != null) liveHp = parsed.liveHp;
            if (parsed.liveMaxHp != null) liveMaxHp = parsed.liveMaxHp;
            return !!(lastMoveType || lastStatUpdate);
        } catch (_) {
            return false;
        }
    }

    // Deletes the on-disk caches only. The in-memory STAT/move packets are
    // live data from this connection; dropping them mid-session would stop
    // on/off from working until the server sends the next STAT.
    function wipeLocalCaches() {
        for (const name of LOCAL_CACHE_FILES) {
            try { fs.unlinkSync(path.join(__dirname, name)); } catch (_) {}
        }
    }

    function applyFactorySettings() {
        const migrate = require('./settings_migrator');
        const fresh = migrate(null, null, {});
        for (const k of Object.keys(cfg)) delete cfg[k];
        Object.assign(cfg, fresh);
        wipeLocalCaches();
        try { if (typeof mod.saveSettings === 'function') mod.saveSettings(); } catch (_) {}
    }

    function stripRemovedSettings() {
        delete cfg.rampMs;
        delete cfg.safeMode;
        delete cfg.useServerConfig;
        delete cfg.serverConfigPath;
        delete cfg.serverConfigPaths;
        delete cfg.serverConfigSearchRoots;
        delete cfg.serverConfigShares;
        delete cfg.knownServers;
        // Old fly-inject modes and jump types (always forced off / 2).
        delete cfg.flyLocInject;
        delete cfg.flyLocFoot8;
        delete cfg.flyLocFoot3;
        delete cfg.flyLocFoot7;
        delete cfg.flyLocMode;
        delete cfg.jumpLocType;
        delete cfg.forgeBurstMs;
        delete cfg.forgeQuietMs;
        delete cfg.safeScoreLimit;
        delete cfg.safeCooldownMs;
        if (cfg.fieldMultipliers && typeof cfg.fieldMultipliers === 'object') {
            delete cfg.fieldMultipliers.gatherSpeed;
        }
    }

    try {
        if (fs.existsSync(FACTORY_RESET_FLAG)) {
            applyFactorySettings();
            try { fs.unlinkSync(FACTORY_RESET_FLAG); } catch (_) {}
        }
    } catch (_) {}
    // Same clean-up at boot, after reloadcfg and after reset.
    function normalizeLoadedSettings() {
        stripRemovedSettings();
        if (cfg.hotkey == null) cfg.hotkey = '-';
        else cfg.hotkey = String(cfg.hotkey);
        if (cfg.hotkeyMode !== 'hold' && cfg.hotkeyMode !== 'toggle') cfg.hotkeyMode = 'toggle';
    }
    normalizeLoadedSettings();
    // Two ticks, each either "rewrite" or "original":
    //   cfg.groundLocType  2 = C_PLAYER_LOCATION run/walk/jump → type 2 (fall), -1 = original
    //   cfg.flyLocType     7 = C_PLAYER_FLYING_LOCATION → type 7 (descend) + step cap, -1 = original
    function currentGroundLocType() {
        return Number(cfg.groundLocType) === -1 ? -1 : 2;
    }
    function flyLocTicked() {
        return Number(cfg.flyLocType) === 7;
    }
    function setGroundLocType(type) {
        const n = Number(type);
        const original = type === 'off' || type === 'original' || type === 'real' || type === 'none' || n === -1;
        cfg.groundLocType = original ? -1 : 2;
    }
    function lockPacketTypes() {
        cfg.groundLocType = currentGroundLocType();
        cfg.flyLocType = flyLocTicked() ? 7 : -1;
    }
    function packetTypeStatus() {
        const ground = currentGroundLocType() < 0
            ? 'C_PLAYER_LOCATION original'
            : 'C_PLAYER_LOCATION run/walk/jump → type 2 (fall)';
        const fly = flyLocTicked()
            ? 'C_PLAYER_FLYING_LOCATION → type 7 (descend), step cap on'
            : 'C_PLAYER_FLYING_LOCATION original';
        return `${ground}. ${fly}. Both apply only while speedhack is on.`;
    }
    lockPacketTypes();

    const clampMultiplier = (n) => {
        const v = Number(n);
        if (!Number.isFinite(v)) return MIN_MULTIPLIER;
        return Math.max(MIN_MULTIPLIER, Math.min(MAX_MULTIPLIER, v));
    };

    // Compute the multiplier we apply to a packet right now.
    // Returns 1.0 when off or (optionally) in combat.
    function effectiveMultiplier() {
        if (!cfg.enabled) return 1.0;
        if (cfg.autoDisableInCombat && inCombat) return 1.0;
        return clampMultiplier(cfg.multiplier);
    }

    // ----- speed packet rewriters -----
    // Multiply known speed fields on a packet event. Different patches use
    // slightly different field names; we touch every one we know about, so
    // the mod stays patch-portable.
    //
    // Each field can be in one of three "categories" — walk, run, mount, or
    // swim — and the user can override the multiplier per category. Falls
    // back to the master multiplier when no override.
    const SPEED_FIELD_CATEGORIES = {
        // walk-family
        walkSpeed:        'walkSpeed',
        walkSpeedBonus:   'walkSpeed',
        // run-family (the most common ones)
        speed:            'runSpeed',
        runSpeed:         'runSpeed',
        msSpeed:          'runSpeed',
        baseRunSpeed:     'runSpeed',
        totalRunSpeed:    'runSpeed',
        runSpeedBonus:    'runSpeed',
        // mount-family
        mountSpeed:       'mountSpeed',
        // swim-family (best-guess; some patches don't carry it on these packets)
        swimSpeed:        'swimSpeed',
    };

    // Resolve which multiplier applies to a given field, honoring per-field
    // overrides and falling back to the master.
    function multiplierForField(fieldName) {
        // Respect the master on/off gate FIRST. When the mod is disabled (or
        // suspended in combat), no field is boosted — regardless of any
        // per-field override. Without this, the override path below bypassed
        // cfg.enabled entirely, so walk/run/mount/swim stayed boosted even
        // when the GUI showed "disabled".
        if (!cfg.enabled) return 1.0;
        if (cfg.autoDisableInCombat && inCombat) return 1.0;

        const cat = SPEED_FIELD_CATEGORIES[fieldName];
        const fm = cfg.fieldMultipliers || {};
        const override = (cat && fm[cat] != null) ? Number(fm[cat]) : null;
        const m = (override !== null && Number.isFinite(override) && override >= MIN_MULTIPLIER && override <= MAX_MULTIPLIER)
            ? override
            : effectiveMultiplier();
        return m;
    }

    function multiplySpeedFields(event, fallbackMultiplier) {
        let changed = false;
        for (const f of Object.keys(SPEED_FIELD_CATEGORIES)) {
            if (event[f] === undefined || event[f] === null) continue;
            const raw = typeof event[f] === 'bigint' ? Number(event[f]) : event[f];
            if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) continue;
            const m = (fallbackMultiplier !== undefined)
                ? fallbackMultiplier
                : multiplierForField(f);
            if (m === 1.0) continue;
            const next = Math.max(1, Math.min(INT16_MAX, Math.round(raw * m)));
            if (next === raw) continue;
            event[f] = next;
            changed = true;
        }
        return changed;
    }

    function serverHost() {
        try {
            if (mod.serverIp) return String(mod.serverIp).replace(/^::ffff:/, '').split('%')[0];
        } catch (_) {}
        return null;
    }

    function serverListMap() {
        try {
            return mod.serverList
                || (mod.connection && mod.connection.metadata && mod.connection.metadata.serverList)
                || {};
        } catch (_) {
            return {};
        }
    }

    function listEntry(list, id) {
        if (id == null || id === '' || !list) return null;
        if (list[id]) return list[id];
        const asStr = String(id);
        if (list[asStr]) return list[asStr];
        const asNum = Number(id);
        if (Number.isFinite(asNum) && list[asNum]) return list[asNum];
        return null;
    }

    function classifyServer(id, name, host) {
        const n = String(name || '');
        if (Number(id) === 500 || /asura/i.test(n)) return 'asura';
        if (/agaia|agais/i.test(n)) return 'agaia';
        if (id != null && id !== '') return 'private';
        if (host) return 'private';
        return 'unknown';
    }

    function currentServer() {
        let id = null;
        let name = '';
        const host = serverHost();
        try {
            if (mod.serverId != null && mod.serverId !== '') id = mod.serverId;
        } catch (_) {}
        try {
            if ((id == null || id === '') && mod.game && mod.game.me && mod.game.me.serverId != null)
                id = mod.game.me.serverId;
        } catch (_) {}

        const list = serverListMap();
        try {
            const entry = listEntry(list, id);
            if (entry) name = String(entry.name || entry.serverName || '');
            if (!name && host) {
                for (const [sid, e] of Object.entries(list)) {
                    if (!e) continue;
                    const eip = String(e.ip || e.address || e.host || '').replace(/^::ffff:/, '');
                    if (eip && eip === host) {
                        if (id == null || id === '') id = sid;
                        name = String(e.name || e.serverName || '');
                        break;
                    }
                }
            }
        } catch (_) {}

        const kind = classifyServer(id, name, host);
        const idNum = (id == null || id === '') ? null : Number(id);
        const label = name
            || (kind === 'asura' ? 'Asura' : kind === 'agaia' ? 'Agaia' : null)
            || (idNum != null && Number.isFinite(idNum) ? `Server ${idNum}` : '')
            || (host ? host : '');
        return {
            id: (idNum != null && Number.isFinite(idNum)) ? idNum : (id == null || id === '' ? null : id),
            name,
            host,
            kind,
            label,
        };
    }

    function guiServerInfo() {
        const s = currentServer();
        const loggedIn = s.kind !== 'unknown' || s.host != null;
        const name = s.label
            ? (s.id != null ? `${s.label} (${s.id})` : s.label)
            : 'Not logged in';
        return {
            name,
            label: s.label || 'Not logged in',
            id: s.id,
            host: s.host,
            kind: loggedIn ? s.kind : 'unknown',
        };
    }

    let lastAnnouncedServer = '';
    function announceCurrentServer() {
        const s = currentServer();
        const key = `${s.host || '?'}|${s.id != null ? s.id : '?'}|${s.kind}|${s.label}`;
        if (key === lastAnnouncedServer) {
            broadcastUiState();
            return s;
        }
        lastAnnouncedServer = key;
        if (s.kind !== 'unknown' || s.host) {
            const where = s.host ? ` @${s.host}` : '';
            const idBit = s.id != null ? ` id=${s.id}` : '';
            log(`playing ${s.label || s.kind}${idBit}${where}`);
        }
        broadcastUiState();
        return s;
    }

    // ----- identity / combat tracking -----
    mod.hook('S_LOGIN', '*', (event) => {
        myGameId = event.gameId;
        inCombat = false;
        mounted = false;
        lastMountPacket = null;
        flying = false;
        locomotionRefreshPending = false;
        if (landSpeedRestoreTimer) {
            try { mod.clearTimeout(landSpeedRestoreTimer); } catch (_) {}
            landSpeedRestoreTimer = null;
        }
        if (replayRetryTimer) {
            try { mod.clearTimeout(replayRetryTimer); } catch (_) {}
            replayRetryTimer = null;
        }
        replayRetryForce = undefined;
        lastDisconnectReport = null;
        // Stale packets from the last Toolbox session must not be injected
        // during login — that can crash the client or drop the connection.
        lastMoveType = null;
        lastStatUpdate = null;
        lastLocPacket = null;
        lastClientFlyType = null;
        lastRewrittenFlyType = null;
        lastClientLocType = null;
        lastRewrittenLocType = null;
        lastLocMounted = null;
        resetFlyTracking();
        cruiseFlySpeed = 0;
        liveHp = null;
        liveMaxHp = null;
        liveStat = {};
        indicatorShownId = 0;    // a fresh login has no fake abnormalities
        statsFromThisConnection = false;
        // Keep the saved GUI. Entering a character does not reset the multiplier,
        // the packet ticks, or the master switch.
        broadcastUiState();
        mod.setTimeout(() => announceCurrentServer(), 0);
    });

    mod.hook('S_SPAWN_ME', '*', (event) => {
        if (event.gameId) myGameId = event.gameId;
        // Teleport / zone change: the server placed us, so any fly gap is gone.
        resetFlyTracking();
        scheduleStartupIndicator();
        announceCurrentServer();
    });
    try {
        mod.hook('S_GET_USER_LIST', '*', () => {
            mod.setTimeout(() => announceCurrentServer(), 0);
        });
    } catch (_) {}

    mod.hook('S_USER_STATUS', '*', (event) => {
        if (!myGameId || !sameId(event.gameId, myGameId)) return;
        // status: 0 = idle, 1 = combat (per most patches). Handle the safe
        // boolean too in case the field is named differently.
        const wasCombat = inCombat;
        inCombat = (event.status === 1) || (event.inCombat === true);
        if (event.status !== undefined) liveStat.status = event.status;
        if (cfg.autoDisableInCombat && inCombat && !wasCombat && cfg.enabled) {
            log('combat detected — multiplier suspended (auto-disable-in-combat)');
            // Replay last cached movetype at 1.0x so the server reads our
            // real speed again immediately.
            replayCachedMoveAt(1.0);
            refreshIndicator();
            broadcastUiState();
        } else if (cfg.autoDisableInCombat && !inCombat && wasCombat && cfg.enabled) {
            log('combat ended — multiplier resumed');
            replayCachedMoveAt(); // resume per-field
            refreshIndicator();
            broadcastUiState();
        }
    });

    try {
        mod.hook('S_EXIT', '*', (event) => {
            diag.lastExit = { category: event.category, code: event.code };
            log(`S_EXIT category=${event.category} code=${event.code}`);
            writeDisconnectReport('S_EXIT', diag.lastExit);
        });
    } catch (_) {}
    try {
        mod.hook('S_RETURN_TO_LOBBY', 'event', () => writeDisconnectReport('S_RETURN_TO_LOBBY'));
    } catch (_) {}
    try {
        mod.hook('S_PREPARE_RETURN_TO_LOBBY', 'event', () => writeDisconnectReport('S_PREPARE_RETURN_TO_LOBBY'));
    } catch (_) {}
    try {
        if (mod.game && typeof mod.game.on === 'function') {
            mod.game.on('leave_game', () => writeDisconnectReport('leave_game'));
        }
    } catch (_) {}

    try {
        mod.hook('S_MOUNT_VEHICLE', '*', { filter: { fake: false } }, (event) => {
            if (myGameId && sameId(event.gameId, myGameId)) {
                mounted = true;
                lastMountPacket = Object.assign({}, event);
            }
        });
    } catch (_) {}
    try {
        mod.hook('S_UNMOUNT_VEHICLE', '*', { filter: { fake: false } }, (event) => {
            if (myGameId && sameId(event.gameId, myGameId)) {
                mounted = false;
                lastMountPacket = null;
            }
        });
    } catch (_) {}

    function destDir(loc, dest, fallback) {
        if (!loc || !dest) return fallback;
        const dx = dest.x - loc.x;
        const dy = dest.y - loc.y;
        const dz = dest.z - loc.z;
        const len = Math.hypot(dx, dy, dz);
        if (len < 1e-3) return fallback;
        return { x: dx / len, y: dy / len, z: dz / len };
    }

    function vec3(x, y, z) {
        return { x, y, z };
    }

    function copyVec(v) {
        if (!v) return null;
        return { x: Number(v.x), y: Number(v.y), z: Number(v.z) };
    }

    function dist3(a, b) {
        if (!a || !b) return 0;
        return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
    }

    function moveToward(from, to, maxDist) {
        if (!to) return copyVec(from);
        if (!from) return copyVec(to);
        const d = dist3(from, to);
        if (d <= maxDist || d < 1e-4) return copyVec(to);
        const t = maxDist / d;
        return vec3(
            from.x + (to.x - from.x) * t,
            from.y + (to.y - from.y) * t,
            from.z + (to.z - from.z) * t
        );
    }

    // ----- flying -----
    // With the C_PLAYER_FLYING_LOCATION tick on (and speedhack on), each
    // flying packet goes out as type 7 and its position may move no faster
    // than the learned cruise speed during a boost (type 4), or FLY_CATCHUP x
    // cruise otherwise. The client keeps flying at its real speed, so the
    // reported position can fall behind it: that distance is the "gap".
    // Normal flight closes the gap at the catch-up allowance, and a landing
    // that still has one walks the reported position in over real time
    // before the ground packet is let through.
    const FLY_DEFAULT_CRUISE = 400;   // u/s, until a cruise speed is learned
    const FLY_CATCHUP = 1.25;         // non-boost limit, as a multiple of cruise
    const FLY_MIN_DT = 16;
    const FLY_MAX_DT = 3000;
    const LAND_GAP_MIN = 30;          // units; a smaller gap is just sent
    const LAND_STEP_MS = 50;
    const LAND_MAX_MS = 3000;         // after this the ground packet goes out anyway

    function flyRewriteActive() {
        return flyLocTicked() && !!cfg.enabled && !(cfg.autoDisableInCombat && inCombat);
    }

    function flyCruise() {
        return cruiseFlySpeed > 80 ? cruiseFlySpeed : FLY_DEFAULT_CRUISE;
    }

    // Milliseconds between two client-uptime stamps (null if unusable).
    function flyDt(fromTime, toTime) {
        const dt = Number(toTime) - Number(fromTime);
        if (!Number.isFinite(dt) || dt <= 0) return null;
        return Math.max(FLY_MIN_DT, Math.min(dt, FLY_MAX_DT));
    }

    function flyGap() {
        return (flyReal && flySent) ? dist3(flyReal.loc, flySent.loc) : 0;
    }

    // Cruise speed from the client's own movement, never from the shortened
    // positions we reported. Boost packets do not count.
    function learnCruise(loc, time, type) {
        if (type === 4 || !flyReal || !loc) return;
        const dt = flyDt(flyReal.time, time);
        if (!dt) return;
        const spd = dist3(flyReal.loc, loc) / (dt / 1000);
        if (spd > 80 && spd < 2000) {
            cruiseFlySpeed = cruiseFlySpeed > 0
                ? (cruiseFlySpeed * 0.65 + spd * 0.35)
                : spd;
        }
    }

    function resetFlyTracking() {
        cancelLanding();
        flyReal = null;
        flySent = null;
        diag.flyGap = 0;
    }

    function sendFlyingLocation(pkt) {
        injectingFly = true;
        try {
            try {
                mod.send('C_PLAYER_FLYING_LOCATION', '*', pkt);
            } catch (_) {
                mod.send('C_PLAYER_FLYING_LOCATION', 4, pkt);
            }
            return true;
        } catch (e) {
            log(`fly catch-up send failed: ${e.message}`);
            return false;
        } finally {
            injectingFly = false;
        }
    }

    // ----- landing catch-up -----
    // Client clock (ms uptime) now, estimated from the newest held packet.
    function clientClock(l) {
        return Math.round(l.heldTime + (Date.now() - l.heldAt));
    }

    function holdGroundPacket(event) {
        landing.held = Object.assign({}, event, {
            loc: copyVec(event.loc),
            dest: copyVec(event.dest),
        });
        landing.heldTime = Number(event.time) || 0;
        landing.heldAt = Date.now();
    }

    function startLanding(event) {
        landing = { started: Date.now(), timer: null };
        holdGroundPacket(event);
        landing.timer = mod.setTimeout(landingStep, LAND_STEP_MS);
    }

    // One step: move the reported flying position toward the held ground
    // position at the catch-up speed. Done (or out of time) → send it.
    function landingStep() {
        const l = landing;
        if (!l) return;
        l.timer = null;
        const target = l.held.loc;
        const maxDist = flyCruise() * FLY_CATCHUP * LAND_STEP_MS / 1000;
        if (!flySent || dist3(flySent.loc, target) <= maxDist || Date.now() - l.started >= LAND_MAX_MS) {
            finishLanding();
            return;
        }
        const loc = moveToward(flySent.loc, target, maxDist);
        const dir = destDir(loc, target, { x: 1, y: 0, z: 0 });
        const time = clientClock(l);
        if (!sendFlyingLocation({ type: 7, loc, dest: copyVec(target), time, control: dir, direction: dir })) {
            finishLanding();
            return;
        }
        flySent = { loc, time };
        diag.flyGap = Math.round(dist3(loc, target));
        l.timer = mod.setTimeout(landingStep, LAND_STEP_MS);
    }

    // Send the newest held ground packet and end the catch-up.
    function finishLanding() {
        const l = landing;
        if (!l) return;
        landing = null;
        if (l.timer) {
            try { mod.clearTimeout(l.timer); } catch (_) {}
        }
        const pkt = Object.assign({}, l.held, { time: clientClock(l) });
        try {
            mod.send('C_PLAYER_LOCATION', 5, pkt);
        } catch (e) {
            log(`landing send failed: ${e.message}`);
        }
        flyReal = null;
        flySent = null;
        diag.flyGap = 0;
    }

    // Drop the catch-up without sending (took off again, teleport, relog).
    function cancelLanding() {
        const l = landing;
        if (!l) return;
        landing = null;
        if (l.timer) {
            try { mod.clearTimeout(l.timer); } catch (_) {}
        }
    }

    // A skill carries its own position: let the held ground packet go first
    // so the server is not told about a skill far from where it thinks we are.
    for (const name of [
        'C_START_SKILL', 'C_START_TARGETED_SKILL', 'C_START_COMBO_INSTANT_SKILL',
        'C_START_INSTANCE_SKILL', 'C_START_INSTANCE_SKILL_EX', 'C_PRESS_SKILL',
        'C_NOTIFY_LOCATION_IN_ACTION', 'C_NOTIFY_LOCATION_IN_DASH',
    ]) {
        try {
            mod.hook(name, '*', { order: -100, filter: { fake: false } }, () => {
                if (landing) finishLanding();
            });
        } catch (_) { /* not in this patch */ }
    }

    function isRewritableGroundLocType(t) {
        return t === 0 || t === 1;   // run, walk (swimming keeps its real type)
    }

    // Run/walk → type 2 while the location tick is on. Jump follows that tick.
    // Only while speedhack is actually boosting walk or run speed.
    function groundBoostActive() {
        return multiplierForField('runSpeed') > 1 || multiplierForField('walkSpeed') > 1;
    }
    mod.hook('C_PLAYER_LOCATION', 5, { order: -10, filter: { fake: false } }, (event) => {
        const want = currentGroundLocType();
        if (want < 0 || !groundBoostActive()) return;
        const incoming = Number(event.type);
        if (incoming !== 5 && !isRewritableGroundLocType(incoming)) return;
        lastClientLocType = incoming;
        lastLocMounted = isMountedNow();
        lastRewrittenLocType = want;
        if (incoming === want) return;
        event.type = want;
        return true;
    });

    mod.hook('C_PLAYER_LOCATION', 5, { order: Infinity, filter: { fake: false } }, (event) => {
        lastLocPacket = {
            w: event.w,
            lookDirection: event.lookDirection,
            jumpDistance: event.jumpDistance,
            inShuttle: event.inShuttle,
            time: event.time,
        };
    });
    function rewriteRealFlyingPacket(event) {
        if (injectingFly) return;
        if (landing) cancelLanding();     // took off again: the held ground packet is stale
        flying = true;
        const incoming = Number(event.type);
        lastClientFlyType = incoming;
        const realLoc = copyVec(event.loc);
        const realTime = Number(event.time);
        learnCruise(realLoc, realTime, incoming);

        const active = flyRewriteActive();
        const gapOpen = flyGap() > 1;
        let changed = false;
        if (active && incoming !== 7) {
            event.type = 7;
            changed = true;
        }
        lastRewrittenFlyType = Number(event.type);

        // Limit the reported step while the rewrite is on, and keep closing
        // an old gap after it was turned off instead of jumping at once.
        if (realLoc && flySent && (active || gapOpen)) {
            const dt = flyDt(flySent.time, realTime) || 50;
            const boost = active && incoming === 4;
            const maxDist = flyCruise() * (boost ? 1 : FLY_CATCHUP) * dt / 1000;
            if (dist3(flySent.loc, realLoc) > maxDist) {
                const newLoc = moveToward(flySent.loc, realLoc, maxDist);
                const dir = destDir(realLoc, event.dest, destDir(flySent.loc, realLoc, { x: 1, y: 0, z: 0 }));
                event.loc = newLoc;
                event.dest = vec3(
                    newLoc.x + dir.x * maxDist,
                    newLoc.y + dir.y * maxDist,
                    newLoc.z + dir.z * maxDist
                );
                changed = true;
            }
        }

        if (realLoc) flyReal = { loc: realLoc, time: realTime };
        flySent = { loc: copyVec(event.loc), time: realTime };
        diag.flyGap = Math.round(flyGap());
        diag.cruiseFlySpeed = Math.round(cruiseFlySpeed);
        return changed ? true : undefined;
    }
    try {
        mod.hook('C_PLAYER_FLYING_LOCATION', '*', { order: -10, filter: { fake: null } }, rewriteRealFlyingPacket);
    } catch (_) {
        try {
            mod.hook('C_PLAYER_FLYING_LOCATION', 4, { order: -10, filter: { fake: null } }, rewriteRealFlyingPacket);
        } catch (__) {}
    }
    // First ground packet after flying = landing.
    //  - If the reported flying position is behind, hold ground packets and
    //    walk it in (landingStep) instead of one big jump.
    //  - Fly Forever injects a fake STAT with default walk/run/mount, so
    //    rebuild locomotion the way toggle/remount does and the boost
    //    returns without dismounting.
    mod.hook('C_PLAYER_LOCATION', 5, { order: 10, filter: { fake: false } }, (event) => {
        if (landing) {
            holdGroundPacket(event);    // the newest ground packet wins
            return false;
        }
        if (!flying) return;
        flying = false;
        let hold = false;
        if (flySent && event.loc && dist3(flySent.loc, event.loc) > LAND_GAP_MIN) {
            startLanding(event);
            hold = true;
        } else {
            flyReal = null;
            flySent = null;
            diag.flyGap = 0;
        }
        if (cfg.enabled) {
            restoreSpeedAfterLand();
            if (landSpeedRestoreTimer) {
                try { mod.clearTimeout(landSpeedRestoreTimer); } catch (_) {}
            }
            landSpeedRestoreTimer = mod.setTimeout(() => {
                landSpeedRestoreTimer = null;
                restoreSpeedAfterLand();
            }, 50);
        }
        return hold ? false : undefined;
    });

    // ----- the actual speed hooks -----
    // S_USER_MOVETYPE (gameId, w, type) has no speed field. It is cached so
    // the locomotion refresh can replay the real move type.
    mod.hook('S_USER_MOVETYPE', '*', { filter: { fake: false } }, (event) => {
        if (!myGameId) grabGameId();
        const gid = (event.gameId != null) ? event.gameId : event.id;
        if (!myGameId) {
            try {
                if (gid != null && mod.game && mod.game.me && mod.game.me.gameId
                    && sameId(gid, mod.game.me.gameId)) {
                    myGameId = mod.game.me.gameId;
                }
            } catch (_) {}
        }
        if (!myGameId || gid == null || !sameId(gid, myGameId)) return;
        lastMoveType = Object.assign({}, event);
        statsFromThisConnection = true;
        diag.lastMovePacketAt = Date.now();
        scheduleSaveRuntimeCache();
    });

    // S_PLAYER_STAT_UPDATE carries your full stat block including walk/run
    // speeds AND your curHp/maxHp. We multiply the speed fields in-place so
    // the client UI shows the boosted speed, and we cache the packet so the
    // replay (on enable/disable) can re-apply speed instantly. We also record
    // the real HP here so the replay can stamp the CURRENT HP onto the cached
    // packet instead of a stale value (that stale value was what snapped the
    // HP bar back to full).
    mod.hook('S_PLAYER_STAT_UPDATE', '*', { filter: { fake: false } }, (event) => {
        // No gameId on this packet — it's implicitly "me", so safe to
        // always multiply. fake:false so a toggle replay cannot overwrite
        // lastStatUpdate with already-boosted values.
        lastStatUpdate = Object.assign({}, event);
        statsFromThisConnection = true;
        diag.lastStatPacketAt = Date.now();
        if (event.hp !== undefined)    liveHp = event.hp;
        if (event.maxHp !== undefined) liveMaxHp = event.maxHp;
        liveStat = {};
        seedMoveTypeFromStat(event);
        scheduleSaveRuntimeCache();
        const changed = multiplySpeedFields(event); // per-field speed
        if (locomotionRefreshPending) {
            locomotionRefreshPending = false;
            mod.setTimeout(() => refreshClientLocomotion(), 0);
        }
        return changed ? true : undefined;
    });

    // Fly Forever's fake STAT uses the raw server block (1.0x ground speeds)
    // plus boosted flightSpeedMul. Re-apply walk/run/mount here without
    // caching the fake packet as lastStatUpdate.
    mod.hook('S_PLAYER_STAT_UPDATE', '*', { order: 50, filter: { fake: true } }, (event) => {
        if (applyingStatReplay) return;
        if (!cfg.enabled) return;
        const changed = multiplySpeedFields(event);
        return changed ? true : undefined;
    });

    // Track real HP from incoming damage/heal so the replay never resurrects a
    // stale full-HP value. This packet is the authoritative current HP.
    // sameId(): Toolbox may store gameId as bigint or number; !== misses "me".
    mod.hook('S_CREATURE_CHANGE_HP', '*', (event) => {
        if (!myGameId) grabGameId();
        const id = (event.target != null) ? event.target : event.gameId;
        if (!myGameId || id == null || !sameId(id, myGameId)) return;
        if (event.curHp !== undefined) liveHp = event.curHp;
        if (event.maxHp !== undefined) liveMaxHp = event.maxHp;
    });

    // The other live values in the STAT block. Each changes through its own
    // packet, so a replayed STAT would otherwise repaint the MP bar, class
    // resource, etc. with the value from the last real STAT.
    function isMe(id) {
        if (id == null) return true;     // self-only packet
        if (!myGameId) grabGameId();
        return !!myGameId && sameId(id, myGameId);
    }
    function hookLive(name, handler) {
        try { mod.hook(name, '*', handler); } catch (_) { /* not in this patch */ }
    }
    hookLive('S_PLAYER_CHANGE_MP', (event) => {
        if (!isMe(event.target)) return;
        if (event.currentMp !== undefined) liveStat.mp = event.currentMp;
        if (event.maxMp !== undefined)     liveStat.maxMp = event.maxMp;
    });
    hookLive('S_PLAYER_CHANGE_STAMINA', (event) => {
        if (event.current !== undefined) liveStat.stamina = event.current;
        if (event.max !== undefined)     liveStat.staminaMax = event.max;
    });
    hookLive('S_PLAYER_CHANGE_DRAIN', (event) => {
        if (event.drain !== undefined) liveStat.drain = event.drain;
    });
    hookLive('S_PLAYER_CHANGE_FLIGHT_ENERGY', (event) => {
        if (event.energy !== undefined) liveStat.flightEnergy = event.energy;
    });
    hookLive('S_CREATURE_LIFE', (event) => {
        if (event.gameId == null || !isMe(event.gameId)) return;
        if (event.alive !== undefined) liveStat.alive = event.alive;
    });

    // Also subtract damage as soon as a hit lands. S_EACH_SKILL_RESULT arrives
    // slightly BEFORE the S_CREATURE_CHANGE_HP that confirms the new HP, so
    // updating liveHp here closes the tiny race window where a toggle between
    // "hit landed" and "hp packet arrived" could replay a stale (too-high) HP.
    // Only `target` is the victim — `gameId` on this packet is often the caster.
    mod.hook('S_EACH_SKILL_RESULT', '*', (event) => {
        if (!myGameId) grabGameId();
        if (!myGameId || event.target == null || !sameId(event.target, myGameId)) return;
        if (liveHp === null) return;
        const dmg = Number(event.value) || 0;
        // type 1 = damage. Anything else (heal/other) we leave to the HP packet.
        if (dmg > 0 && (event.type === undefined || event.type === 1)) {
            const next = (typeof liveHp === 'bigint') ? liveHp - BigInt(dmg) : liveHp - dmg;
            liveHp = next > 0 ? next : (typeof liveHp === 'bigint' ? 0n : 0);
        }
    });

    // Replay the most recent cached server packets and resend them as if the
    // server just updated us. Used on enable / disable / combat-state-change
    // to flip speed instantly without waiting for the next natural broadcast.
    //
    // When `forceMultiplier` is provided, every field is multiplied by it
    // (used to force 1.0x on disable / combat / mod unload). When omitted,
    // per-field overrides apply.
    //
    // HP SAFETY (safer variant): S_PLAYER_STAT_UPDATE carries the full stat
    // block including curHp/maxHp. The packet must stay COMPLETE — deleting
    // fields makes the serializer emit null and the server disconnects. So we
    // keep every field and instead stamp the FRESHEST real HP we've tracked
    // (liveHp/liveMaxHp) onto the copy before sending. liveHp is updated from
    // S_PLAYER_STAT_UPDATE, S_CREATURE_CHANGE_HP and S_EACH_SKILL_RESULT, so
    // it's as current as possible and the bar never repaints a stale value.
    function disconnectReasonRank(reason) {
        if (reason === 'S_EXIT') return 3;
        if (reason === 'S_RETURN_TO_LOBBY' || reason === 'S_PREPARE_RETURN_TO_LOBBY') return 2;
        return 1;
    }

    function persistDisconnectReport(report) {
        try {
            fs.writeFileSync(
                path.join(__dirname, 'last-disconnect.json'),
                JSON.stringify(report, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2)
            );
        } catch (_) {}
    }

    function writeDisconnectReport(reason, extra) {
        const now = new Date().toISOString();
        // S_EXIT then leave_game is the usual kick path. Keep the coded exit
        // as the reason so a speed-checker kick is not logged as a logout.
        if (lastDisconnectReport && disconnectReasonRank(reason) < disconnectReasonRank(lastDisconnectReport.reason)) {
            lastDisconnectReport.followUps = lastDisconnectReport.followUps || [];
            lastDisconnectReport.followUps.push({ at: now, reason, extra: extra || null });
            lastDisconnectReport.diag = diag;
            lastDisconnectReport.enabled = cfg.enabled;
            persistDisconnectReport(lastDisconnectReport);
            return;
        }
        const report = {
            at: now,
            reason,
            extra: extra || null,
            followUps: [],
            enabled: cfg.enabled,
            multiplier: cfg.multiplier,
            fieldMultipliers: {
                walk: cfg.fieldMultipliers ? cfg.fieldMultipliers.walkSpeed : null,
                run: cfg.fieldMultipliers ? cfg.fieldMultipliers.runSpeed : null,
                mount: cfg.fieldMultipliers ? cfg.fieldMultipliers.mountSpeed : null,
                swim: cfg.fieldMultipliers ? cfg.fieldMultipliers.swimSpeed : null,
            },
            inCombat,
            mounted,
            flyLocType: cfg.flyLocType,
            groundLocType: currentGroundLocType(),
            lastClientFlyType,
            lastRewrittenFlyType,
            lastClientLocType,
            lastRewrittenLocType,
            lastLocMounted,
            diag,
        };
        lastDisconnectReport = report;
        persistDisconnectReport(report);
        if (reason === 'S_EXIT') {
            log(`Game exit/kick (category=${extra && extra.category} code=${extra && extra.code}). Report saved.`);
        }
    }

    function alreadyInWorld() {
        try {
            const g = mod.game;
            if (!g || !g.me || !g.me.gameId) return false;
            if (g.isInLoadingScreen) return false;
            if (g.isIngame === false) return false;
            return true;
        } catch (_) {
            return false;
        }
    }

    function canReplayStats() {
        if (!lastStatUpdate || lastStatUpdate.runSpeed == null) return false;
        if (statsFromThisConnection) return true;
        // Toolbox reload mid-session: cache is this character and we are
        // already in the world. Injecting at construct / login is still blocked.
        if (!myGameId) grabGameId();
        return !!(myGameId && alreadyInWorld());
    }

    function currentHeading() {
        if (lastLocPacket && lastLocPacket.w != null) return lastLocPacket.w;
        if (lastMoveType && lastMoveType.w != null) return lastMoveType.w;
        try {
            if (mod.game && mod.game.me && mod.game.me.w != null) return mod.game.me.w;
        } catch (_) {}
        return 0;
    }

    function currentMoveType() {
        if (lastMoveType && lastMoveType.type != null) return Number(lastMoveType.type);
        return 7;
    }

    // Some sessions never send S_USER_MOVETYPE (or it arrives before we know
    // our gameId). Locomotion refresh still needs a move-type packet, so seed
    // one until a real MOVETYPE arrives.
    function seedMoveTypeFromStat(event) {
        if (lastMoveType || !event) return;
        if (!myGameId) grabGameId();
        lastMoveType = {
            gameId: myGameId,
            w: currentHeading(),
            type: 7,
        };
    }

    function isMountedNow() {
        if (mounted) return true;
        try {
            if (mod.game && mod.game.me && mod.game.me.mounted) return true;
        } catch (_) {}
        return false;
    }

    function syncMountedFromGame() {
        try {
            const me = mod.game && mod.game.me;
            if (!me) return;
            if (me.mounted) mounted = true;
            if (mounted && !lastMountPacket && myGameId && me.mountId) {
                lastMountPacket = {
                    gameId: myGameId,
                    id: me.mountId,
                    skill: me.mountSkill || 0,
                    unk: false,
                };
            }
        } catch (_) {}
    }

    function sendUserMoveType(type) {
        if (!myGameId) return false;
        const pkt = lastMoveType ? Object.assign({}, lastMoveType) : {};
        pkt.gameId = myGameId;
        pkt.w = currentHeading();
        pkt.type = type;
        try {
            mod.send('S_USER_MOVETYPE', '*', pkt);
            return true;
        } catch (_) {
            try {
                mod.send('S_USER_MOVETYPE', 1, pkt);
                return true;
            } catch (e) {
                diag.lastReplayErr = `MOVETYPE: ${e.message}`;
                log(`replay MOVETYPE failed: ${e.message}`);
                return false;
            }
        }
    }

    function sendMountRefresh() {
        if (!myGameId || !lastMountPacket) return false;
        const pkt = Object.assign({}, lastMountPacket, { gameId: myGameId });
        try {
            mod.send('S_MOUNT_VEHICLE', '*', pkt);
            return true;
        } catch (_) {
            try {
                mod.send('S_MOUNT_VEHICLE', 2, pkt);
                return true;
            } catch (e) {
                diag.lastReplayErr = `MOUNT: ${e.message}`;
                return false;
            }
        }
    }

    // The client stores locomotion separately from the character sheet.
    // Replaying STAT alone updates the number; walk/run stay at the old
    // speed until a move-type change (mount/dismount). Do that refresh here
    // so on/off does not require remounting.
    function refreshClientLocomotion() {
        syncMountedFromGame();
        if (isMountedNow() && sendMountRefresh()) return;
        const type = currentMoveType();
        const alt = type === 0 ? 7 : 0;
        sendUserMoveType(alt);
        sendUserMoveType(type);
    }

    function restoreSpeedAfterLand() {
        if (!cfg.enabled) return;
        if (cfg.autoDisableInCombat && inCombat) return;
        replayCachedMoveAt();
    }

    function sendStatReplay(forceMultiplier) {
        if (!lastStatUpdate || lastStatUpdate.runSpeed == null) return false;
        const pkt = Object.assign({}, lastStatUpdate);
        if (liveHp !== null && pkt.hp !== undefined) pkt.hp = liveHp;
        if (liveMaxHp !== null && pkt.maxHp !== undefined) pkt.maxHp = liveMaxHp;
        for (const [k, v] of Object.entries(liveStat)) {
            if (pkt[k] !== undefined && v !== undefined && v !== null) pkt[k] = v;
        }
        multiplySpeedFields(pkt, forceMultiplier);
        applyingStatReplay = true;
        try {
            mod.send('S_PLAYER_STAT_UPDATE', '*', pkt);
            return true;
        } catch (e) {
            diag.lastReplayErr = `STAT: ${e.message}`;
            log(`replay STAT failed: ${e.message}`);
            return false;
        } finally {
            applyingStatReplay = false;
        }
    }

    function scheduleReplayRetry(forceMultiplier) {
        // Always keep the latest on/off intent. A second toggle while the
        // 400ms wait is pending used to be ignored, so enable-then-disable
        // before STAT arrived could still apply 2x.
        replayRetryForce = forceMultiplier;
        if (replayRetryTimer) return;
        replayRetryTimer = mod.setTimeout(() => {
            replayRetryTimer = null;
            const pending = replayRetryForce;
            replayRetryForce = undefined;
            if (!lastStatUpdate || lastStatUpdate.runSpeed == null) return;
            replayCachedMoveAt(pending);
        }, 400);
    }

    function replayCachedMoveAt(forceMultiplier) {
        diag.lastReplayAt = Date.now();
        diag.lastReplayErr = null;
        grabGameId();
        syncMountedFromGame();
        if (!canReplayStats()) {
            locomotionRefreshPending = true;
            scheduleReplayRetry(forceMultiplier);
            return;
        }
        // STAT first so locomotion rebuilds from the new speeds, not the old ones.
        sendStatReplay(forceMultiplier);
        refreshClientLocomotion();
        sendStatReplay(forceMultiplier);
        locomotionRefreshPending = false;
    }

    // ----- indicator -----
    let indicatorTimer = null;
    function scheduleStartupIndicator() {
        // The client drops fake abnormalities on spawn / zone change.
        indicatorShownId = 0;
        if (!myGameId) return;
        // Client may not accept fake abnormalities until shortly after spawn.
        if (indicatorTimer) {
            try { mod.clearTimeout(indicatorTimer); } catch (_) {}
        }
        indicatorTimer = mod.setTimeout(() => {
            indicatorTimer = null;
            refreshIndicator();
        }, 800);
    }

    function wantIndicator() {
        return !!(cfg.enabled && cfg.showIndicator && !(cfg.autoDisableInCombat && inCombat));
    }

    function indicatorId() {
        const n = Math.trunc(Number(cfg.indicatorAbnormalityId));
        return n > 0 ? n : 0;
    }

    function sendIndicator(on, id) {
        const versions = on ? ['*', 4] : ['*', 1];
        let lastErr = null;
        for (const v of versions) {
            try {
                if (on) {
                    mod.send('S_ABNORMALITY_BEGIN', v, {
                        target: myGameId, source: myGameId, id,
                        duration: 0x7fffffff, unk: 0, stacks: 1,
                    });
                } else {
                    mod.send('S_ABNORMALITY_END', v, { target: myGameId, id });
                }
                return true;
            } catch (e) { lastErr = e; }
        }
        log(`indicator ${on ? 'BEGIN' : 'END'} failed: ${lastErr ? lastErr.message : 'unknown'}`);
        return false;
    }

    // Bring the client's buff icon in line with the settings: show it, hide
    // it, or swap it when the abnormality id changed while it was shown.
    function refreshIndicator() {
        if (!myGameId) grabGameId();
        if (!myGameId) return;
        const want = wantIndicator() ? indicatorId() : 0;
        if (want === indicatorShownId) return;
        if (indicatorShownId) {
            sendIndicator(false, indicatorShownId);
            indicatorShownId = 0;
        }
        if (want && sendIndicator(true, want)) indicatorShownId = want;
    }

    // ----- enable/disable chokepoint -----
    function persistSettings() {
        if (persistTimer) {
            try { mod.clearTimeout(persistTimer); } catch (_) {}
            persistTimer = null;
        }
        try { if (typeof mod.saveSettings === 'function') mod.saveSettings(); } catch (_) {}
    }
    // For rapid changes (multiplier slider): one disk write after they stop.
    function schedulePersistSettings() {
        if (persistTimer) {
            try { mod.clearTimeout(persistTimer); } catch (_) {}
        }
        persistTimer = mod.setTimeout(() => {
            persistTimer = null;
            persistSettings();
        }, 400);
    }
    function setEnabled(on, source) {
        const changed = cfg.enabled !== on;
        cfg.enabled = on;
        if (source !== 'login') {
            refreshIndicator();
            locomotionRefreshPending = true;
            // Replay STAT, then force the same locomotion rebuild that
            // mount/dismount does, so on/off is visible without remounting.
            replayCachedMoveAt(on ? undefined : 1.0);
        }
        broadcastUiState();
        if (!(source && source.startsWith('hotkey/hold'))) persistSettings();
        if (source && source.startsWith('hotkey/hold')) return;
        if (changed) log(`${on ? 'ON' : 'OFF'} (${source}) multiplier=${cfg.multiplier}`);
    }

    function applyPreset(name) {
        const presets = cfg.presets || {};
        if (!presets[name]) return false;
        cfg.multiplier = clampMultiplier(presets[name]);
        if (cfg.enabled) replayCachedMoveAt();
        broadcastUiState();
        persistSettings();
        return true;
    }

    // ----- item-use trigger -----
    mod.hook('C_USE_ITEM', '*', (event) => {
        if (!cfg.triggerItemId) return;
        const id = Number(event.id);
        if (id === Number(cfg.triggerItemId)) {
            setEnabled(!cfg.enabled, `item ${id}`);
        }
    });

    // ----- AHK hotkey integration -----
    function hotkeyRuntimePath()  { return path.join(__dirname, 'ahk', 'hotkey.runtime.ahk'); }
    function hotkeyTemplatePath() { return path.join(__dirname, 'ahk', 'hotkey.template.ahk'); }
    function expandPath(p) { return p.replace(/%([^%]+)%/g, (_, n) => process.env[n] || ''); }

    function normalizeAhkKey(raw) {
        const k = String(raw || '').trim();
        if (!k) return '';
        const aliases = {
            minus: '-', hyphen: '-', dash: '-',
            add: 'NumpadAdd', plus: 'NumpadAdd', numpadadd: 'NumpadAdd', 'numpad+': 'NumpadAdd',
            numpadsub: 'NumpadSub', 'numpad-': 'NumpadSub',
            mouse4: 'XButton1', m4: 'XButton1', xbutton1: 'XButton1',
            mouse5: 'XButton2', m5: 'XButton2', xbutton2: 'XButton2',
        };
        return aliases[k.toLowerCase()] || k;
    }

    // Keyboard minus (`-`) and numpad minus (NumpadSub) are different keys.
    // If the user set either one, bind both so both keys toggle.
    function expandAhkKeys(raw) {
        const key = normalizeAhkKey(raw);
        if (!key) return [];
        if (key === '-' || key === 'NumpadSub') return ['-', 'NumpadSub'];
        if (key === 'NumpadAdd') return ['NumpadAdd'];
        return [key];
    }

    function ahkBindingBlock(key) {
        const k = String(key).replace(/"/g, '');
        return [
            `$~${k}::`,
            `{`,
            `    stdout.Write("down\`n")`,
            `    stdout.Read(0)`,
            `    while GetKeyState("${k}", "P")`,
            `        Sleep 1`,
            `    stdout.Write("up\`n")`,
            `    stdout.Read(0)`,
            `}`,
            ``,
        ].join('\n');
    }

    // A hold that is still down when the watcher goes away will never see
    // its key-up, so release it here instead of leaving speed stuck on.
    function releaseHeldHotkey(sendPackets) {
        if (!hotkeyHeldOn) return;
        hotkeyHeldOn = false;
        if (sendPackets) setEnabled(false, 'hotkey/hold');
        else cfg.enabled = false;
    }

    function stopAhk(sendPackets = true) {
        ahkStartGen += 1;
        if (ahkStartTimer) {
            try { mod.clearTimeout(ahkStartTimer); } catch (_) {}
            ahkStartTimer = null;
        }
        releaseHeldHotkey(sendPackets);
        if (!ahkProc) return;
        const proc = ahkProc;
        ahkProc = null;
        try { proc.kill(); } catch (_) {}
    }

    function spawnAhk() {
        if (!cfg.hotkey || !String(cfg.hotkey).trim()) return;

        let template;
        try { template = fs.readFileSync(hotkeyTemplatePath(), 'utf8'); }
        catch (e) { return log(`hotkey: template missing: ${e.message}`); }

        const keys = expandAhkKeys(cfg.hotkey);
        if (!keys.length) return;
        const rendered = template
            .replace(/{{BINDINGS}}/g, keys.map(ahkBindingBlock).join('\n'))
            .replace(/{{TOOLBOX_PID}}/g, String(process.pid));

        try { fs.writeFileSync(hotkeyRuntimePath(), rendered); }
        catch (e) { return log(`hotkey: write failed: ${e.message}`); }

        const exe = expandPath(cfg.ahkPath || '');
        if (!exe || !fs.existsSync(exe)) {
            return log(`hotkey: AutoHotkey.exe not found at "${exe}". Install AHK v2 or fix ahkPath.`);
        }

        let proc;
        try {
            proc = spawn(exe, [hotkeyRuntimePath()], {
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
            });
        } catch (e) { return log(`hotkey: spawn failed: ${e.message}`); }
        ahkProc = proc;

        // Every handler checks it still belongs to the current watcher: a
        // killed one can exit (or flush output) after its replacement started.
        let pendingOut = '';
        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', (chunk) => {
            if (ahkProc !== proc) return;
            pendingOut += String(chunk);
            const lines = pendingOut.split(/\r?\n/);
            pendingOut = lines.pop();
            for (const raw of lines) {
                const line = raw.trim().toLowerCase();
                if (line === 'down') onHotkeyDown();
                else if (line === 'up') onHotkeyUp();
            }
        });
        proc.stderr.setEncoding('utf8');
        proc.stderr.on('data', (chunk) => {
            if (ahkProc !== proc) return;
            const msg = String(chunk).trim();
            if (msg) log(`hotkey: AHK ${msg}`);
        });
        proc.on('exit', (code) => {
            if (ahkProc !== proc) return;
            ahkProc = null;
            log(`hotkey: AHK watcher exited (${code})`);
            releaseHeldHotkey(true);
        });
        proc.on('error', (err) => {
            if (ahkProc !== proc) return;
            ahkProc = null;
            log(`hotkey: AHK error: ${err.message}`);
            releaseHeldHotkey(true);
        });

        log(`hotkey armed: ${keys.join(' + ')} (${cfg.hotkeyMode})`);
    }

    function startAhk() {
        stopAhk();
        if (!cfg.hotkey || !String(cfg.hotkey).trim()) return;
        // Give the killed watcher time to release hotkey.runtime.ahk without
        // blocking the proxy (the old sleepSync stalled packets for 80ms).
        const gen = ahkStartGen;
        ahkStartTimer = mod.setTimeout(() => {
            ahkStartTimer = null;
            if (gen !== ahkStartGen) return;
            spawnAhk();
        }, 80);
    }

    function onHotkeyDown() {
        const now = Date.now();
        if (now - lastHotkeyAt < 80) return;
        lastHotkeyAt = now;
        if (cfg.hotkeyMode === 'hold') {
            hotkeyHeldOn = true;
            setEnabled(true, 'hotkey/hold');
        } else {
            setEnabled(!cfg.enabled, 'hotkey/toggle');
        }
    }
    function onHotkeyUp() {
        if (hotkeyHeldOn) {
            hotkeyHeldOn = false;
            setEnabled(false, 'hotkey/hold');
        }
    }

    // ----- chat commands -----
    // Any command may change settings; keep an open GUI in sync so its next
    // save cannot write the old values back.
    mod.command.add(['spd', 'speedhack'], (...args) => {
        try { handleCommand(...args); } finally { pushUiConfig(); }
    });

    function handleCommand(...args) {
        const sub = (args[0] || '').toLowerCase();

        if (sub === '') { setEnabled(!cfg.enabled, 'cmd/toggle'); return; }
        if (sub === 's') {
            const fm = cfg.fieldMultipliers || {};
            const fmt = (v) => (v === null || v === undefined) ? '(master)' : v;
            const srv = currentServer();
            log(`enabled=${cfg.enabled} multiplier=${cfg.multiplier} combat=${cfg.autoDisableInCombat} ind=${cfg.showIndicator} item=${cfg.triggerItemId} hotkey=${cfg.hotkey || '(none)'} mode=${cfg.hotkeyMode} loctype=${currentGroundLocType()} flytype=${cfg.flyLocType} mounted=${isMountedNow()}`);
            log(`movement: walk=${fmt(fm.walkSpeed)} run=${fmt(fm.runSpeed)}`);
            log(`fly: rewrite=${flyRewriteActive() ? 'on' : 'off'} cruise=${Math.round(flyCruise())} gap=${Math.round(flyGap())}${landing ? ' (landing catch-up)' : ''}`);
            log(`server=${srv.label || srv.name || '?'} id=${srv.id != null ? srv.id : '?'} host=${srv.host || '?'} kind=${srv.kind}`);
            if (diag.lastReplayErr) log(`last replay error: ${diag.lastReplayErr}`);
            return;
        }
        if (sub === 'on')  return setEnabled(true,  'cmd');
        if (sub === 'off') return setEnabled(false, 'cmd');

        if (sub === 'mult') {
            const v = parseFloat(args[1]);
            if (isNaN(v) || v < MIN_MULTIPLIER || v > MAX_MULTIPLIER) {
                return log(`usage: spd mult <${MIN_MULTIPLIER}..${MAX_MULTIPLIER}>`);
            }
            cfg.multiplier = v;
            if (cfg.enabled) replayCachedMoveAt();
            broadcastUiState();
            persistSettings();
            return log(`multiplier=${v}`);
        }

        // Per-field overrides: walk, run. Use "off" to clear.
        // Examples: spd walk 1.5 | spd run 4
        if (sub === 'walk' || sub === 'run') {
            const fieldKey = sub + 'Speed';
            cfg.fieldMultipliers = cfg.fieldMultipliers || {};
            const arg = (args[1] || '').toLowerCase();
            if (arg === 'off' || arg === 'null' || arg === '') {
                cfg.fieldMultipliers[fieldKey] = null;
                if (cfg.enabled) replayCachedMoveAt();
                persistSettings();
                return log(`${fieldKey}=null (uses master multiplier ${cfg.multiplier})`);
            }
            const v = parseFloat(arg);
            if (isNaN(v) || v < MIN_MULTIPLIER || v > MAX_MULTIPLIER) {
                return log(`usage: spd ${sub} <${MIN_MULTIPLIER}..${MAX_MULTIPLIER}|off>`);
            }
            cfg.fieldMultipliers[fieldKey] = v;
            if (cfg.enabled) replayCachedMoveAt();
            persistSettings();
            return log(`${fieldKey}=${v}`);
        }

        if (sub === 'preset') {
            const name = (args[1] || '').toLowerCase();
            if (!name) {
                const presets = cfg.presets || {};
                log(`presets: ${Object.entries(presets).map(([k, v]) => `${k}=${v}x`).join(', ') || '(none)'}`);
                return;
            }
            if (!applyPreset(name)) {
                return log(`unknown preset "${name}". try: ${Object.keys(cfg.presets || {}).join(' | ')}`);
            }
            return log(`preset=${name} multiplier=${cfg.multiplier}`);
        }

        if (sub === 'combat') {
            cfg.autoDisableInCombat = !cfg.autoDisableInCombat;
            if (cfg.enabled && inCombat) replayCachedMoveAt();   // per-field gate applies the combat rule
            refreshIndicator();
            persistSettings();
            return log(`autoDisableInCombat=${cfg.autoDisableInCombat}`);
        }

        if (sub === 'ind') {
            const arg = args[1];
            if (arg !== undefined) {
                const id = parseInt(arg, 10);
                if (isNaN(id) || id <= 0) return log('usage: spd ind <abnormality id>');
                cfg.indicatorAbnormalityId = id;
                refreshIndicator();   // ends the old id before showing the new one
                persistSettings();
                return log(`indicatorAbnormalityId=${id}`);
            }
            cfg.showIndicator = !cfg.showIndicator;
            refreshIndicator();
            persistSettings();
            return log(`showIndicator=${cfg.showIndicator}`);
        }

        if (sub === 'item') {
            const id = parseInt(args[1], 10);
            if (isNaN(id) || id < 0 || id > 999999) return log('usage: spd item <0..999999>');
            cfg.triggerItemId = id;
            persistSettings();
            return log(`triggerItemId=${id}${id === 0 ? ' (disabled)' : ''}`);
        }

        if (sub === 'hotkey') {
            const key = (args[1] || '').trim();
            cfg.hotkey = key;
            startAhk();
            persistSettings();
            return log(key ? `hotkey="${key}" (re-armed)` : 'hotkey cleared');
        }
        if (sub === 'hotkeymode') {
            const m = (args[1] || '').toLowerCase();
            if (m !== 'toggle' && m !== 'hold') return log('usage: spd hotkeymode toggle|hold');
            if (m !== 'hold') releaseHeldHotkey(true);
            cfg.hotkeyMode = m;
            persistSettings();
            return log(`hotkeyMode=${m}`);
        }
        if (sub === 'uihotkey') {
            const raw = args.slice(1).join(' ').trim();
            if (!raw) return log(`uiHotkey=${uiHotkeyAccel() || '(off)'}${uiHotkeyRegistered ? '' : ' (not registered)'}`);
            cfg.uiHotkey = /^(off|none|-)$/i.test(raw) ? '' : raw;
            registerUiHotkey();
            persistSettings();
            if (!cfg.uiHotkey) return log('UI hotkey off (use spd ui)');
            return log(`uiHotkey=${cfg.uiHotkey}${uiHotkeyRegistered ? '' : ' (not registered)'}`);
        }
        if (sub === 'loctype') {
            const arg = (args[1] || '').toLowerCase();
            if (arg === '2' || arg === 'fall') setGroundLocType(2);
            else if (arg === 'off' || arg === 'original' || arg === 'real' || arg === 'none') setGroundLocType(-1);
            else if (arg) return log('usage: spd loctype 2|original');
            lockPacketTypes();
            try { if (typeof mod.saveSettings === 'function') mod.saveSettings(); } catch (_) {}
            broadcastUiState();
            return log(packetTypeStatus());
        }
        if (sub === 'flytest' || sub === 'jumptype') {
            lockPacketTypes();
            try { if (typeof mod.saveSettings === 'function') mod.saveSettings(); } catch (_) {}
            broadcastUiState();
            return log(packetTypeStatus());
        }
        if (sub === 'reloadhk') { startAhk(); return; }
        if (sub === 'ui')       { openUi(); return; }
        if (sub === 'reset') {
            // Defaults are off: put the client back to 1.0x first.
            if (cfg.enabled) {
                cfg.enabled = false;
                replayCachedMoveAt(1.0);
            }
            hotkeyHeldOn = false;
            applyFactorySettings();
            normalizeLoadedSettings();
            lockPacketTypes();
            persistSettings();
            refreshIndicator();
            startAhk();
            registerUiHotkey();
            broadcastUiState();
            return log('Settings reset to first-install defaults.');
        }

        if (sub === 'rl' || sub === 'reload') {
            const name = (mod.info && (mod.info.name || mod.info.rawName)) || 'speedhack';
            if (!mod.manager || typeof mod.manager.reload !== 'function') {
                return log('reload: use Toolbox Mods → Speedhack → reload');
            }
            log('reloading module — stay in the world...');
            const mgr = mod.manager;
            mod.setTimeout(() => {
                try { mgr.reload(name); } catch (e) {
                    try { console.error('[spd] module reload failed:', e); } catch (_) {}
                }
            }, 50);
            return;
        }

        if (sub === 'reloadcfg') {
            try {
                const raw = fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8');
                const parsed = JSON.parse(raw);
                const next = (parsed && parsed.data) ? parsed.data : parsed;
                if (!next || typeof next !== 'object') return log('reloadcfg: config.json missing "data" object');
                const wasEnabled = cfg.enabled;
                hotkeyHeldOn = false;
                for (const k of Object.keys(cfg)) delete cfg[k];
                Object.assign(cfg, next);
                normalizeLoadedSettings();
                lockPacketTypes();
                persistSettings();
                if (cfg.enabled || wasEnabled) replayCachedMoveAt();
                refreshIndicator();
                startAhk();
                registerUiHotkey();
                log(`reloadcfg: config.json reloaded (multiplier=${cfg.multiplier} hotkey=${cfg.hotkey || '(none)'})`);
            } catch (e) {
                log(`reloadcfg failed: ${e.message}`);
            }
            return;
        }

        log('cmds: spd | s | on | off | mult <n> | walk|run <n|off> | preset <name> | combat | ind [id] | item <id> | hotkey <k> | hotkeymode toggle|hold | reloadhk | ui | uihotkey [accel|off] | rl | reload | reloadcfg');
    }

    // ===== GUI window =====
    const DEFAULT_UI_HOTKEY = 'Control+Shift+S';
    function uiHotkeyAccel() {
        if (cfg.uiHotkey == null) return DEFAULT_UI_HOTKEY;
        return String(cfg.uiHotkey).trim();
    }

    // Electron global shortcuts are system-wide: while Toolbox runs, the key
    // stops reaching every other app. Blank cfg.uiHotkey turns it off.
    function registerUiHotkey() {
        unregisterUiHotkey();
        if (!electronMod || !electronMod.globalShortcut) return;
        const accel = uiHotkeyAccel();
        if (!accel) return;
        const gs = electronMod.globalShortcut;
        try {
            // Never take over a key another mod or connection registered.
            if (gs.isRegistered(accel)) {
                log(`UI hotkey ${accel} is already in use in Toolbox. Use spd ui, or spd uihotkey <key>.`);
                return;
            }
            if (gs.register(accel, toggleUi)) uiHotkeyRegistered = accel;
            else log(`UI hotkey ${accel} could not be registered (another app owns it).`);
        } catch (e) {
            log(`UI hotkey "${accel}": ${e.message}`);
        }
    }

    function unregisterUiHotkey() {
        if (!uiHotkeyRegistered) return;
        try { electronMod.globalShortcut.unregister(uiHotkeyRegistered); } catch (_) {}
        uiHotkeyRegistered = null;
    }

    const UI_MIN_W = 400;
    const UI_MIN_H = 480;
    const UI_DEFAULT_W = 540;
    const UI_DEFAULT_H = 920;

    function persistUiGeometry(win) {
        if (!win || win.isDestroyed()) return;
        const bounds = win.getBounds();
        if (!Number.isFinite(bounds.x) || !Number.isFinite(bounds.y)) return;
        cfg.uiX = bounds.x;
        cfg.uiY = bounds.y;
        if (bounds.width >= UI_MIN_W && bounds.height >= UI_MIN_H) {
            cfg.uiWidth = bounds.width;
            cfg.uiHeight = bounds.height;
        }
        persistSettings();
    }

    function savedUiBounds() {
        const bounds = {
            width: Math.max(UI_MIN_W, Number(cfg.uiWidth) || UI_DEFAULT_W),
            height: Math.max(UI_MIN_H, Number(cfg.uiHeight) || UI_DEFAULT_H),
        };
        if (Number.isFinite(cfg.uiX) && Number.isFinite(cfg.uiY)) {
            bounds.x = Math.round(cfg.uiX);
            bounds.y = Math.round(cfg.uiY);
        }
        return bounds;
    }

    function applySavedUiBounds(win) {
        if (!win || win.isDestroyed()) return;
        let bounds = savedUiBounds();
        const screen = electronMod && electronMod.screen;
        if (screen && bounds.x !== undefined) {
            const onScreen = screen.getAllDisplays().some((display) => {
                const area = display.workArea;
                return bounds.x < area.x + area.width - 80
                    && bounds.y < area.y + area.height - 80
                    && bounds.x + bounds.width > area.x + 80
                    && bounds.y + bounds.height > area.y + 80;
            });
            if (!onScreen) {
                bounds = { width: bounds.width, height: bounds.height };
            }
        }
        try { win.setBounds(bounds); } catch (_) {}
    }

    function toggleUi() {
        if (uiWindow && !uiWindow.isDestroyed()) closeUi();
        else openUi();
    }

    function openUi() {
        if (!electronMod || !electronMod.BrowserWindow) {
            log('UI: electron unavailable in this toolbox build');
            return;
        }
        if (uiWindow && !uiWindow.isDestroyed()) { uiWindow.focus(); return; }

        const { BrowserWindow, ipcMain } = electronMod;
        const saved = savedUiBounds();
        const winOpts = {
            width: saved.width,
            height: saved.height,
            minWidth: UI_MIN_W,
            minHeight: UI_MIN_H,
            resizable: true,
            maximizable: true,
            thickFrame: true,
            show: false,
            alwaysOnTop: true,
            skipTaskbar: false,
            title: 'Speedhack',
            backgroundColor: '#1b1d22',
            webPreferences: {
                nodeIntegration: true,
                contextIsolation: false,
                sandbox: false,
            },
        };
        if (saved.x !== undefined) {
            winOpts.x = saved.x;
            winOpts.y = saved.y;
        }
        const win = new BrowserWindow(winOpts);
        uiWindow = win;
        const wcId = win.webContents.id;
        // Geometry state belongs to this window, so a window that is still
        // closing can never reset or overwrite the state of a newer one.
        let geometryReady = false;
        let geometryTimer = null;
        const scheduleGeometry = () => {
            if (!geometryReady) return;
            if (geometryTimer) {
                try { mod.clearTimeout(geometryTimer); } catch (_) {}
            }
            geometryTimer = mod.setTimeout(() => {
                geometryTimer = null;
                persistUiGeometry(win);
            }, 250);
        };
        try {
            win.setResizable(true);
            win.setMaximizable(true);
            win.setMinimumSize(UI_MIN_W, UI_MIN_H);
        } catch (_) {}
        applySavedUiBounds(win);
        win.removeMenu();
        win.loadFile(path.join(__dirname, 'ui', 'index.html'));
        win.once('ready-to-show', () => {
            if (win.isDestroyed()) return;
            applySavedUiBounds(win);
            win.show();
            geometryReady = true;
        });

        // ipcMain is shared by every Toolbox connection (and every mod), so
        // only act on messages sent by this window.
        const fromWin = (evt) => !!(evt && evt.sender && evt.sender.id === wcId);

        const onRequest = (evt) => {
            if (!fromWin(evt)) return;
            pushUiConfig();
        };
        const onSave = (evt, incoming) => {
            if (!fromWin(evt)) return;
            if (!incoming || typeof incoming !== 'object') return;
            applyUiPatch(incoming);
        };
        const onToggle = (evt, on) => {
            if (!fromWin(evt)) return;
            setEnabled(!!on, 'ui');
        };
        const onReloadHk = (evt) => {
            if (!fromWin(evt)) return;
            startAhk();
        };
        const onPreset = (evt, name) => {
            if (!fromWin(evt) || typeof name !== 'string') return;
            applyPreset(name);
        };
        const onMult = (evt, v) => {
            if (!fromWin(evt)) return;
            const n = clampMultiplier(v);
            if (n === Number(cfg.multiplier)) return;
            cfg.multiplier = n;
            if (cfg.enabled) replayCachedMoveAt();
            broadcastUiState();
            schedulePersistSettings();   // slider drags: one disk write at the end
        };

        ipcMain.on('spd-request-config', onRequest);
        ipcMain.on('spd-save',            onSave);
        ipcMain.on('spd-toggle',          onToggle);
        ipcMain.on('spd-reloadhk',        onReloadHk);
        ipcMain.on('spd-preset',          onPreset);
        ipcMain.on('spd-mult',            onMult);

        win.on('move', scheduleGeometry);
        win.on('moved', scheduleGeometry);
        win.on('resize', scheduleGeometry);
        win.on('close', () => { if (geometryReady) persistUiGeometry(win); });
        win.on('closed', () => {
            if (geometryTimer) {
                try { mod.clearTimeout(geometryTimer); } catch (_) {}
                geometryTimer = null;
            }
            geometryReady = false;
            ipcMain.removeListener('spd-request-config', onRequest);
            ipcMain.removeListener('spd-save',            onSave);
            ipcMain.removeListener('spd-toggle',          onToggle);
            ipcMain.removeListener('spd-reloadhk',        onReloadHk);
            ipcMain.removeListener('spd-preset',          onPreset);
            ipcMain.removeListener('spd-mult',            onMult);
            if (uiWindow === win) uiWindow = null;
        });
    }

    function closeUi() {
        const win = uiWindow;
        uiWindow = null;
        if (!win || win.isDestroyed()) return;
        if (win.isVisible()) persistUiGeometry(win);
        try { win.close(); } catch (_) {}
    }

    // Settings the GUI may change through spd-save. The GUI sends only the
    // keys the user touched. enabled / multiplier have their own channels
    // (spd-toggle / spd-mult) and are never taken from a save.
    function sanitizeUiSetting(k, v) {
        switch (k) {
            case 'autoDisableInCombat':
            case 'showIndicator':
                return !!v;
            case 'indicatorAbnormalityId': {
                const n = Math.trunc(Number(v));
                return n > 0 ? n : undefined;
            }
            case 'triggerItemId': {
                const n = Math.trunc(Number(v));
                return (Number.isFinite(n) && n >= 0 && n <= 999999) ? n : undefined;
            }
            case 'hotkeyMode':
                return (v === 'hold' || v === 'toggle') ? v : undefined;
            case 'hotkey':
            case 'ahkPath':
            case 'uiHotkey':
                return v == null ? '' : String(v).trim();
            default:
                return undefined;
        }
    }

    function sanitizeFieldMultiplier(v) {
        if (v === null || v === undefined || v === '') return null;
        const n = Number(v);
        if (!Number.isFinite(n)) return undefined;
        return Math.max(MIN_MULTIPLIER, Math.min(MAX_MULTIPLIER, n));
    }

    function applyUiPatch(incoming) {
        const before = {
            hotkey: cfg.hotkey,
            hotkeyMode: cfg.hotkeyMode,
            ahkPath: cfg.ahkPath,
            uiHotkey: uiHotkeyAccel(),
            combat: cfg.autoDisableInCombat,
            fm: JSON.stringify(cfg.fieldMultipliers || {}),
        };
        const keys = [
            'autoDisableInCombat', 'showIndicator', 'indicatorAbnormalityId', 'triggerItemId',
            'hotkey', 'hotkeyMode', 'ahkPath', 'uiHotkey',
        ];
        for (const k of keys) {
            if (incoming[k] === undefined) continue;
            const v = sanitizeUiSetting(k, incoming[k]);
            if (v !== undefined) cfg[k] = v;
        }
        if (incoming.groundLocType !== undefined || incoming.flyLocType !== undefined) {
            if (incoming.groundLocType !== undefined) cfg.groundLocType = incoming.groundLocType;
            if (incoming.flyLocType !== undefined) cfg.flyLocType = incoming.flyLocType;
            lockPacketTypes();
        }
        if (incoming.presets && typeof incoming.presets === 'object') {
            const next = Object.assign({}, cfg.presets || {});
            for (const [name, v] of Object.entries(incoming.presets)) {
                if (Number.isFinite(Number(v))) next[name] = clampMultiplier(v);
            }
            cfg.presets = next;
        }
        if (incoming.fieldMultipliers && typeof incoming.fieldMultipliers === 'object') {
            const next = Object.assign({}, cfg.fieldMultipliers || {});
            for (const [k, v] of Object.entries(incoming.fieldMultipliers)) {
                const s = sanitizeFieldMultiplier(v);
                if (s !== undefined) next[k] = s;
            }
            delete next.gatherSpeed;
            cfg.fieldMultipliers = next;
        }
        persistSettings();

        // Only restart / re-send what this save actually changed.
        if (cfg.hotkey !== before.hotkey || cfg.hotkeyMode !== before.hotkeyMode || cfg.ahkPath !== before.ahkPath) {
            startAhk();
        }
        if (uiHotkeyAccel() !== before.uiHotkey) registerUiHotkey();
        const fmChanged = JSON.stringify(cfg.fieldMultipliers || {}) !== before.fm;
        const combatChanged = cfg.autoDisableInCombat !== before.combat;
        if (cfg.enabled && (fmChanged || (combatChanged && inCombat))) replayCachedMoveAt();
        refreshIndicator();
        pushUiConfig();
    }

    // Full settings snapshot for the GUI (on open, after a save, after any
    // chat command), followed by the live state.
    function pushUiConfig() {
        if (!uiWindow || uiWindow.isDestroyed()) return;
        try {
            const snapshot = JSON.parse(JSON.stringify(cfg));
            snapshot.uiHotkey = uiHotkeyAccel();
            uiWindow.webContents.send('spd-config', snapshot);
        } catch (_) {}
        broadcastUiState();
    }

    function broadcastUiState() {
        if (!uiWindow || uiWindow.isDestroyed()) return;
        try {
            uiWindow.webContents.send('spd-state', {
                enabled: cfg.enabled,
                multiplier: cfg.multiplier,
                groundLocType: currentGroundLocType(),
                flyLocType: Number(cfg.flyLocType) === -1 ? -1 : 7,
                server: guiServerInfo(),
            });
        } catch (_) {}
    }

    // ===== boot =====
    if (cfg.hotkey && cfg.hotkey.trim()) startAhk();
    registerUiHotkey();
    grabGameId();
    loadRuntimeCache();
    syncMountedFromGame();
    announceCurrentServer();
    // Do not inject cached stat/move packets or fake buffs at construct time
    // during login — a stale STAT_UPDATE drops the client. Mid-session reload
    // is safe: we are already in the world with this character's cache.
    if (alreadyInWorld() && lastStatUpdate && lastStatUpdate.runSpeed != null) {
        statsFromThisConnection = true;
        if (cfg.enabled) {
            mod.setTimeout(() => {
                if (!cfg.enabled) return;
                replayCachedMoveAt();
                refreshIndicator();
            }, 150);
        }
    }

    this.destructor = () => {
        for (const t of [landSpeedRestoreTimer, indicatorTimer, cacheSaveTimer]) {
            if (t) { try { mod.clearTimeout(t); } catch (_) {} }
        }
        landSpeedRestoreTimer = null;
        indicatorTimer = null;
        cacheSaveTimer = null;
        // A landing catch-up still holding the ground packet: send it now.
        try { finishLanding(); } catch (_) {}
        saveRuntimeCache();
        try { if (indicatorShownId) sendIndicator(false, indicatorShownId); } catch (_) {}
        indicatorShownId = 0;
        try { replayCachedMoveAt(1.0); } catch (_) {}
        // The 1.0x replay may have queued a retry; nothing may run after unload.
        if (replayRetryTimer) {
            try { mod.clearTimeout(replayRetryTimer); } catch (_) {}
            replayRetryTimer = null;
        }
        replayRetryForce = undefined;
        stopAhk(false);
        unregisterUiHotkey();
        closeUi();
        if (persistTimer) persistSettings();
        mod.command.remove(['spd', 'speedhack']);
    };
};
