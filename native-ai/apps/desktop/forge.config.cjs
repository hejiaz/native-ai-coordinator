const path = require('node:path');
const { FuseV1Options, FuseVersion } = require('@electron/fuses');
const { adHocSignApps } = require('./build/ad-hoc-sign.cjs');

module.exports = {
  packagerConfig: {
    asar: true,
    appBundleId: 'com.nativeai.coordinator',
    // The packager adds the platform's extension; build/icon/make-icns.sh regenerates icon.icns from icon.svg.
    icon: path.resolve(__dirname, 'build/icon/icon'),
    // @electron/packager takes string paths only and copies each under its basename: Resources/extension.
    extraResource: [path.resolve(__dirname, '../../packages/native-bridge/extension')],
  },
  rebuildConfig: {},
  // Distributed as a personal-use download: no Developer ID signing or notarization, only an ad-hoc signature.
  // postPackage runs after plugin-fuses rewrites the binary, so the signature covers the flipped fuses.
  hooks: {
    postPackage: async (_config, { platform, outputPaths }) => adHocSignApps(platform, outputPaths),
  },
  makers: [
    { name: '@electron-forge/maker-zip', platforms: ['darwin'] },
    { name: '@electron-forge/maker-dmg', config: { format: 'ULFO' } },
  ],
  plugins: [
    {
      name: '@electron-forge/plugin-vite',
      config: {
        build: [
          { entry: 'main/electron-entry.ts', config: 'vite.main.config.ts', target: 'main' },
          { entry: 'preload/electron-entry.ts', config: 'vite.preload.config.ts', target: 'preload' },
          { entry: 'main/coordinator-worker.ts', config: 'vite.worker.config.ts', target: 'main' },
        ],
        renderer: [
          { name: 'main_window', config: 'vite.renderer.config.ts' },
          // Phone remote bundle; served only by the opt-in loopback remote server, never loaded in a window.
          { name: 'remote_control', config: 'vite.remote.config.ts' },
        ],
      },
    },
    {
      // Without these, any local process could run code as the app, including reading its safeStorage secrets.
      // The Chrome native host therefore runs as the app's own --native-messaging-host mode, not as Node.
      name: '@electron-forge/plugin-fuses',
      config: {
        version: FuseVersion.V1,
        [FuseV1Options.RunAsNode]: false,
        [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
        [FuseV1Options.EnableNodeCliInspectArguments]: false,
        [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
        [FuseV1Options.OnlyLoadAppFromAsar]: true,
        [FuseV1Options.EnableCookieEncryption]: true,
        [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
      },
    },
  ],
};
