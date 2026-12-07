import {
  app, autoUpdater, BrowserWindow, clipboard, dialog, ipcMain, net, powerMonitor, powerSaveBlocker, protocol, safeStorage, session, shell,
  utilityProcess,
} from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { extensionFolder, publishExtension } from '@native-ai/native-bridge';
import { createDesktopLifecycle } from './lifecycle/electron-lifecycle.ts';
import { startKeepAwake, type RunningKeepAwake } from './lifecycle/keep-awake.ts';
import { createRuntimeClose } from './lifecycle/runtime-close.ts';
import { confirmDesktopQuit } from './lifecycle/quit-confirmation.ts';
import { privateRoots, redactedMessage } from './security/redacted-message.ts';
import { createDesktopIpcReceiver } from './ipc/receiver.ts';
import { fakeProviderStatus } from './development/fake-provider-gate.ts';
import { chromeAuthority, installsChromeExtension } from './privileged/chrome.ts';
import { createAccountDetection, type AccountDetection } from './privileged/connect-detected.ts';
import {
  createPrivilegedDesktopFacade,
  type DesktopAuthorityAdapter,
  type PrivilegedDesktopFacade,
} from './privileged/service.ts';
import {
  appAssetPath, buildBrowserWindowSecurityPolicy, buildContentSecurityPolicy, decideNavigation, decidePermission,
  decidePopup,
} from './security/window-policy.ts';
import { createUtilityServiceFacade, type UtilityServiceFacade } from './ipc/utility-client.ts';
import { activateProductionBridge } from './providers/browser-bridge.ts';
import { installNativeMessagingHost, type InstallPlatform } from './providers/native-host-install.ts';
import { holdDesktopInstance, runAsNativeHostIfRequested } from './providers/native-host-mode.ts';
import { createDesktopUpdateController, type AutoUpdaterAdapter } from './lifecycle/updates.ts';
import { startRemoteControl } from './remote/control.ts';
import { createTailscalePublisher } from './remote/tailscale.ts';
import { ConnectionService } from '@native-ai/endpoint/connection';
import { providerConnectionManifests } from '@native-ai/endpoint/manifest';
import { detectOfficialClient } from './providers/client-detection.ts';
import { loginShellPath, utilityEnvironment } from './providers/login-shell-path.ts';
import {
  createWorkspaceBridgeCredentials,
  loadWorkspaceBridgeCredentials,
  replaceWorkspaceBridgeCredential,
  saveWorkspaceBridgeCredentials,
} from './workspace/mcp-credentials.ts';
import { createTemporaryWorkspace } from './workspace/file-access.ts';
import { removeWorkspaceBridgeAuthority } from './workspace/mcp-authority-cleanup.ts';

declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined;
declare const MAIN_WINDOW_VITE_NAME: string;
declare const NATIVE_AI_UPDATE_FEED_URL: string;

interface DesktopAppRuntime {
  facade: PrivilegedDesktopFacade;
  utility: UtilityServiceFacade;
  detection: AccountDetection;
  restoreUpdateGate(): Promise<void>;
  close(options: { unresponsive: boolean }): Promise<void>;
}

let mainWindow: BrowserWindow | null = null;
let appRuntime: DesktopAppRuntime | null = null;

export async function createWindow(): Promise<BrowserWindow> {
  const runtime = appRuntime ??= createAppRuntime(await loginShellPath());
  const preload = join(__dirname, 'preload.cjs');
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    ...buildBrowserWindowSecurityPolicy(preload, { development: !app.isPackaged }),
  });
  mainWindow = window;
  const appOrigin = MAIN_WINDOW_VITE_DEV_SERVER_URL ? new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL).origin : 'app://native-ai';
  const receiver = createDesktopIpcReceiver(runtime.facade, { appOrigin, webContentsId: window.webContents.id },
    failureRoots());
  const unsubscribe = runtime.utility.subscribe((event) => window.webContents.send('native-ai:event', event));
  const unsubscribeDetection = runtime.detection.subscribe((event) =>
    window.webContents.send('native-ai:event', event));
  ipcMain.handle('native-ai:command', (event, value) => receiver.handleCommand(ipcSender(event), value));
  ipcMain.handle('native-ai:read', (event, value) => receiver.handleRead(ipcSender(event), value));
  // Attached before loading: a failed load must still release the handlers when its window closes.
  window.on('closed', () => {
    unsubscribe();
    unsubscribeDetection();
    ipcMain.removeHandler('native-ai:command');
    ipcMain.removeHandler('native-ai:read');
    if (mainWindow === window) mainWindow = null;
  });
  window.webContents.setWindowOpenHandler(({ url }) => decidePopup(url));
  window.webContents.on('will-navigate', (event, url) => {
    if (decideNavigation(url, appOrigin) === 'deny') event.preventDefault();
  });
  session.defaultSession.setPermissionRequestHandler(
    (_contents, permission, callback) => callback(decidePermission(permission)),
  );
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => callback({
    responseHeaders: {
      ...details.responseHeaders,
      'Content-Security-Policy': [buildContentSecurityPolicy()],
    },
  }));
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) await window.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  else await window.loadURL('app://native-ai/index.html');
  return window;
}

