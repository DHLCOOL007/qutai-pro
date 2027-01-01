const fs = require('fs');
const path = require('path');
const { withEntitlementsPlist, withFinalizedMod, withInfoPlist } = require('expo/config-plugins');

/**
 * Free-Apple-ID sideloading (SideStore / AltStore / LiveContainer): strip every paid-Apple-Developer-only
 * iOS entitlement from the generated entitlements plist so a free provisioning profile can sign the app
 * with zero entitlement errors. This build is own-key only (EXPO_PUBLIC_PRO_MODE=off), so none of these
 * capabilities are used: Push Notifications (aps-environment; expo-notifications already runs with
 * enableRemoteNotifications:false for local notifications), Sign in with Apple, App Attest/DeviceCheck,
 * Associated Domains, iCloud/CloudKit, App Groups, HealthKit, HomeKit, CarPlay, NFC, VPN, network
 * extensions, and keychain access groups. Core WebView, SecureStore/Keychain (default access group),
 * camera/mic and normal browser storage are untouched.
 *
 * Ordering (verified against @expo/config-plugins withMod/mod-compiler): mods execute in
 * reverse registration order, so listing this plugin FIRST in app.json makes its
 * entitlements/infoPlist actions run LAST among user mods, just before the provider writes
 * the files. A finalized mod (precedence: runs after every other mod) then strips/asserts
 * the generated .entitlements file on disk as post-mod safety.
 */
const STRIPPED_ENTITLEMENTS = [
  'aps-environment',
  'com.apple.developer.applesignin',
  'com.apple.developer.devicecheck.appattest-environment',
  'com.apple.developer.associated-domains',
  'com.apple.developer.icloud-container-identifiers',
  'com.apple.developer.icloud-services',
  'com.apple.developer.ubiquity-container-identifiers',
  'com.apple.developer.ubiquity-kvstore-identifier',
  'com.apple.security.application-groups',
  'keychain-access-groups',
  'com.apple.developer.healthkit',
  'com.apple.developer.healthkit.access',
  'com.apple.developer.homekit',
  'com.apple.developer.carplay-audio',
  'com.apple.developer.carplay-maps',
  'com.apple.developer.nfc.readersession.formats',
  'com.apple.developer.networking.vpn.api',
  'com.apple.developer.networking.networkextension',
  'com.apple.developer.networking.multipath',
  'com.apple.developer.siri',
  'com.apple.developer.in-app-payments',
  'com.apple.developer.usernotifications.communication',
  'com.apple.developer.usernotifications.time-sensitive',
];

module.exports = function withFreeSideload(config) {
  config = withEntitlementsPlist(config, (config) => {
    for (const key of STRIPPED_ENTITLEMENTS) delete config.modResults[key];
    return config;
  });
  // No remote-notification background mode either (local notifications still work without it).
  config = withInfoPlist(config, (config) => {
    if (Array.isArray(config.modResults.UIBackgroundModes)) {
      config.modResults.UIBackgroundModes = config.modResults.UIBackgroundModes.filter(
        (mode) => mode !== 'remote-notification',
      );
      if (!config.modResults.UIBackgroundModes.length) delete config.modResults.UIBackgroundModes;
    }
    return config;
  });
  // Post-mod safety: finalized mods run after all other mods; strip any paid entitlement
  // that survived in the generated file and fail prebuild if one cannot be removed.
  config = withFinalizedMod(config, ['ios', async (config) => {
    const iosDir = path.join(config.modRequest.projectRoot, 'ios');
    for (const file of findEntitlements(iosDir)) {
      let text = fs.readFileSync(file, 'utf8');
      for (const key of STRIPPED_ENTITLEMENTS) text = stripPlistKey(text, key);
      const remaining = STRIPPED_ENTITLEMENTS.filter((key) => text.includes(`<key>${key}</key>`));
      if (remaining.length) throw new Error(`Paid entitlements survived prebuild in ${file}: ${remaining.join(', ')}`);
      fs.writeFileSync(file, text);
    }
    return config;
  }]);
  return config;
};

function findEntitlements(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'Pods' && entry.name !== 'build') out.push(...findEntitlements(full));
    else if (entry.isFile() && entry.name.endsWith('.entitlements')) out.push(full);
  }
  return out;
}

/** Removes one top-level <key> entry (and its value element) from a plist document. */
function stripPlistKey(text, key) {
  const marker = `<key>${key}</key>`;
  let at = text.indexOf(marker);
  while (at !== -1) {
    const lineStart = text.lastIndexOf('\n', at) + 1;
    let i = at + marker.length;
    while (i < text.length && /\s/.test(text[i])) i++;
    const value = /^<(string|array|dict|true|false|integer|real|date|data)(\s[^>]*)?(\/>|>)/.exec(text.slice(i));
    if (!value) break;
    let end;
    if (value[3] === '/>') {
      end = i + value[0].length;
    } else {
      const close = `</${value[1]}>`;
      let depth = 1;
      let j = i + value[0].length;
      while (depth > 0) {
        const nextOpen = text.indexOf(`<${value[1]}`, j);
        const nextClose = text.indexOf(close, j);
        if (nextClose === -1) { depth = 0; j = text.length; break; }
        if (nextOpen !== -1 && nextOpen < nextClose) { depth++; j = nextOpen + value[1].length + 1; }
        else { depth--; j = nextClose + close.length; }
      }
      end = j;
    }
    while (end < text.length && (text[end] === ' ' || text[end] === '\t')) end++;
    if (text[end] === '\n') end++;
    text = text.slice(0, lineStart) + text.slice(end);
    at = text.indexOf(marker);
  }
  return text;
}
module.exports.stripPlistKey = stripPlistKey;
module.exports.STRIPPED_ENTITLEMENTS = STRIPPED_ENTITLEMENTS;
