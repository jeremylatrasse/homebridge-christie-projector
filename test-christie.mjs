import assert from 'node:assert/strict';
import * as dgram from 'node:dgram';
import { readdirSync, readFileSync } from 'node:fs';
import * as net from 'node:net';
import {
  ChristieClient,
  computeIpv4BroadcastAddress,
  resolveWolTargets,
  validateChristieHost,
} from './dist/christieClient.js';
import { sanitizeHomeKitName, isExplicitlyNamed } from './dist/platformAccessory.js';
import { CHRISTIE_DEFAULT_PORT, PLATFORM_NAME, PLUGIN_NAME, PLUGIN_VERSION } from './dist/settings.js';
import { ChristieProjectorPlatform, normalizePlatformConfig } from './dist/platform.js';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const schema = JSON.parse(readFileSync(new URL('./config.schema.json', import.meta.url), 'utf8'));

const mockLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

console.log('Running ChristieClient & HomeKit Configuration unit tests...');

// 0. Verify dynamic plugin version & settings
assert.equal(PLATFORM_NAME, 'ChristieProjector');
assert.equal(PLUGIN_NAME, 'homebridge-christie-projector');
assert.equal(PLUGIN_VERSION, pkg.version, 'PLUGIN_VERSION must match package.json version');
console.log(`✓ Plugin version verified: v${PLUGIN_VERSION}`);

const client = new ChristieClient(
  {
    host: '172.16.1.247',
    port: 3002,
    pollInterval: 10,
    cooldownGraceSeconds: 5,
    treatCode10AsOn: true,
  },
  mockLog,
);

// 1. Test Power Replies (including (PWR!000), (PWR!001), (PWR!10), (PWR!11))
let powerChangedTo = null;
client.on('powerChange', (p) => {
  powerChangedTo = p;
});

client.handleIncomingData('(PWR!000 "Standby")\r\n');
assert.equal(client.state.power, false);
assert.equal(client.state.powerStatus, 'OFF');

// Standard (PWR!001) -> ON
client.handleIncomingData('(PWR!001 "On")\r\n');
assert.equal(client.state.power, true);
assert.equal(client.state.powerStatus, 'ON');
assert.equal(powerChangedTo, true);

// Reset to OFF
client.handleIncomingData('(PWR!00)\r\n');
assert.equal(client.state.power, false);

// User's state_cmd match: (PWR!10) without trailing newline -> ON when not in cooldown
client.handleIncomingData('(PWR!10)');
assert.equal(client.state.power, true);
assert.equal(client.state.powerStatus, 'ON');

// Warming up (PWR!11) -> ON
client.handleIncomingData('(PWR!11)');
assert.equal(client.state.power, true);
assert.equal(client.state.powerStatus, 'WARMING');

// Explicit "Cooling Down" description -> OFF
client.handleIncomingData('(PWR!010 "Cooling Down")');
assert.equal(client.state.power, false);
assert.equal(client.state.powerStatus, 'COOLING');

// Confirm standby finishes cooldown
client.handleIncomingData('(PWR!000 "Standby")');
assert.equal(client.state.power, false);
assert.equal(client.state.powerStatus, 'OFF');
assert.equal(client.isCooldownActive(), false);
console.log('✓ Power status parsing ((PWR!000), (PWR!001), (PWR!10), (PWR!11)) passed');

// 2. Test back-to-back parenthesized frames without newlines
client.handleIncomingData('(SHU!001)(SIN!003)(CHA!102)(FRZ!001)(OSD!000)(PIP!001)(LPW!085)(LPH!01250)');
assert.equal(client.state.shutterClosed, true);
assert.equal(client.state.currentInput, 3);
assert.equal(client.state.currentChannel, 102);
assert.equal(client.state.freeze, true);
assert.equal(client.state.osd, false);
assert.equal(client.state.pip, true);
assert.equal(client.state.lightPower, 85);
assert.equal(client.state.lampHours, 1250);
console.log('✓ Back-to-back parenthesized frame parsing passed');

// 3. Test Command Formatting & All Christie Serial API Commands
const sentCommands = [];
client.socket = {
  destroyed: false,
  write: (data) => sentCommands.push(data),
};
client.isConnecting = false;

await client.powerOn();
assert.equal(sentCommands.pop(), '(PWR 1)\r\n');
assert.equal(client.state.power, true);

client.powerOff();
assert.equal(sentCommands.pop(), '(PWR 0)\r\n');
assert.equal(client.state.power, false);

// While in powerOff cooldown grace window, receiving repeated (PWR!10) must NOT snap power back to ON
client.handleIncomingData('(PWR!10)\r\n');
assert.equal(client.state.power, false, 'Power must remain OFF during cooldown transition on first PWR!10');
client.handleIncomingData('(PWR!10)\r\n');
assert.equal(client.state.power, false, 'Power must remain OFF during cooldown transition on repeated PWR!10');
client.stop(); // clear transition timer

// Re-attach mock socket for command tests
client.socket = {
  destroyed: false,
  write: (data) => sentCommands.push(data),
};
client.isConnecting = false;

client.queryPower();
assert.equal(sentCommands.pop(), '(PWR?)\r\n');

client.queryCooldown();
assert.equal(sentCommands.pop(), '(PWR+COOL?)\r\n');

client.setStandbyMode(true);
assert.equal(sentCommands.pop(), '(PWR+STBM 1)\r\n');

client.setStandbyElectronics(true);
assert.equal(sentCommands.pop(), '(PWR+ELEC 1)\r\n');

client.closeShutter();
assert.equal(sentCommands.pop(), '(SHU 1)\r\n');
assert.equal(client.state.shutterClosed, true);

client.openShutter();
assert.equal(sentCommands.pop(), '(SHU 0)\r\n');
assert.equal(client.state.shutterClosed, false);

client.setInput(2);
assert.equal(sentCommands.pop(), '(SIN 2)\r\n');

client.setInput(4, 'MAIN');
assert.equal(sentCommands.pop(), '(SIN+MAIN 4)\r\n');