function ipcSender(event: IpcMainInvokeEvent) {
  return {
    frameUrl: event.senderFrame?.url ?? '', isMainFrame: event.senderFrame !== null && event.senderFrame === event.sender.mainFrame,
    webContentsId: event.sender.id,
  };
}

function requireMainWindow(purpose: string): BrowserWindow {
  const window = mainWindow;
  if (!window || window.isDestroyed()) throw new Error(`no desktop window is available for ${purpose}`);
  return window;
}

const nativeHostLocation = () => ({
  platform: process.platform as InstallPlatform, browser: 'chrome' as const,
  // $HOME, the home the keychain and the bridge's sockets are found under; Electron's own reads the account's.
  homeDir: homedir(), userDataDir: app.getPath('userData'),
});
const nativeHostInstall = () => ({ ...nativeHostLocation(), appExecutable: process.execPath });
/** The home and data folders, which a failure this process shows names but never shows. */
const failureRoots = () => privateRoots(app.getPath('userData'));
/** Installs the native host and publishes the bundled extension to the folder Chrome loads it from. */
async function installExtension(): Promise<void> {
  await installNativeMessagingHost(nativeHostInstall());
  // Chrome loads the published copy, which an install of the app never empties.
  const folder = extensionFolder(app.getPath('userData'));
  await publishExtension(join(process.resourcesPath, 'extension'), folder);
}

