import {create as createDemo} from './demo.mjs';
import {create as createHa} from './homeassistant.mjs';

export function createConnector(name, options = {}) {
  if (name === 'demo') return createDemo(options);
  if (name === 'ha') return createHa(options);
  throw Error('Connecteur inconnu : ' + name);
}