client.setInput(5, 'PIP');
assert.equal(sentCommands.pop(), '(SIN+PIP 5)\r\n');

client.setChannel(101);
assert.equal(sentCommands.pop(), '(CHA 101)\r\n');

client.setFreeze(true);
assert.equal(sentCommands.pop(), '(FRZ 1)\r\n');

client.setOsd(false);
assert.equal(sentCommands.pop(), '(OSD 0)\r\n');

client.setPip(true);
assert.equal(sentCommands.pop(), '(PIP 1)\r\n');

client.swapPip();
assert.equal(sentCommands.pop(), '(PPS 1)\r\n');

client.setTestPattern(4);
assert.equal(sentCommands.pop(), '(ITP 4)\r\n');

client.setTestPattern('Grid');
assert.equal(sentCommands.pop(), '(ITP "Grid")\r\n');

client.setIntelligentLensMemory(true);
assert.equal(sentCommands.pop(), '(ILM 1)\r\n');

client.recallLensMemory(2, 'ILF');
assert.equal(sentCommands.pop(), '(ILF 2)\r\n');

client.saveLensMemory(2);
assert.equal(sentCommands.pop(), '(LMS 2)\r\n');

client.calibrateLens();
assert.equal(sentCommands.pop(), '(LCB 1)\r\n');

client.setZoom(120);
assert.equal(sentCommands.pop(), '(ZOM 120)\r\n');

client.setFocus(80);
assert.equal(sentCommands.pop(), '(FCS 80)\r\n');

client.setLensHorizontalShift(15);
assert.equal(sentCommands.pop(), '(LHO 15)\r\n');

client.setLensVerticalShift(-10);
assert.equal(sentCommands.pop(), '(LVO -10)\r\n');

client.setBrightness(52);
assert.equal(sentCommands.pop(), '(BRT 52)\r\n');

client.setContrast(48);
assert.equal(sentCommands.pop(), '(CON 48)\r\n');

client.setColorSaturation(50);
assert.equal(sentCommands.pop(), '(CLR 50)\r\n');

client.setSharpness(55);
assert.equal(sentCommands.pop(), '(SHP 55)\r\n');

client.setGamma(2.4);
assert.equal(sentCommands.pop(), '(GAM 2.4)\r\n');

client.setSizeMode(3);
assert.equal(sentCommands.pop(), '(SZE 3)\r\n');

client.triggerAutoSetup();
assert.equal(sentCommands.pop(), '(ASU 1)\r\n');

client.setKeystone(5);
assert.equal(sentCommands.pop(), '(KST 5)\r\n');

client.setWarpMap(1);
assert.equal(sentCommands.pop(), '(WRP 1)\r\n');

client.setEdgeBlend(2);
assert.equal(sentCommands.pop(), '(EDG 2)\r\n');

client.setLightPower(90);
assert.equal(sentCommands.pop(), '(LPW 90)\r\n');

client.setLightMode(1);
assert.equal(sentCommands.pop(), '(LPM 1)\r\n');

client.queryLampHours();
assert.equal(sentCommands.pop(), '(LPH?)\r\n');

client.sendKey(13);
assert.equal(sentCommands.pop(), '(KEY 13)\r\n');
console.log('✓ All Christie Serial API command formatters passed');

// 4. Test HomeKit Name Sanitization & Explicit Naming Filter
assert.equal(sanitizeHomeKitName('Christie Projector (Theater)'), 'Christie Projector Theater');
assert.equal(sanitizeHomeKitName('Scope 2.39:1 + HDR'), 'Scope 2 39 1 and HDR');
assert.equal(isExplicitlyNamed('HDMI 1 - Kaleidescape'), true);
assert.equal(isExplicitlyNamed(''), false);
assert.equal(isExplicitlyNamed('Input 1'), false);
assert.equal(isExplicitlyNamed('Channel 2'), false);
console.log('✓ HomeKit name sanitization & explicit naming filter passed');

// 5. Verify config.schema.json uses valid Draft-4+ schema rules without a conflicting custom layout
const deviceProps = schema.schema.properties.devices.items.properties;
assert.strictEqual(schema.singular, true, 'singular must be true so Homebridge UI manages a single platform block');
assert.strictEqual(schema.strictValidation, true, 'strictValidation must be true so invalid device cards cannot be saved');
assert.strictEqual(schema.fixArrays, true, 'fixArrays must be true so nested arrays inside devices[] never corrupt config.json');
assert.strictEqual(schema.layout, undefined, 'must not define a custom layout that can desync nested arrays or strip _bridge');
assert.deepEqual(
  schema.schema.required,
  ['name'],
  'top-level schema must use Draft-4+ required array for name',
);
assert.deepEqual(
  schema.schema.properties.devices.items.required,
  ['host'],
  'devices items must require host via Draft-4+ required array so unconfigured cards cannot be saved in Homebridge UI',
);
function assertNoBooleanRequired(node, path) {
  if (!node || typeof node !== 'object') return;
  assert.notStrictEqual(
    typeof node.required,
    'boolean',
    `Draft-3 boolean required is invalid in JSON Schema Draft 4+ at ${path}`,
  );
  for (const [k, v] of Object.entries(node)) {
    if (v && typeof v === 'object') assertNoBooleanRequired(v, `${path}.${k}`);
  }
}
assertNoBooleanRequired(schema.schema, 'schema');
assert.equal(
  deviceProps.host.format,
  undefined,
  'host must not use format:"hostname" which rejects IPv4 addresses in Homebridge UI',
);
assert.equal(
  deviceProps.inputs.items.required,
  undefined,
  'inputs items must not be strictly required when empty',
);
assert.equal(
  deviceProps.channels.items.required,
  undefined,
  'channels items must not be strictly required when empty',
);
assert.equal(
  deviceProps.lensPresets.items.required,
  undefined,
  'lensPresets items must not be strictly required when empty',
);
assert.equal(
  deviceProps.testPatterns.items.required,
  undefined,
  'testPatterns items must not be strictly required when empty',
);
console.log('✓ config.schema.json validation rules passed');

