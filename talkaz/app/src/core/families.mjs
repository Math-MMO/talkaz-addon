// One table for every family of device (lot C2): HA domain -> voice operations -> HA service -> state to read.
// The engine, the connectors and the validation all read this table. It is built once, at module load: a phrase never builds anything.
//
// Operations (the `operation` of an intent):
//   on / off          switch on or off. A cover opens (on) or closes (off). A vacuum starts (on) or stops (off).
//   stop              a cover stops where it is
//   activate          scene or script: run it (no state to confirm)
//   press             button: press it (no state to confirm)
//   set_temperature   climate: target temperature in degrees (value 5..35)
//   adjust_temperature climate: up or down from the current target (value -5..5)
//   play / pause      media player
//   volume            media player: volume in percent (value 0..100)
//   adjust_volume     media player: up or down from the current volume (value -30..30)
//   dock              vacuum: return to the base
//   state             read the state (every family except scene, script and button)
//
// SENSITIVE families (lock, alarm_control_panel, valve, water_heater, camera, siren, and a cover of class garage, door or gate) are NOT in
// the table: they cannot be controlled, whatever the phrase (SECURITY section 6). The alarm has its own signed path (ADR 0008).

const onOff = {on: {service: 'turn_on'}, off: {service: 'turn_off'}};

export const FAMILIES = {
  light: {label: 'lumière', ops: onOff, read: true},
  switch: {label: 'prise', ops: onOff, read: true},
  input_boolean: {label: 'interrupteur virtuel', ops: onOff, read: true},
  fan: {label: 'ventilateur', ops: onOff, read: true},
  humidifier: {label: 'humidificateur', ops: onOff, read: true},
  cover: {label: 'volet', ops: {on: {service: 'open_cover'}, off: {service: 'close_cover'}, stop: {service: 'stop_cover'}}, read: true},
  climate: {label: 'chauffage', ops: {...onOff,
    set_temperature: {service: 'set_temperature', value: [5, 35], data: v => ({temperature: v})},
    adjust_temperature: {service: 'set_temperature', value: [-5, 5], relative: {attr: 'temperature', range: [5, 35]}, data: v => ({temperature: v})}}, read: true},
  media_player: {label: 'lecteur', ops: {...onOff, play: {service: 'media_play'}, pause: {service: 'media_pause'},
    volume: {service: 'volume_set', value: [0, 100], data: v => ({volume_level: v / 100})},
    adjust_volume: {service: 'volume_set', value: [-30, 30], relative: {attr: 'volume_level', scale: 100, range: [0, 100]}, data: v => ({volume_level: v / 100})}}, read: true},
  vacuum: {label: 'aspirateur', ops: {on: {service: 'start'}, off: {service: 'stop'}, dock: {service: 'return_to_base'}}, read: true},
  scene: {label: 'scène', ops: {activate: {service: 'turn_on'}}, read: false},
  script: {label: 'script', ops: {activate: {service: 'turn_on'}}, read: false},
  button: {label: 'bouton', ops: {press: {service: 'press'}}, read: false},
  sensor: {label: 'capteur', ops: {}, read: true},
  binary_sensor: {label: 'capteur', ops: {}, read: true}
};

export const SENSITIVE_DOMAINS = ['alarm_control_panel', 'lock', 'camera', 'siren', 'valve', 'water_heater'];
export const SENSITIVE_COVER_CLASSES = ['garage', 'gate', 'door'];

export const TYPES = Object.keys(FAMILIES).concat('alarm');
// Types that take a plain on/off (the capability `on_off`), launch (`activate`) or press (`press`).
export const ON_OFF_TYPES = Object.keys(FAMILIES).filter(t => FAMILIES[t].ops.on);
export const ACTIVATE_TYPES = Object.keys(FAMILIES).filter(t => FAMILIES[t].ops.activate);
export const PRESS_TYPES = Object.keys(FAMILIES).filter(t => FAMILIES[t].ops.press);
export const CONTROL_DOMAINS_ALL = Object.keys(FAMILIES).filter(t => Object.keys(FAMILIES[t].ops).length);
export const OPERATIONS = ['on', 'off', 'stop', 'activate', 'press', 'set_temperature', 'adjust_temperature', 'play', 'pause', 'volume', 'adjust_volume', 'dock', 'state'];
export const VALUE_OPERATIONS = ['set_temperature', 'adjust_temperature', 'volume', 'adjust_volume'];

/** The spec of an operation for a type, or null. */
export const opSpec = (type, operation) => FAMILIES[type]?.ops[operation] ?? null;
/** True when `value` is a whole number inside the range of the operation. */
export const validValue = (type, operation, value) => {
  const r = opSpec(type, operation)?.value;
  return Boolean(r) && Number.isInteger(value) && value >= r[0] && value <= r[1];
};
/** The HA service and its data for an operation, or null when the family does not take it. */
export function serviceFor(type, operation, value) {
  const s = opSpec(type, operation);
  if (!s) return null;
  if (s.value && !validValue(type, operation, value)) return null;
  return {service: s.service, data: s.data ? s.data(value) : {}};
}