function createAppRuntime(loginPath: string | undefined): DesktopAppRuntime {
  const fakeProvider = fakeProviderStatus({
    buildFlavor: MAIN_WINDOW_VITE_DEV_SERVER_URL ? 'development' : 'production',
    isPackaged: app.isPackaged,
    argv: process.argv,
  });
  const worker = utilityProcess.fork(join(__dirname, 'coordinator-worker.cjs'), [], {
    serviceName: 'Native AI Coordinator',
    // The utility and every client, job and Git command it starts search the login shell's PATH.
    env: utilityEnvironment(process.env, app.getPath('userData'), loginPath),
  });
  void Promise.all([
    activateProductionBridge(app.getPath('userData'), safeStorage),
    loadWorkspaceBridgeCredentials(app.getPath('userData'), safeStorage)
      .then((value) => ({ status: 'ready' as const, value }))
      .catch(() => ({ status: 'failed' as const, detail: 'workspace bridge bootstrap failed' })),
  ]).then(([productionBridge, workspaceBridges]) => {
    worker.postMessage({
      kind: 'bootstrap',
      value: { fakeProviderEnabled: fakeProvider.enabled, productionBridge, workspaceBridges },
    });
  }).catch(() => {
    worker.postMessage({
      kind: 'bootstrap',
      value: {
        fakeProviderEnabled: fakeProvider.enabled,
        productionBridge: { status: 'failed', detail: 'native bridge bootstrap failed' },
        workspaceBridges: { status: 'failed', detail: 'workspace bridge bootstrap failed' },
      },
    });
  });
  const utility = createUtilityServiceFacade(worker);
  const updates = createDesktopUpdateController(
    autoUpdater as unknown as AutoUpdaterAdapter,
    utility,
    { packaged: app.isPackaged, feedUrl: NATIVE_AI_UPDATE_FEED_URL || undefined },
  );
  void updates.start().catch((error) => {
    dialog.showErrorBox('Unable to check for updates', redactedMessage(error, failureRoots()));
  });
  const connections = new ConnectionService({
    providers: providerConnectionManifests(),
    launcher: { openExternal: async (url) => { await shell.openExternal(url); } },
  });
  const authority: DesktopAuthorityAdapter = {
    keepingAwake: () => keepingAwake?.holding() ?? false,
    chooseDirectory: async (purpose, startAt) => {
      const selection = await dialog.showOpenDialog(requireMainWindow('folder selection'), {
        title: { workspace: 'Choose a workspace', export_destination: 'Choose an export destination',
          agent_folder: 'Choose where Claude Code and Codex start' }[purpose],
        ...startAt ? { defaultPath: startAt } : {},
        properties: ['openDirectory', 'createDirectory'],
      });
      return selection.canceled ? undefined : selection.filePaths[0];
    },
    createTemporaryWorkspace: () => createTemporaryWorkspace(app.getPath('userData')),
    chooseExecutable: async () => {
      const selection = await dialog.showOpenDialog(requireMainWindow('executable selection'), {
        title: 'Choose an executable for a local job template',
        properties: ['openFile'],
      });
      return selection.canceled ? undefined : selection.filePaths[0];
    },
    chooseWorkspaceFiles: async () => {
      const selection = await dialog.showOpenDialog(requireMainWindow('file selection'), {
        title: 'Attach files from the selected workspace',
        properties: ['openFile', 'multiSelections'],
      });
      return selection.canceled ? [] : selection.filePaths;
    },
    revealFile: async (path) => { shell.showItemInFolder(path); },
    openFile: async (path) => {
      const error = await shell.openPath(path);
      if (error) throw new Error(`operating system refused to open the artifact: ${error}`);
    },
    openExternalUrl: (url) => shell.openExternal(url),
    ...chromeAuthority({
      platform: process.platform, packaged: app.isPackaged, installExtension,
      extensionFolder: extensionFolder(app.getPath('userData')),
      copyText: (text) => clipboard.writeText(text),
      beginOnboarding: async (providerId, method) => { await connections.beginOnboarding(providerId, method); },
    }),
    detectOfficialClient: (providerId) => detectOfficialClient(providerId),
    chooseOfficialClient: async () => {
      const selection = await dialog.showOpenDialog(requireMainWindow('client selection'), {
        title: 'Choose the unmodified official client executable',
        properties: ['openFile'],
      });
      return selection.canceled ? undefined : selection.filePaths[0];
    },
    configureWorkspaceBridge: async (workspaceId, connectionId, enabled) => {
      const userDataDir = app.getPath('userData');
      const current = await loadWorkspaceBridgeCredentials(userDataDir, safeStorage);
      const existing = current.find((binding) =>
        binding.workspaceId === workspaceId && binding.connectionId === connectionId);
      const replacement = enabled ? existing ?? createWorkspaceBridgeCredentials(workspaceId, connectionId) : undefined;
      const next = replaceWorkspaceBridgeCredential(current, replacement, workspaceId, connectionId);
      await saveWorkspaceBridgeCredentials(userDataDir, safeStorage, next);
      try {
        return await utility.internal({
          kind: 'configure_workspace_bridge', workspaceId, connectionId, enabled,
          ...(replacement ? { bearerToken: replacement.bearerToken, pathSecret: replacement.pathSecret } : {}),
        });
      } catch (error) {
        await saveWorkspaceBridgeCredentials(userDataDir, safeStorage, current);
        throw error;
      }
    },
    removeWorkspaceBridgeAuthority: async (workspaceId) => removeWorkspaceBridgeAuthority(
      app.getPath('userData'),
      safeStorage,
      workspaceId,
      {
        set: async (binding, enabled) => {
          await utility.internal({
            kind: 'configure_workspace_bridge',
            workspaceId: binding.workspaceId,
            connectionId: binding.connectionId,
            enabled,
            ...(enabled ? {
              bearerToken: binding.bearerToken,
              pathSecret: binding.pathSecret,
            } : {}),
          });
        },
      },
    ),
    // The utility stops a removed connection's workspace bridges; main forgets their secrets.
    forgetConnectionBridges: async (connectionId) => {
      const userDataDir = app.getPath('userData');
      const current = await loadWorkspaceBridgeCredentials(userDataDir, safeStorage);
      const retained = current.filter((binding) => binding.connectionId !== connectionId);
      if (retained.length !== current.length) await saveWorkspaceBridgeCredentials(userDataDir, safeStorage, retained);
      return current.length - retained.length;
    },
    ...(updates.enabled ? { applyUpdate: () => updates.apply() } : {}),
    appVersion: app.getVersion(),
  };
  // Main alone decides when accounts are detected: now, at launch, whether or not a window opens, then on the owner's
  // Check, and again for the pages that did not answer.
  const detection = createAccountDetection(utility, authority);
  void detection.run().catch(() => {});
  const facade = createPrivilegedDesktopFacade(utility, authority, Date.now, detection);
  const remote = startRemoteControl({ stateDir: app.getPath('userData'), facade, events: utility, staticRoot: join(__dirname, '../renderer/remote_control'),
    publish: createTailscalePublisher({ path: loginPath }) });
  return {
    facade: remote.facade,
    utility,
    detection,
    restoreUpdateGate: () => updates.restoreInstall(),
    close: createRuntimeClose({ updates, remote, utility, worker }),
  };
}