// 6. Test Heartbeat State Machine (starts only on ON command, single log per state transition)
const infoLogs = [];
const warnLogs = [];
const hbClient = new ChristieClient(
  {
    host: '172.16.1.247',
    port: 3002,
    pollInterval: 10,
    cooldownGraceSeconds: 5,
  },
  {
    info: (m) => infoLogs.push(m),
    warn: (m) => warnLogs.push(m),
    error: () => {},
    debug: () => {},
  },
);
hbClient.start();
assert.equal(hbClient['heartbeatActive'], false, 'Heartbeat must not start before ON command');
assert.equal(infoLogs.length, 0);
assert.equal(warnLogs.length, 0);

hbClient['heartbeatActive'] = true;
hbClient['expectedPowerState'] = 'on';
hbClient['heartbeatLogState'] = 'awaiting-success';
hbClient.handleIncomingData('(PWR!001 "On")\r\n(PWR!001 "On")\r\n');
assert.equal(infoLogs.length, 1, 'Should write only one log entry for successful heartbeat in ON state');

hbClient['recordHeartbeatFailure']();
hbClient['recordHeartbeatFailure']();
assert.equal(warnLogs.length, 1, 'Should write only one log entry for failed heartbeat in ON state');

hbClient['expectedPowerState'] = 'off';
hbClient['heartbeatLogState'] = 'awaiting-expected-failure';
hbClient['recordHeartbeatFailure']();
hbClient['recordHeartbeatFailure']();
assert.equal(infoLogs.length, 2, 'Should write only one log entry for failed heartbeat in expected OFF state');
hbClient.stop();
console.log('✓ Heartbeat state machine tests passed');

// 7. Test Device Discovery handles unconfigured UI placeholders cleanly without false warnings
const testWarnings = [];
const testDebugs = [];
const publishedAccessories = [];
const mockPlatformLog = {
  info: () => {},
  warn: (msg) => testWarnings.push(msg),
  error: () => {},
  debug: (msg) => testDebugs.push(msg),
};

class MockCharacteristic {
  onGet() { return this; }
  onSet() { return this; }
  updateValue() { return this; }
  setProps() { return this; }
}

class MockService {
  constructor() {
    this.char = new MockCharacteristic();
  }
  setCharacteristic() { return this; }
  getCharacteristic() { return this.char; }
  setPrimaryService() { return this; }
  addLinkedService() { return this; }
  removeLinkedService() { return this; }
  addOptionalCharacteristic() { return this; }
}

const mockTelevisionSpeakerService = class extends MockService {};

const mockApi = {
  hap: {
    Service: {
      AccessoryInformation: class extends MockService {},
      Television: class extends MockService {},
      TelevisionSpeaker: mockTelevisionSpeakerService,
      InputSource: class extends MockService {},
      Switch: class extends MockService {},
      Lightbulb: class extends MockService {},
      Fan: class extends MockService {},
    },
    Characteristic: {
      Name: 'Name',
      Manufacturer: 'Manufacturer',
      Model: 'Model',
      SerialNumber: 'SerialNumber',
      FirmwareRevision: 'FirmwareRevision',
      Active: { ACTIVE: 1, INACTIVE: 0 },
      ActiveIdentifier: 'ActiveIdentifier',
      ConfiguredName: 'ConfiguredName',
      SleepDiscoveryMode: { ALWAYS_DISCOVERABLE: 1 },
      ClosedCaptions: 'ClosedCaptions',
      TargetMediaState: 'TargetMediaState',
      PictureMode: 'PictureMode',
      PowerModeSelection: 'PowerModeSelection',
      RemoteKey: 'RemoteKey',
      IsConfigured: { CONFIGURABLE: 1 },
      CurrentVisibilityState: { SHOWN: 1 },
      Identifier: 'Identifier',
      InputSourceType: { HDMI: 3 },
      On: 'On',
      Brightness: 'Brightness',
      RotationSpeed: 'RotationSpeed',
    },
    uuid: {
      generate: (seed) => `uuid-${seed}`,
    },
    Categories: {
      TELEVISION: 18,
    },
  },
  platformAccessory: class {
    constructor(displayName, uuid, category) {
      this.displayName = displayName;
      this.UUID = uuid;
      this.category = category;
      this.services = [];
    }
    getService(serviceType) {
      if (serviceType === mockTelevisionSpeakerService) {
        return null;
      }
      return new MockService();
    }
    getServiceById() { return null; }
    addService() { return new MockService(); }
    removeService() { return this; }
  },
  on: () => {},
  publishExternalAccessories: (pluginName, accs) => publishedAccessories.push(...accs),
  unregisterPlatformAccessories: () => {},
};

const testPlatform = new ChristieProjectorPlatform(
  mockPlatformLog,
  {
    platform: 'ChristieProjector',
    devices: [
      { name: 'Christie Projector' }, // Unconfigured placeholder created by UI
      { name: 'Christie Projector', host: '172.16.1.247', port: 3002 }, // Valid device
    ],
  },
  mockApi,
);

testPlatform.discoverDevices();
assert.equal(publishedAccessories.length, 1, 'Only the configured projector should be published');
assert.equal(testWarnings.length, 0, 'No warning should be logged for default unconfigured UI placeholders');
assert(
  testDebugs.some((d) => d.includes('Ignoring unconfigured Christie device placeholder')),
  'Unconfigured placeholder should be logged at debug level',
);

// Clean up client sockets
for (const c of testPlatform['clients'].values()) {
  c.stop();
}
console.log('✓ Device discovery placeholder filtering passed');

