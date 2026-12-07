import { createRoot } from 'react-dom/client';

import { createNativeAIBridge, installNativeAIBridge } from '../../preload/api.ts';
import { createHttpTransport, type HttpTransportOptions } from './http-transport.ts';
import { RemoteApp, type RemotePairing } from './remote-app.tsx';
import '../styles.css';
import '../styles/remote.css';

// EventSource only reads `data` from each MessageEvent here, so the narrower structural type is sufficient.
const EventSourceImpl = window.EventSource as unknown as HttpTransportOptions['EventSource'];
const transport = createHttpTransport({ fetch: window.fetch.bind(window), EventSource: EventSourceImpl });
// The same `window.nativeAI` seam the desktop preload provides, backed by same-origin HTTP instead of IPC.
installNativeAIBridge({
  exposeInMainWorld: (key, value) => {
    Object.defineProperty(window, key, { value, writable: false, configurable: false, enumerable: false });
  },
}, createNativeAIBridge(transport));

// Development-only visual fixture, as in the desktop renderer: fake-provider reads and a pre-paired (or unpaired) device.
const search = new URLSearchParams(window.location.search);
const fixtureModule = import.meta.env.DEV && search.has('fixture') ? await import('../development/visual-fixture.ts') : undefined;
const fixture = fixtureModule?.createVisualFixture(window.location.search);
const theme = search.get('theme');
if (fixture) document.documentElement.dataset.visualFixture = 'true';
if (fixture && (theme === 'light' || theme === 'dark')) document.documentElement.dataset.theme = theme;
const fixtureSession = { deviceId: 'device:fixture', csrfToken: 'fixture' };
const fixturePairing: RemotePairing = {
  session: async () => search.get('fixture') === 'remote-pairing' ? undefined : fixtureSession,
  pair: async () => fixtureSession,
  onUnpaired: () => () => {},
  onReconnect: () => () => {},
  onRefused: () => () => {},
};

const root = document.getElementById('root');
if (!root) throw new Error('remote root is missing');
createRoot(root).render(fixture
  ? <RemoteApp api={fixture.api} transport={fixturePairing} />
  : <RemoteApp api={window.nativeAI} transport={transport} />);
