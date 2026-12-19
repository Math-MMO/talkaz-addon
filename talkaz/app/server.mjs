// Entry point (npm start). Reads the environment, loads devices, starts the HTTP app.
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {loadConfig} from './src/server/config.mjs';
import {loadDevices, loadExcluded} from './src/core/devices.mjs';
import {createApp} from './src/server/app.mjs';
import {attachAdminChannel} from './src/server/admin.mjs';
import {showPanelOnce} from './src/server/ingress-panel.mjs';
import {VERSION} from './src/version.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const config = loadConfig(process.env);
const file = resolve(root, config.mode === 'demo' ? 'devices.example.json' : config.deviceFile);
// Demo mode forces the simulated connector whatever the file says.
const raw = JSON.parse(await readFile(file, 'utf8'));
// A new house has no devices.json (1.0.0): with the HA synchronisation on, an empty owner list is valid, the first synchronisation fills it.
const devices = loadDevices(raw, {connector: config.mode === 'demo' ? 'demo' : 'ha', allowEmpty: config.mode === 'ha' && config.deviceSync});
// devices.json holds the owner's settings; the server never writes it. With MODE=ha the active list is synchronised with HA (ADR 0007).
const app = createApp({config, devices, excluded: config.mode === 'demo' ? [] : loadExcluded(raw), log: m => console.error(m)});
const port = await app.listen();
console.log('Habitat Voice ' + VERSION + ' ' + config.mode + ' : http://' + config.host + ':' + port);

// First start of a new installation: show Talkaz in the Home Assistant sidebar, once (ingress-panel.mjs). Off the path of a command.
showPanelOnce({supervisor: config.supervisor, markFile: config.panelMarkFile, log: m => console.log(m)}).catch(() => {});

// Owner commands through the add-on stdin (HA Supervisor). Off unless ADMIN_STDIN=1.
if (process.env.ADMIN_STDIN === '1') attachAdminChannel(process.stdin, app.adminContext(), m => console.log(m));

for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, async () => { await app.close(); process.exit(0); });