// 8. Test 4-Octet IPv4 Validation & Schema Pattern
assert.strictEqual(validateChristieHost('172.16.66').valid, false, '172.16.66 has 3 octets and must be rejected');
assert.strictEqual(validateChristieHost('10.0.0').valid, false, '10.0.0 has 3 octets and must be rejected');
assert.strictEqual(validateChristieHost('172.16.1.1.1').valid, false, '5-octet IP must be rejected');
assert.strictEqual(validateChristieHost('256.1.1.1').valid, false, 'out-of-range octet must be rejected');
assert.strictEqual(validateChristieHost('172.16.1.247').valid, true, '172.16.1.247 has 4 valid octets and must be accepted');
assert.strictEqual(validateChristieHost('christie.local').valid, true, 'valid hostname must be accepted');

// Verify pattern in config.schema.json
const christieHostPattern = new RegExp(schema.schema.properties.devices.items.properties.host.pattern);
assert.strictEqual(christieHostPattern.test('172.16.66'), false, 'Schema pattern must reject 3-octet IPv4 172.16.66');
assert.strictEqual(christieHostPattern.test('10.0.0'), false, 'Schema pattern must reject 3-octet IPv4 10.0.0');
assert.strictEqual(christieHostPattern.test('256.1.1.1'), false, 'Schema pattern must reject out of range IPv4');
assert.strictEqual(christieHostPattern.test('172.16.1.247'), true, 'Schema pattern must accept 4-octet IPv4 172.16.1.247');
assert.strictEqual(christieHostPattern.test('christie.local'), true, 'Schema pattern must accept hostname');

// Verify constructor rejects invalid IP
assert.throws(
  () => new ChristieClient({ host: '172.16.66' }, { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
  /Invalid IPv4 address/,
  'Constructor must reject 3-octet IP',
);

// Verify WoL method
const wolClient = new ChristieClient({ host: '127.0.0.1', mac: '00:1E:06:12:34:56' }, { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} });
assert.strictEqual(typeof wolClient.sendWakeOnLan, 'function');
await wolClient.sendWakeOnLan('00:1E:06:12:34:56');
wolClient.stop();
console.log('✓ IPv4 4-octet validation & WoL tests passed');

// 9. Config UI X Slider Audit & schema metadata verification
assert.strictEqual(schema.pluginAlias, PLATFORM_NAME, 'pluginAlias must match PLATFORM_NAME');
assert.strictEqual(schema.pluginType, 'platform', 'pluginType must be platform');
const sliderHits = [];
function auditSliders(node, path) {
  if (!node || typeof node !== 'object') {
    return;
  }
  const types = Array.isArray(node.type) ? node.type : [node.type];
  const isBounded = Object.hasOwn(node, 'minimum') && Object.hasOwn(node, 'maximum');
  const isSliderType = types.includes('integer') || types.includes('number');
  const hasOverride = Boolean(
    node['x-schema-form']?.type ||
    node['x-schema-form']?.widget?.component ||
    typeof node['x-schema-form']?.widget === 'string' ||
    node.widget?.component ||
    typeof node.widget === 'string',
  );
  if (isBounded && isSliderType && !hasOverride && path !== 'schema.properties._bridge.properties.port') {
    sliderHits.push({ path, type: node.type, minimum: node.minimum, maximum: node.maximum });
  }
  if (node.properties && typeof node.properties === 'object') {
    for (const [k, v] of Object.entries(node.properties)) {
      auditSliders(v, `${path}.properties.${k}`);
    }
  }
  if (node.items) {
    if (Array.isArray(node.items)) {
      node.items.forEach((v, i) => auditSliders(v, `${path}.items[${i}]`));
    } else {
      auditSliders(node.items, `${path}.items`);
    }
  }
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    if (Array.isArray(node[key])) {
      node[key].forEach((v, i) => auditSliders(v, `${path}.${key}[${i}]`));
    }
  }
}
auditSliders(schema.schema, 'schema');
assert.deepStrictEqual(
  sliderHits,
  [],
  `config.schema.json contains bounded numeric fields without x-schema-form.type = "number": ${JSON.stringify(sliderHits)}`,
);
console.log('✓ Config UI X slider audit passed (0 unintended sliders)');

// 10. normalizePlatformConfig, scoped platform names & invalid top-level host safety
const normalizedSingle = normalizePlatformConfig({
  platform: `${PLUGIN_NAME}.${PLATFORM_NAME}`,
  name: 'Theater Christie',
  host: ' 172.16.1.247 ',
});
assert.strictEqual(normalizedSingle.devices.length, 1);
assert.strictEqual(normalizedSingle.devices[0].name, 'Theater Christie');
assert.strictEqual(normalizedSingle.devices[0].host, '172.16.1.247');
assert.strictEqual(normalizedSingle.devices[0].port, CHRISTIE_DEFAULT_PORT);

const invalidHostErrors = [];
const invalidTopLevelPlatform = new ChristieProjectorPlatform(
  {
    info: () => {},
    warn: () => {},
    error: (msg) => invalidHostErrors.push(msg),
    debug: () => {},
  },
  {
    platform: `${PLUGIN_NAME}.${PLATFORM_NAME}`,
    name: 'Broken Christie',
    host: '172.16.247', // invalid 3-octet IPv4
  },
  mockApi,
);
invalidTopLevelPlatform.discoverDevices();
assert.ok(
  invalidHostErrors.some((e) => e.includes('Invalid IPv4 address')),
  'Invalid top-level host must log error and skip gracefully without throwing',
);
console.log('✓ normalizePlatformConfig & invalid top-level host safety passed');

// 11. End-to-end mock Christie TCP server test
const mockRxCommands = [];
let mockConnectionCount = 0;
const mockChristieServer = net.createServer((socket) => {
  mockConnectionCount += 1;
  socket.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    const frames = text.match(/\([^)]+\)/g) || [];
    for (const frame of frames) {
      mockRxCommands.push(frame);
      if (frame === '(PWR 1)' || frame === '(PWR?)') {
        socket.write('(PWR!001 "On")\r\n');
      } else if (frame === '(SHU?)') {
        socket.write('(SHU!000)\r\n');
      } else if (frame === '(SIN?)') {
        socket.write('(SIN!002)\r\n');
      } else if (frame === '(FRZ?)') {
        socket.write('(FRZ!000)\r\n');
      }
    }
  });
});

