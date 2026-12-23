/**
 * ui.test.mjs — Focused DOM/VM tests for fixed UI behaviors:
 * - TasksUI multi-line Quick-Add paste preserving leading 'x'/'X' (e.g. "Xcode build")
 * - TasksUI "Move to Tomorrow" shifting past-dated tasks to today+1 (not task.date+1)
 * - TasksUI drawer subtask checkbox 'change' toggle
 * - AdminUI.render() short-circuiting cleanly when activeView !== 'admin'
 * - Store.isAdmin() strict single-owner email gating
 *
 * Run: node --test tests/ui.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');

function createStorageMock() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); }
  };
}

function makeFakeElement(id = '', tag = 'div') {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  return {
    id,
    tagName: tag.toUpperCase(),
    value: '',
    checked: false,
    hidden: false,
    innerHTML: '',
    textContent: '',
    dataset: {},
    style: {},
    classList: {
      add(...c) { c.forEach((x) => classes.add(x)); },
      remove(...c) { c.forEach((x) => classes.delete(x)); },
      toggle(x, force) {
        const shouldAdd = force === undefined ? !classes.has(x) : Boolean(force);
        if (shouldAdd) classes.add(x); else classes.delete(x);
      },
      contains(x) { return classes.has(x); }
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, eventObj = {}) {
      const list = listeners.get(type) || [];
      for (const fn of list) fn(eventObj);
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    focus() {},
    closest() { return null; },
    contains() { return false; }
  };
}

function loadUiRuntime(files) {
  const storage = createStorageMock();
  const elements = new Map();
  const register = (id, tag = 'div') => {
    const el = makeFakeElement(id, tag);
    elements.set(id, el);
    return el;
  };

  register('view-today', 'section');
  register('view-upcoming', 'section');
  register('view-admin', 'section');
  register('nav-badge-admin', 'span');
  register('task-drawer', 'aside');
  register('task-drawer-backdrop', 'div');
  register('task-list-container', 'div');
  register('today-date-strip', 'div');
  register('quick-add-card', 'div');
  register('quick-add-title', 'input');
  register('filter-toolbar', 'div');
  register('rollover-banner', 'div');
  register('progress-hero', 'div');
  register('completion-comment-modal', 'div');

  const doc = {
    title: 'TaskFlow',
    readyState: 'complete',
    activeElement: null,
    body: makeFakeElement('body', 'body'),
    documentElement: {
      attrs: { 'data-theme': 'light' },
      setAttribute(k, v) { this.attrs[k] = v; },
      getAttribute(k) { return this.attrs[k]; }
    },
    getElementById(id) { return elements.get(id) || null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    createElement(tag) { return makeFakeElement('', tag); }
  };

  let fetchCalls = 0;
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Error,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    localStorage: storage,
    document: doc,
    addEventListener() {},
    removeEventListener() {},
    location: { search: '', pathname: '/', origin: 'https://workflow.myclass.uz' },
    fetch: async () => {
      fetchCalls += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.Event = class Event { constructor(type) { this.type = type; } };

  for (const rel of files) {
    const code = fs.readFileSync(path.join(APP_DIR, rel), 'utf8');
    vm.runInNewContext(code, sandbox, { filename: rel });
  }

  return {
    TaskFlow: sandbox.TaskFlow,
    elements,
    getFetchCalls: () => fetchCalls
  };
}

test('TasksUI: multi-line Quick-Add paste preserves leading x/X titles and strips list markers', () => {
  const { TaskFlow, elements } = loadUiRuntime(['js/state.js', 'js/tasks-ui.js']);
  const { Store, TasksUI } = TaskFlow;
  Store.clearSampleData();
  TasksUI.init();

  const todayView = elements.get('view-today');
  let prevented = false;
  todayView.dispatch('paste', {
    target: elements.get('quick-add-title'),
    clipboardData: {
      getData: () => '- Xcode build verification\n[ ] x-ray report review\n* [x] XSS header audit\n1. Ship release'
    },
    preventDefault() { prevented = true; }
  });

  assert.equal(prevented, true);
  const titles = Array.from(Store.getState().tasks, (t) => t.title);
  assert.deepEqual(titles, [
    'Xcode build verification',
    'x-ray report review',
    'XSS header audit',
    'Ship release'
  ]);
});

test('TasksUI: "Move to Tomorrow" shifts past-dated task to actual tomorrow (today+1)', () => {
  const { TaskFlow, elements } = loadUiRuntime(['js/state.js', 'js/tasks-ui.js']);
  const { Store, TasksUI, Utils } = TaskFlow;
  Store.clearSampleData();
  TasksUI.init();

  const fiveDaysAgo = Utils.addDays(Utils.todayKey(), -5);
  const expectedTomorrow = Utils.addDays(Utils.todayKey(), 1);
  const task = Store.addTask({ title: 'Overdue task', date: fiveDaysAgo });

  TasksUI.openDrawer(task.id);
  const moveBtn = makeFakeElement('', 'button');
  moveBtn.setAttribute('data-action', 'drawer-move-tomorrow');

  elements.get('task-drawer').dispatch('click', {
    target: { closest: (sel) => (sel === '[data-action]' ? moveBtn : null) },
    preventDefault() {}
  });

  const updated = Store.getState().tasks.find((t) => t.id === task.id);
  assert.equal(updated.date, expectedTomorrow);
});

test('TasksUI: drawer subtask checkbox change event toggles subtask done state', () => {
  const { TaskFlow, elements } = loadUiRuntime(['js/state.js', 'js/tasks-ui.js']);
  const { Store, TasksUI } = TaskFlow;
  Store.clearSampleData();
  TasksUI.init();

  const task = Store.addTask({ title: 'Parent task' });
  const sub = Store.addSubtask(task.id, 'Child checkbox item');
  assert.equal(sub.done, false);

  TasksUI.openDrawer(task.id);
  const checkbox = makeFakeElement('', 'input');
  checkbox.setAttribute('data-action', 'toggle-subtask');
  checkbox.checked = true;
  const row = makeFakeElement('', 'li');
  row.setAttribute('data-subtask-id', sub.id);
  checkbox.closest = (sel) => (sel === '[data-subtask-id]' ? row : null);

  elements.get('task-drawer').dispatch('change', { target: checkbox });

  const updated = Store.getState().tasks.find((t) => t.id === task.id);
  assert.equal(updated.subtasks[0].done, true);
});

test('Store.isAdmin() strict single-owner check & AdminUI.render() short-circuits when hidden', () => {
  const { TaskFlow, elements, getFetchCalls } = loadUiRuntime(['js/state.js', 'js/admin-ui.js']);
  const { Store, AdminUI } = TaskFlow;

  // Non-admin user
  Store.setCloudWorkspace(
    { id: 'u_reg', email: 'regular@example.com', name: 'Regular', timezone: 'Asia/Tashkent' },
    { user: { id: 'u_reg', email: 'regular@example.com', name: 'Regular' }, settings: {}, tasks: [], routines: [], reflections: {} }
  );
  assert.equal(Store.isAdmin(), false);

  // Strict single-owner admin user
  const adminUser = { id: 'u_adm', email: 'IbrohimjonovLazizxon@gmail.com', name: 'Owner', isAdmin: true, timezone: 'Asia/Tashkent' };
  Store.setCloudWorkspace(
    adminUser,
    { user: adminUser, settings: {}, tasks: [], routines: [], reflections: {} }
  );
  assert.equal(Store.isAdmin(), true);

  // activeView is 'today' -> AdminUI.render() must NOT paint #view-admin or call fetch
  const viewAdmin = elements.get('view-admin');
  viewAdmin.innerHTML = 'SENTINEL';
  AdminUI.render();
  assert.equal(viewAdmin.hidden, true);
  assert.equal(viewAdmin.innerHTML, 'SENTINEL');
  assert.equal(getFetchCalls(), 0);
});
