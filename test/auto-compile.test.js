const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const scheduler = app.slice(app.indexOf('const autoCompileKey'), app.indexOf('async function compileDocument('));

function fixture() {
  const timers = new Map();
  const calls = [];
  let id = 0;
  const ctx = vm.createContext({
    elements: { autoCompileToggle: { checked: true } },
    state: { activeProject: { id: 'p' }, activePath: 'refs.bib', mainDocument: 'main.tex' },
    setTimeout(fn, delay) { assert.equal(delay, 2000); timers.set(++id, fn); return id; },
    clearTimeout(key) { timers.delete(key); },
    compileDocument: automatic => calls.push(automatic),
  });
  vm.runInContext(scheduler, ctx);
  return { ctx, calls, timers, tick() {
    for (const [key, fn] of timers) { timers.delete(key); fn(); }
  } };
}

test('auto compile debounces typing and can cancel a scheduled build', () => {
  const { ctx, calls, timers, tick } = fixture();
  ctx.scheduleAutoCompile();
  ctx.scheduleAutoCompile();
  assert.equal(timers.size, 1);
  tick();
  assert.deepEqual(calls, [true]);
  ctx.scheduleAutoCompile();
  ctx.cancelAutoCompile();
  ctx.elements.autoCompileToggle.checked = false;
  ctx.scheduleAutoCompile();
  tick();
  assert.deepEqual(calls, [true]);
});

test('edits during a build queue one follow-up without starting a parallel build', () => {
  const { ctx, calls, tick } = fixture();
  ctx.state.compileRunning = true;
  ctx.scheduleAutoCompile();
  tick();
  ctx.scheduleAutoCompile();
  tick();
  assert.equal(calls.length, 0);
  ctx.state.compileRunning = false;
  ctx.runDueAutoCompile();
  ctx.runDueAutoCompile();
  assert.deepEqual(calls, [true]);
});

test('entering a project compiles the loaded document once only when enabled', async () => {
  const open = app.slice(app.indexOf('async function openProject('), app.indexOf('async function browseProject('));
  for (const enabled of [true, false]) {
    const { ctx, calls, tick } = fixture();
    ctx.state.activePath = null;
    ctx.elements.autoCompileToggle.checked = enabled;
    for (const key of ['currentProjectName', 'workspacePath', 'compilerStatus', 'projectHome', 'editorApp']) {
      ctx.elements[key] = {};
    }
    Object.assign(ctx, {
      document: {}, confirmDiscard: () => true,
      api: async () => ({ project: { id: 'p', mainFile: 'main.tex' } }),
      resetEditorState() {}, loadCodexHistoryForProject() {}, applyNetworkConfig() {},
      updateProjectUrl() {}, requestAnimationFrame() {}, restorePanelLayout() {}, loadProjects() {},
      refreshFiles: async initial => { assert.equal(initial, true); ctx.state.activePath = 'main.tex'; },
      showToast: assert.fail,
    });
    await vm.runInContext(open + '\nopenProject("p")', ctx);
    assert.deepEqual(calls, enabled ? [true] : []);
    tick();
    assert.deepEqual(calls, enabled ? [true] : []);
  }
});