await new Promise((resolve) => mockChristieServer.listen(0, '127.0.0.1', resolve));
const mockPort = mockChristieServer.address().port;
try {
  const tcpClient = new ChristieClient(
    {
      host: '127.0.0.1',
      port: mockPort,
      pollInterval: 60,
      cooldownGraceSeconds: 5,
    },
    mockLog,
  );
  tcpClient.start();
  await tcpClient.powerOn();
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.strictEqual(mockConnectionCount, 1, 'Should maintain a single TCP connection during normal polling');
  assert.ok(mockRxCommands.includes('(PWR 1)'), 'Should transmit (PWR 1) on powerOn');
  assert.strictEqual(tcpClient.state.power, true);
  assert.strictEqual(tcpClient.state.currentInput, 2);
  tcpClient.stop();
  await new Promise((resolve) => setTimeout(resolve, 50));
} finally {
  mockChristieServer.close();
}
console.log('✓ End-to-end mock Christie TCP server test passed');

// 12. Duplicate device & duplicate platform address collision guard
ChristieProjectorPlatform.resetPublishedExternalUuids();
const collisionPublished = [];
const collisionWarnings = [];
const collisionApi = {
  ...mockApi,
  publishExternalAccessories: (_pluginName, accs) => collisionPublished.push(...accs),
};
const collisionLog = {
  info: () => {},
  warn: (msg) => collisionWarnings.push(msg),
  error: () => {},
  debug: () => {},
};

// Case A: duplicate devices[] entries with same host:port
const dupDevicesPlatform = new ChristieProjectorPlatform(
  collisionLog,
  {
    platform: 'ChristieProjector',
    devices: [
      { name: 'Christie Projector', host: '172.16.1.247', port: 3002 },
      { name: 'Christie Projector Copy', host: '172.16.1.247', port: '3002' },
    ],
  },
  collisionApi,
);
dupDevicesPlatform.discoverDevices();
assert.strictEqual(collisionPublished.length, 1, 'Duplicate host:port entries must only publish once');
assert.ok(
  collisionWarnings.some((w) => w.includes('Skipping duplicate Christie device')),
  'Duplicate device entry must log a clear warning',
);

// Case B: second platform block in same process targeting same host:port
const dupPlatform2 = new ChristieProjectorPlatform(
  collisionLog,
  {
    platform: `${PLUGIN_NAME}.${PLATFORM_NAME}`,
    devices: [{ name: 'Christie Projector', host: '172.16.1.247', port: 3002 }],
  },
  collisionApi,
);
dupPlatform2.discoverDevices();
assert.strictEqual(collisionPublished.length, 1, 'Duplicate platform instance must not republish same external UUID');
assert.ok(
  collisionWarnings.some((w) => w.includes('already published in this Homebridge process')),
  'Duplicate platform block must log address collision prevention warning',
);

// Case C: placeholder in devices[] + top-level host fallback + string port
const fallbackNormalized = normalizePlatformConfig({
  platform: 'ChristieProjector',
  name: 'Top Level Christie',
  host: '172.16.1.248',
  port: '3003',
  devices: [{ name: 'Christie Projector' }],
});
const configuredFallback = fallbackNormalized.devices.filter((d) => d.host);
assert.strictEqual(configuredFallback.length, 1, 'Top-level host should still be used when devices[] only has empty placeholders');
assert.strictEqual(configuredFallback[0].port, 3003, 'Numeric string port should normalize to integer');

for (const c of dupDevicesPlatform['clients'].values()) c.stop();
for (const c of dupPlatform2['clients'].values()) c.stop();
ChristieProjectorPlatform.resetPublishedExternalUuids();
console.log('✓ Duplicate device & platform address collision guard passed');

// 13. Power-ON standalone transmission, whitespace onCommand fallback & dropped-socket retry
{
  const firstChunks = [];
  let retryAttempts = 0;
  const retryServer = net.createServer((socket) => {
    retryAttempts += 1;
    const attempt = retryAttempts;
    socket.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      firstChunks.push({ attempt, text });
      if (attempt === 1) {
        // Simulate projector closing socket before acknowledging (PWR 1)
        socket.destroy();
        return;
      }
      if (text.includes('(PWR 1)')) {
        socket.write('(PWR!001 "On")\r\n');
      }
    });
  });

  await new Promise((resolve) => retryServer.listen(0, '127.0.0.1', resolve));
  const retryPort = retryServer.address().port;
  const powerInfoLogs = [];
  const powerWarnLogs = [];
  try {
    const retryClient = new ChristieClient(
      {
        host: '127.0.0.1',
        port: retryPort,
        onCommand: '   ', // whitespace-only override must fall back to (PWR 1)
        pollInterval: 60,
        reconnectInterval: 0.15,
        cooldownGraceSeconds: 5,
      },
      {
        info: (m) => powerInfoLogs.push(m),
        warn: (m) => powerWarnLogs.push(m),
        error: () => {},
        debug: () => {},
      },
    );
    assert.strictEqual(retryClient.config.onCommand, '(PWR 1)', 'Whitespace-only onCommand must fall back to (PWR 1)');
    retryClient.start();
    await retryClient.powerOn();
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.ok(retryAttempts >= 2, 'Client should reconnect after dropped unacknowledged power-on socket');
    assert.strictEqual(
      firstChunks[0].text.trim(),
      '(PWR 1)',
      'Initial TCP write on powerOn must send standalone (PWR 1) without coalesced status queries',
    );
    assert.ok(
      firstChunks.some((c) => c.attempt >= 2 && c.text.includes('(PWR 1)')),
      'Client must retry (PWR 1) on reconnect when initial socket drops without reply',
    );
    assert.strictEqual(retryClient.state.power, true, 'Power state should stay ON during retry and confirm ON');
    assert.ok(
      powerInfoLogs.some((m) => m.includes('Sending power ON command -> (PWR 1)')),
      'powerOn must log the target command at info level',
    );
    assert.ok(
      powerInfoLogs.some((m) => m.includes('Transmitted (PWR 1)')),
      'powerOn must log actual socket transmission at info level',
    );
    retryClient.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    retryServer.close();
  }
}
console.log('✓ Power-ON standalone transmission & dropped-socket retry tests passed');