let lifecycle: ReturnType<typeof createDesktopLifecycle> | undefined;
let networkMonitor: NodeJS.Timeout | undefined;
let keepingAwake: RunningKeepAwake | undefined;

function startDesktopApp(): void {
  if (!holdDesktopInstance(() => { void showDesktopWindow(); })) return;
  protocol.registerSchemesAsPrivileged([{
    scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false },
  }]);

  autoUpdater.on('before-quit-for-update', () => { lifecycle?.beginUpdateQuit(); });

  app.whenReady().then(async () => {
    if (!MAIN_WINDOW_VITE_DEV_SERVER_URL) {
      const rendererRoot = resolve(join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}`));
      protocol.handle('app', async (request) => {
        const asset = await appAssetPath(rendererRoot, request.url);
        return asset ? net.fetch(pathToFileURL(asset).toString()) : new Response(null, { status: 404 });
      });
    }
    const runtime = appRuntime ??= createAppRuntime(await loginShellPath());
    const reportInterruptionError = (error: unknown) => {
      if (runtime.utility.unavailable()) return; // Nothing to pause or reconcile; quit and reads report the cause.
      dialog.showErrorBox('Unable to reconcile native activity', redactedMessage(error, failureRoots()));
    };
    const startMonitors = () => {
      networkMonitor = setInterval(() => {
        void lifecycle?.networkChanged(net.isOnline()).catch(reportInterruptionError);
      }, 5_000);
      networkMonitor.unref?.();
      keepingAwake = startKeepAwake(runtime.utility, powerSaveBlocker);
    };
    lifecycle = createDesktopLifecycle({
      platform: process.platform,
      windowCount: () => BrowserWindow.getAllWindows().length,
      createWindow: async () => { await createWindow(); },
      requestQuit: () => app.quit(),
      inspectQuitImpact: () => runtime.facade.read({
        requestId: `quit-impact:${crypto.randomUUID()}`, read: 'quit_impact', params: {},
      }).catch((error: unknown) => {
        // A runtime that never started or has exited holds no local jobs; quitting must stay possible.
        if (runtime.utility.unavailable()) return { localJobIds: [], unobservedSessionIds: [] };
        throw error;
      }),
      confirmQuit: (impact) => confirmDesktopQuit(impact, mainWindow),
      pauseRuntimeForInterruption: async () => {
        await runtime.utility.internal({ kind: 'pause_runtime_for_interruption' });
      },
      reconcileRuntimeAfterInterruption: async () => {
        await runtime.utility.internal({ kind: 'reconcile_runtime_after_interruption' });
      },
      closeRuntime: async (options) => {
        keepingAwake?.stop();
        keepingAwake = undefined;
        if (networkMonitor) clearInterval(networkMonitor);
        networkMonitor = undefined;
        await runtime.close(options).catch((error: unknown) => {
          startMonitors(); // The app stays open, so keep-awake and interruption detection must resume.
          throw error;
        });
      },
      restoreUpdateGate: () => runtime.restoreUpdateGate(),
      reportQuitError: (error) => dialog.showErrorBox('Unable to quit safely', redactedMessage(error, failureRoots())),
    }, true);
    powerMonitor.on('suspend', () => { void lifecycle?.suspend().catch(reportInterruptionError); });
    powerMonitor.on('resume', () => {
      void (async () => {
        const activeLifecycle = lifecycle;
        if (!activeLifecycle) return;
        await activeLifecycle.networkChanged(net.isOnline());
        await activeLifecycle.resume();
      })().catch(reportInterruptionError);
    });
    startMonitors();
    // Installed at every start, pointing at the app's current path: the extension answers identify through it before
    // any account is connected, so connecting a browser account needs no setup step; and the folder setup shows is
    // there before Copy is pressed.
    if (installsChromeExtension(process.platform, app.isPackaged)) void installExtension()
      .catch((error) => dialog.showErrorBox('Unable to install the Chrome extension',
        redactedMessage(error, failureRoots())));
    await lifecycle.networkChanged(net.isOnline());
    await lifecycle.activate();
  });
  app.on('activate', () => { void showDesktopWindow(); });
  app.on('window-all-closed', () => { lifecycle?.windowAllClosed(); });
  app.on('before-quit', (event) => { void lifecycle?.beforeQuit(event); });
}

async function showDesktopWindow(): Promise<void> {
  try {
    await lifecycle?.activate();
    const window = mainWindow;
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  } catch (error) {
    dialog.showErrorBox('Unable to open Native AI Coordinator', redactedMessage(error, failureRoots()));
  }
}

if (!runAsNativeHostIfRequested(process.argv)) startDesktopApp();
