// Minimal host for the HOD1 runtime adapter: folder in, canvas out. The Discord Activity
// does the same through registerOriginalRuntime(); this page has no Discord code.
import { Hod1Runtime } from '../hod1/index.js';

const params = new URLSearchParams(location.search);
const query = {};
if (params.has('perf')) query.perf = '';
if (params.has('debug')) query.debug = '';

const $ = (id) => document.getElementById(id);
const statusEl = $('status');
const errorEl = $('error');
const state = { phase: 'idle', statusLines: [], error: null, loadedFiles: 0, startedAt: 0 };
const runtime = new Hod1Runtime({
  baseUrl: new URL('../berrry/', location.href),
  query,
  onStatus: (text) => {
    state.statusLines.push(text);
    statusEl.textContent = `${state.phase}: ${text}`;
  },
});
$('stage').appendChild(runtime.getCanvas());
let audioContext = null;

function setPhase(phase, detail = '') {
  state.phase = phase;
  statusEl.textContent = detail ? `${phase}: ${detail}` : phase;
}

async function run(source) {
  errorEl.textContent = '';
  state.error = null;
  try {
    await runtime.stop();
    audioContext ??= new AudioContext();
    setPhase('verifying');
    await runtime.load(source, { audioContext });
    setPhase('starting');
    state.startedAt = performance.now();
    await runtime.start();
    setPhase('running');
    $('stop').disabled = false;
  } catch (error) {
    state.error = { name: error.name, code: error.code ?? null, message: error.message, details: error.details ?? [] };
    setPhase('error');
    errorEl.textContent = `${error.message}\n${(error.details ?? []).join('\n')}`;
  }
}

$('folder').addEventListener('change', (e) => {
  const files = e.target.files;
  if (files && files.length) void run(files);
});
$('pick').addEventListener('click', async () => {
  if (!('showDirectoryPicker' in window)) {
    errorEl.textContent = 'showDirectoryPicker is not available here; use the folder input.';
    return;
  }
  try {
    void run(await window.showDirectoryPicker({ mode: 'read' }));
  } catch (error) {
    if (error.name !== 'AbortError') errorEl.textContent = error.message;
  }
});
$('stop').addEventListener('click', async () => {
  await runtime.stop();
  $('stop').disabled = true;
  setPhase('stopped');
});
setInterval(() => {
  if (state.phase !== 'running') return;
  const s = runtime.stats();
  const fps = s.perf && typeof s.perf.guestFps === 'number' ? ` guest ${s.perf.guestFps.toFixed(1)} fps,` : '';
  statusEl.textContent = `running:${fps} mirror ${s.mirrorFps.toFixed(0)} fps, crossOriginIsolated=${s.crossOriginIsolated}`;
}, 1000);

// For the smoke test (runtime/demo/smoke.mjs).
window.hod1Demo = { runtime, state };