// 14. Power-OFF immediate HomeKit update & cooldown stability across repeated (PWR!10) replies
{
  const coolInfoLogs = [];
  const coolWarnLogs = [];
  const powerChanges = [];
  const txCmds = [];
  const coolClient = new ChristieClient(
    {
      host: '172.16.1.247',
      port: 3002,
      pollInterval: 60,
      cooldownGraceSeconds: 60,
      treatCode10AsOn: true,
    },
    {
      info: (m) => coolInfoLogs.push(m),
      warn: (m) => coolWarnLogs.push(m),
      error: () => {},
      debug: () => {},
    },
  );
  coolClient.socket = {
    destroyed: false,
    write: (data, cb) => {
      txCmds.push(data.trim());
      if (cb) cb(null);
    },
  };
  coolClient.isConnecting = false;
  coolClient.on('powerChange', (val) => powerChanges.push(val));

  // Start in ON state
  coolClient.handleIncomingData('(PWR!001 "On")\r\n');
  assert.strictEqual(coolClient.state.power, true);
  powerChanges.length = 0;
  coolInfoLogs.length = 0;

  // User turns OFF in HomeKit -> must update HomeKit immediately to OFF
  coolClient.powerOff();
  assert.strictEqual(coolClient.state.power, false, 'HomeKit state must switch to OFF immediately without waiting for cooldown');
  assert.deepStrictEqual(powerChanges, [false], 'powerChange(false) must fire immediately on powerOff');
  assert.strictEqual(coolClient.isCooldownActive(), true);
  assert.strictEqual(txCmds[0], '(PWR 0)');

  // Even a brief stale (PWR!001) right after (PWR 0) must not snap HomeKit back to ON
  coolClient.handleIncomingData('(PWR!001)\r\n');
  assert.strictEqual(coolClient.state.power, false);

  // Repeated (PWR!10) replies during cooldown (at +3s, +6s, +9s) must NEVER snap back or log unexpected state change
  coolClient.handleIncomingData('(PWR!10)\r\n');
  coolClient.handleIncomingData('(PWR!10)\r\n');
  coolClient.handleIncomingData('(PWR!10)\r\n');
  assert.strictEqual(coolClient.state.power, false, 'Repeated (PWR!10) during cooldown must stay OFF');
  assert.strictEqual(coolClient.state.powerStatus, 'COOLING');
  assert.strictEqual(coolClient.isCooldownActive(), true, '(PWR!10) must NOT clear cooldown window prematurely');
  assert.deepStrictEqual(powerChanges, [false], 'No HomeKit snap-back to ON during cooldown');
  assert.strictEqual(
    coolInfoLogs.some((m) => m.includes('unexpected state change')),
    false,
    'Must never log unexpected state change while cooling down',
  );
  assert.strictEqual(
    coolInfoLogs.some((m) => m.includes('Heartbeat failed as expected')),
    false,
    'Must not log Heartbeat failed while projector is actively replying (PWR!10)',
  );
  assert.strictEqual(coolWarnLogs.length, 0);

  // Also verify (PWR+COOL?) was probed once on entering COOLING, and unsupported ERR is handled silently
  assert.strictEqual(
    txCmds.filter((c) => c === '(PWR+COOL?)').length,
    1,
    'Should probe (PWR+COOL?) once per cooldown cycle',
  );
  coolClient.handleIncomingData('(PWR+COOL!ERR005 "Invalid Subcode")\r\n');
  assert.strictEqual(coolClient['cooldownQuerySupported'], false);

  // Once projector reports (PWR!000), cooldown finishes cleanly
  coolClient.handleIncomingData('(PWR!000 "Standby")\r\n');
  assert.strictEqual(coolClient.state.power, false);
  assert.strictEqual(coolClient.state.powerStatus, 'OFF');
  assert.strictEqual(coolClient.isCooldownActive(), false);
  assert.ok(
    coolInfoLogs.some((m) => m.includes('cooldown complete')),
    'Should log clean cooldown completion when (PWR!000) arrives',
  );
  coolClient.stop();
}
console.log('✓ Power-OFF immediate HomeKit OFF & cooldown stability tests passed');

