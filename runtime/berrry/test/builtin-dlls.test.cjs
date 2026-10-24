// Run against the actual staged public loader, not a copy of its policy.
// HOD1_RUNTIME_DIST may select an isolated staging directory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const bundle = path.resolve(process.env.HOD1_RUNTIME_DIST || path.join(__dirname, '../../dist'));
const cache = new Map();
function load(name) {
  if (cache.has(name)) return cache.get(name);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(bundle, 'berrry/lib', `${name}.js`), 'utf8'), {
    module, require: spec => load(spec.replace(/^\.\//, '')), console,
  }, { filename: `${name}.js` });
  cache.set(name, module.exports);
  return module.exports;
}
const registry = load('dll-registry');
const { resolveDllGraph } = load('process-boot');

test('built-in DLL choice is explicit, case insensitive, and scoped to one app', () => {
  assert.equal(registry.isLoadableForApp('COMCTL32.dll', { builtinDlls: ['comctl32.dll'] }), false);
  assert.equal(registry.isLoadableForApp('COMCTL32.dll'), true);
  assert.equal(registry.isLoadableForApp('msvcrt.dll', { builtinDlls: ['comctl32.dll'] }), true);
  assert.equal(registry.isLoadableForApp('private.dll', { inheritedDlls: ['PRIVATE.DLL'] }), true);
});

test('real graph skips selected built-ins but reports missing external dependencies and declared seeds', async () => {
  const app = { builtinDlls: ['comctl32.dll'], dlls: ['COMCTL32.dll'] };
  const requested = [], missing = [];
  await resolveDllGraph({
    exeBytes: new Uint8Array([1]),
    seeds: app.dlls,
    detectRequiredDlls: () => ['COMCTL32.dll', 'msvcrt.dll'],
    isLoadable: name => registry.isLoadableForApp(name, app),
    loadSpec: async name => { requested.push(name); return null; },
    onMissing: (name, spec, detail) => missing.push({ name, seed: detail.seed }),
  });
  assert.deepEqual(requested, ['COMCTL32.dll', 'msvcrt.dll']);
  assert.deepEqual(missing, [{ name: 'COMCTL32.dll', seed: true }, { name: 'msvcrt.dll', seed: false }]);
});
