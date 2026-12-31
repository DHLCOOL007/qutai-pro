const { withEntitlementsPlist, withInfoPlist } = require('expo/config-plugins');

/**
 * Free-Apple-ID sideloading (SideStore / AltStore / LiveContainer): strip every paid-Apple-Developer-only
 * iOS entitlement from the generated entitlements plist so a free provisioning profile can sign the app
 * with zero entitlement errors. This build is own-key only (EXPO_PUBLIC_PRO_MODE=off), so none of these
 * capabilities are used: Push Notifications (aps-environment; expo-notifications already runs with
 * enableRemoteNotifications:false for local notifications), Sign in with Apple, App Attest/DeviceCheck,
 * Associated Domains, iCloud/CloudKit, App Groups, HealthKit, HomeKit, CarPlay, NFC, VPN, network
 * extensions, and keychain access groups. Core WebView, SecureStore/Keychain (default access group),
 * camera/mic and normal browser storage are untouched.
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
  return config;
};
module.exports.STRIPPED_ENTITLEMENTS = STRIPPED_ENTITLEMENTS;