// 15. Deferred Power-ON during cooldown (timer wait, early (PWR!000), (PWR+COOL!), and cancel on powerOff)
{
  // Case A: Deferred powerOn waits for remaining cooldown timer before sending (PWR 1)
  const deferredTx = [];
  const deferredLogs = [];
  const deferredClient = new ChristieClient(
    {
      host: '172.16.1.247',
      port: 3002,
      pollInterval: 60,
      cooldownGraceSeconds: 0.25, // 250ms for fast unit test
    },
    {
      info: (m) => deferredLogs.push(m),
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
  );
  deferredClient.socket = {
    destroyed: false,
    write: (data, cb) => {
      deferredTx.push({ cmd: data.trim(), at: Date.now() });
      if (cb) cb(null);
    },
  };
  deferredClient.isConnecting = false;
  deferredClient['lastDataReceivedAt'] = Date.now();

  const offAt = Date.now();
  deferredClient.powerOff();
  await new Promise((resolve) => setTimeout(resolve, 80));

  // Request powerOn while ~170ms of cooldown remains
  await deferredClient.powerOn();
  assert.strictEqual(deferredClient.isPowerOnDeferred(), true, 'powerOn must defer while cooldown is active');
  assert.strictEqual(deferredClient.state.power, true, 'HomeKit state reflects user ON intent while waiting');
  assert.strictEqual(
    deferredTx.some((e) => e.cmd === '(PWR 1)'),
    false,
    '(PWR 1) must NOT be sent immediately while cooldown is still active',
  );

  // Wait for remaining cooldown to elapse
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.strictEqual(deferredClient.isPowerOnDeferred(), false, 'Deferred flag clears once cooldown expires');
  const pwrOnEntry = deferredTx.find((e) => e.cmd === '(PWR 1)');
  assert.ok(pwrOnEntry, '(PWR 1) must be transmitted automatically after remaining cooldown elapses');
  assert.ok(
    pwrOnEntry.at - offAt >= 220,
    `(PWR 1) must wait until cooldown expires (elapsed: ${pwrOnEntry.at - offAt}ms)`,
  );
  deferredClient.stop();

  // Case B: Early (PWR!000) standby confirmation triggers deferred powerOn immediately
  const earlyTx = [];
  const earlyClient = new ChristieClient(
    {
      host: '172.16.1.247',
      port: 3002,
      pollInterval: 60,
      cooldownGraceSeconds: 60,
    },
    mockLog,
  );
  earlyClient.socket = {
    destroyed: false,
    write: (data, cb) => {
      earlyTx.push(data.trim());
      if (cb) cb(null);
    },
  };
  earlyClient.isConnecting = false;
  earlyClient['lastDataReceivedAt'] = Date.now();

  earlyClient.powerOff();
  await earlyClient.powerOn();
  assert.strictEqual(earlyClient.isPowerOnDeferred(), true);
  assert.strictEqual(earlyTx.includes('(PWR 1)'), false);

  // Projector confirms standby early
  earlyClient.handleIncomingData('(PWR!000 "Standby")\r\n');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.strictEqual(earlyClient.isPowerOnDeferred(), false);
  assert.ok(earlyTx.includes('(PWR 1)'), 'Early (PWR!000) must immediately execute deferred (PWR 1)');
  assert.strictEqual(earlyClient.state.power, true);
  earlyClient.stop();

  // Case C: CineLife (PWR+COOL!) live countdown adjusts cooldown and (PWR+COOL!0) triggers deferred powerOn
  const cineTx = [];
  const cineClient = new ChristieClient(
    {
      host: '172.16.1.247',
      port: 3002,
      pollInterval: 60,
      cooldownGraceSeconds: 60,
    },
    mockLog,
  );
  cineClient.socket = {
    destroyed: false,
    write: (data, cb) => {
      cineTx.push(data.trim());
      if (cb) cb(null);
    },
  };
  cineClient.isConnecting = false;
  cineClient['lastDataReceivedAt'] = Date.now();

  cineClient.powerOff();
  cineClient.handleIncomingData('(PWR!10)\r\n');
  cineClient.handleIncomingData('(PWR+COOL!015)\r\n');
  assert.strictEqual(cineClient.state.cooldownRemainingSeconds, 15);
  assert.ok(cineClient.getRemainingCooldownMs() <= 15500 && cineClient.getRemainingCooldownMs() > 13000);

  await cineClient.powerOn();
  assert.strictEqual(cineClient.isPowerOnDeferred(), true);
  assert.strictEqual(cineTx.includes('(PWR 1)'), false);

  cineClient.handleIncomingData('(PWR+COOL!000)\r\n');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.strictEqual(cineClient.isPowerOnDeferred(), false);
  assert.ok(cineTx.includes('(PWR 1)'), '(PWR+COOL!000) must trigger deferred (PWR 1)');
  cineClient.stop();

  // Case D: Canceling deferred powerOn with powerOff preserves original cooldown without sending (PWR 1)
  const cancelTx = [];
  const cancelClient = new ChristieClient(
    {
      host: '172.16.1.247',
      port: 3002,
      pollInterval: 60,
      cooldownGraceSeconds: 10,
    },
    mockLog,
  );
  cancelClient.socket = {
    destroyed: false,
    write: (data, cb) => {
      cancelTx.push(data.trim());
      if (cb) cb(null);
    },
  };
  cancelClient.isConnecting = false;
  cancelClient['lastDataReceivedAt'] = Date.now();

  cancelClient.powerOff();
  const originalCooldownUntil = cancelClient['cooldownUntil'];
  await new Promise((resolve) => setTimeout(resolve, 40));
  await cancelClient.powerOn();
  assert.strictEqual(cancelClient.isPowerOnDeferred(), true);

  cancelClient.powerOff();
  assert.strictEqual(cancelClient.isPowerOnDeferred(), false, 'powerOff must cancel pending deferred powerOn');
  assert.strictEqual(cancelClient.state.power, false);
  assert.strictEqual(
    cancelClient['cooldownUntil'],
    originalCooldownUntil,
    'Canceling deferred powerOn must preserve original cooldown deadline instead of resetting it',
  );
  assert.strictEqual(cancelTx.includes('(PWR 1)'), false, '(PWR 1) must never be sent after cancellation');
  cancelClient.stop();
}
console.log('✓ Deferred Power-ON cooldown tests (timer, early PWR!000, PWR+COOL!, cancel) passed');

// 16. Homebridge 2.5.1 & Node 26 compatibility checks
{
  assert.deepStrictEqual(pkg.dependencies, {}, 'dependencies must remain empty for zero-compile/npm-12-safe installs');
  assert.ok(pkg.keywords.includes('homebridge-plugin'), 'keywords must include homebridge-plugin');
  assert.ok(pkg.keywords.includes('supports-hap'), 'keywords must include supports-hap for Homebridge v2');
  assert.ok(pkg.engines.node.includes('^26.0.0'), 'engines.node must declare Node 26 support');
  assert.ok(pkg.engines.homebridge.includes('^2.0.0'), 'engines.homebridge must declare Homebridge 2.x support');

  // Verify compiled dist/*.js files contain zero runtime require/import of ESM-only homebridge
  const distFiles = readdirSync(new URL('./dist/', import.meta.url)).filter((f) => f.endsWith('.js'));
  assert.ok(distFiles.length > 0, 'dist/ must contain compiled JavaScript files');
  for (const file of distFiles) {
    const content = readFileSync(new URL(`./dist/${file}`, import.meta.url), 'utf8');
    assert.strictEqual(
      /require\(['"]homebridge['"]\)|from\s+['"]homebridge['"]/.test(content),
      false,
      `dist/${file} must not import or require homebridge at runtime`,
    );
  }

  // Verify Homebridge 2.x ESM dynamic import() finds default initializer function
  const entryMod = await import('./dist/index.js');
  assert.strictEqual(typeof entryMod.default, 'function', 'dist/index.js default export must be initializer function');
  let registeredPlugin = null;
  entryMod.default({
    registerPlatform: (pluginId, platformName, ctor) => {
      registeredPlugin = { pluginId, platformName, ctor };
    },
  });
  assert.strictEqual(registeredPlugin?.pluginId, PLUGIN_NAME);
  assert.strictEqual(registeredPlugin?.platformName, PLATFORM_NAME);
  assert.strictEqual(registeredPlugin?.ctor, ChristieProjectorPlatform);

  // Verify Homebridge 2.5+ isHapEnabled() === false skips publishing cleanly with a warning
  const hapDisabledWarnings = [];
  const hapDisabledPublished = [];
  const hapDisabledPlatform = new ChristieProjectorPlatform(
    {
      info: () => {},
      warn: (msg) => hapDisabledWarnings.push(msg),
      error: () => {},
      debug: () => {},
    },
    {
      platform: 'ChristieProjector',
      devices: [{ name: 'Christie Projector', host: '172.16.1.247', port: 3002 }],
    },
    {
      ...mockApi,
      isHapEnabled: () => false,
      publishExternalAccessories: (_pluginName, accs) => hapDisabledPublished.push(...accs),
    },
  );
  hapDisabledPlatform.discoverDevices();
  assert.strictEqual(hapDisabledPublished.length, 0, 'Must not publish HAP accessories when isHapEnabled() is false');
  assert.ok(
    hapDisabledWarnings.some((w) => w.includes('HAP is disabled')),
    'Must log a clear warning when HAP is disabled on the bridge',
  );
}
console.log('✓ Homebridge 2.5.1 & Node 26 compatibility checks passed');

// 17. Subnet-aware Wake-on-LAN target resolution & magic packet burst
{
  assert.strictEqual(computeIpv4BroadcastAddress('172.16.1.24', '255.255.255.0'), '172.16.1.255');
  assert.strictEqual(computeIpv4BroadcastAddress('172.16.1.24', '255.255.252.0'), '172.16.3.255');
  assert.strictEqual(computeIpv4BroadcastAddress('invalid', '255.255.255.0'), null);

  const mockIfaces = {
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    en0: [{ address: '172.16.1.24', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    en1: [{ address: '10.0.0.5', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    utun3: [{ address: '169.254.12.34', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
  };
  const wolTargets = resolveWolTargets('172.16.1.247', mockIfaces);
  assert.deepStrictEqual(
    wolTargets[0],
    { broadcastAddress: '172.16.1.255', localAddress: '172.16.1.24', interfaceName: 'en0' },
    'Same-subnet directed broadcast bound to local NIC must be prioritized first',
  );
  assert.ok(
    wolTargets.some((t) => t.broadcastAddress === '255.255.255.255' && !t.localAddress),
    'Unbound limited broadcast fallback must be included',
  );
  assert.ok(
    !wolTargets.some((t) => t.localAddress === '127.0.0.1' || t.localAddress === '169.254.12.34'),
    'Loopback and link-local non-matching interfaces must be excluded',
  );

  const wolClient = new ChristieClient({ host: '127.0.0.1', mac: '00:11:22:33:44:55' }, mockLog);
  const receivedWolPackets = [];
  const mockWolReceiver = dgram.createSocket('udp4');
  await new Promise((resolve) => mockWolReceiver.bind(0, '127.0.0.1', resolve));
  const mockWolPort = mockWolReceiver.address().port;
  mockWolReceiver.on('message', (msg) => receivedWolPackets.push(Buffer.from(msg)));

  try {
    const wolResult = await wolClient.sendWakeOnLan('00:11:22:33:44:55', {
      targets: [{ broadcastAddress: '127.0.0.1', localAddress: '127.0.0.1', interfaceName: 'lo0' }],
      ports: [mockWolPort],
      burstCount: 3,
      burstIntervalMs: 10,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(wolResult.packetsSent, 3);
    assert.strictEqual(receivedWolPackets.length, 3);
    const expectedMac = Buffer.from('001122334455', 'hex');
    const expectedPacket = Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(expectedMac)]);
    for (const pkt of receivedWolPackets) {
      assert.deepStrictEqual(pkt, expectedPacket);
    }
  } finally {
    mockWolReceiver.close();
    wolClient.stop();
  }
}
console.log('✓ Subnet-aware Wake-on-LAN broadcast burst tests passed');

// 18. Startup state probe checks (client.start() queries (PWR?) once at startup)
{
  const probeCommands = [];
  const probeServer = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      probeCommands.push(text);
      if (text.includes('(PWR?)')) {
        socket.write('(PWR!001 "On")\r\n');
      }
    });
  });
  await new Promise((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
  const probePort = probeServer.address().port;

  const probeClient = new ChristieClient(
    { host: '127.0.0.1', port: probePort, pollInterval: 60 },
    mockLog,
  );
  const powerChanges = [];
  probeClient.on('powerChange', (val) => powerChanges.push(val));
  probeClient.start();

  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(probeCommands.join('').includes('(PWR?)'), 'start() must probe (PWR?) at startup');
  assert.strictEqual(probeClient.state.power, true);
  assert.deepStrictEqual(powerChanges, [true]);

  probeClient.stop();
  await new Promise((resolve) => probeServer.close(resolve));
}
console.log('✓ Startup state probe tests passed');

console.log('\n🎉 All Christie Projector plugin tests passed!');
