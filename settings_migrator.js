// Migrates config.json forward when settingsVersion in module.json changes.
// Toolbox (bin/mod.js) calls migrator(fromVersion, toVersion, settings):
//   fromVersion === null      → no config file yet (or it was corrupt)
//   fromVersion === undefined → legacy file without a { version, data } wrapper
//   otherwise                 → the version stored in config.json
// The user's prior values are merged onto the current defaults.
module.exports = function migrate(fromVersion, _toVersion, oldSettings) {
    const from = Number(fromVersion) || 0;
    const prior = (oldSettings && typeof oldSettings === 'object') ? oldSettings : {};
    const defaults = {
        enabled: false,
        multiplier: 1.0,
        fieldMultipliers: {
            walkSpeed:  null,
            runSpeed:   null,
            mountSpeed: null,
            swimSpeed:  null,
        },
        autoDisableInCombat: false,
        showIndicator: true,
        indicatorAbnormalityId: 4620,
        triggerItemId: 0,
        hotkey: '-',
        hotkeyMode: 'toggle',
        ahkPath: '%ProgramFiles%\\AutoHotkey\\v2\\AutoHotkey64.exe',
        uiHotkey: 'Control+Shift+S',
        uiX: null,
        uiY: null,
        uiWidth: 540,
        uiHeight: 920,
        presets: {
            walk:   1.5,
            jog:    2.5,
            sprint: 4.0,
            dash:   6.0,
            yeet:   10.0,
        },
        // Packet ticks: 2 (ground) / 4 (flying) = rewrite, -1 = original client type.
        flyLocType: -1,
        groundLocType: 2,
        // Drop real falls (C_PLAYER_LOCATION type 2 and 10) so there is no fall
        // damage, the same as proxy-menu / Teleport do.
        noFallDamage: true,
    };
    const merged = Object.assign({}, defaults, prior);
    if (from < 11) {
        merged.groundLocType = 2;
    }
    if (from < 12) {
        merged.multiplier = 1;
        merged.flyLocType = -1;
    }
    // Old fly-inject modes and jump types (gone since 2.68).
    delete merged.flyLocInject;
    delete merged.flyLocFoot8;
    delete merged.flyLocFoot3;
    delete merged.flyLocFoot7;
    delete merged.flyLocMode;
    delete merged.jumpLocType;
    delete merged.rampMs;
    delete merged.safeScoreLimit;
    delete merged.safeCooldownMs;
    delete merged.forgeBurstMs;
    delete merged.forgeQuietMs;
    delete merged.safeMode;
    delete merged.useServerConfig;
    delete merged.serverConfigPath;
    delete merged.serverConfigPaths;
    delete merged.serverConfigSearchRoots;
    delete merged.serverConfigShares;
    delete merged.knownServers;
    merged.presets = Object.assign({}, defaults.presets, prior.presets || {});
    merged.fieldMultipliers = Object.assign({}, defaults.fieldMultipliers, prior.fieldMultipliers || {});
    delete merged.fieldMultipliers.gatherSpeed;
    return merged;
};
