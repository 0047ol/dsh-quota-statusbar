import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

// Offline Node render test (no browser / no network / no user profile): loads ../client.js in a VM
// with a minimal React hooks runtime + fake DOM + fake same-origin fetch, renders the real
// QuotaChip / DockStatusbar / SettingsCard(DockPreview+WalletControls), triggers the real
// three-state buttons (已用/余量/双显) and 金额/百分比 checkboxes, and asserts ring/numbers/
// wallet/status/preview behaviour.
const CLIENT = new URL('../client.js', import.meta.url);
const pkgClient = fs.readFileSync(CLIENT, 'utf8');

/* ---------------- results ---------------- */
const results = [];
const failures = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures.push(name + ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900));
}
const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

/* ---------------- mini React runtime ---------------- */
function createRuntime() {
  const Fragment = Symbol.for('mini.fragment');
  let currentFiber = null;
  let dirty = true;
  const idSeq = { n: 0 };
  const roots = new Map();
  const allFibers = [];
  let renderErrors = [];
  const schedule = () => { dirty = true; };
  const depsChanged = (a, b) => {
    if (a === undefined || b === undefined) return true;
    if (!Array.isArray(a) || !Array.isArray(b)) return true;
    if (a.length !== b.length) return true;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return true;
    return false;
  };
  const createElement = (type, props, ...children) => {
    const p = props ? { ...props } : {};
    const flat = [];
    const walk = (c) => {
      for (const x of c) {
        if (x === null || x === undefined || x === false || x === true) continue;
        if (Array.isArray(x)) walk(x);
        else flat.push(x);
      }
    };
    walk(children);
    p.children = flat;
    return { __el: true, type, key: props && props.key !== undefined ? props.key : null, props: p };
  };
  const isElement = (x) => !!(x && x.__el);
  const useSlot = (init) => {
    const f = currentFiber;
    const i = f.hookIndex++;
    if (f.hooks.length <= i) f.hooks[i] = init();
    return f.hooks[i];
  };
  const React = {
    Fragment,
    createElement,
    isValidElement: isElement,
    Children: {
      toArray: (c) => (Array.isArray(c) ? c.flat(Infinity) : c == null ? [] : [c]),
      map: (c, fn) => React.Children.toArray(c).map(fn),
      count: (c) => React.Children.toArray(c).length,
      only: (c) => c,
    },
    useState(init) {
      const s = useSlot(() => ({ v: typeof init === 'function' ? init() : init }));
      const set = (nv) => {
        const next = typeof nv === 'function' ? nv(s.v) : nv;
        if (!Object.is(next, s.v)) { s.v = next; schedule(); }
      };
      return [s.v, set];
    },
    useRef(init) { return useSlot(() => ({ current: init })); },
    useMemo(fn, deps) {
      const s = useSlot(() => ({ done: false }));
      if (!s.done || depsChanged(s.deps, deps)) { s.v = fn(); s.deps = deps; s.done = true; }
      return s.v;
    },
    useCallback(fn, deps) {
      const s = useSlot(() => ({ done: false }));
      if (!s.done || depsChanged(s.deps, deps)) { s.fn = fn; s.deps = deps; s.done = true; }
      return s.fn;
    },
    useEffect(fn, deps) {
      const f = currentFiber;
      const i = f.hookIndex++;
      const s = f.hooks[i] || (f.hooks[i] = { ran: false });
      if (!s.ran || depsChanged(s.deps, deps)) {
        s.ran = true; s.deps = deps; s.pending = fn;
      }
    },
    useLayoutEffect(fn, deps) { React.useEffect(fn, deps); },
    useId() { return useSlot(() => 'dqs-id-' + (++idSeq.n)); },
    useSyncExternalStore(subscribe, getSnapshot) {
      const f = currentFiber;
      const i = f.hookIndex++;
      let s = f.hooks[i];
      if (!s) {
        s = f.hooks[i] = { unsub: null };
        try { s.unsub = subscribe(() => schedule()) || null; } catch {}
      }
      return getSnapshot();
    },
  };
  const ReactDOM = {
    createPortal: (children) => ({ __portal: true, children }),
  };

  function fakeDomNode(tag) {
    return {
      tagName: String(tag).toUpperCase(), style: {}, dataset: {}, children: [],
      getBoundingClientRect: () => ({ left: 100, top: 100, right: 220, bottom: 128, width: 120, height: 28, x: 100, y: 100 }),
      offsetHeight: 240, offsetWidth: 320,
      querySelector: () => null, querySelectorAll: () => [], closest: () => null,
      focus() {}, blur() {}, contains: () => false, isConnected: true,
      append() {}, appendChild() {}, remove() {}, removeChild() {}, replaceChildren() {},
      addEventListener() {}, removeEventListener() {}, cloneNode() { return fakeDomNode(tag); },
    };
  }

  function renderNode(node, ownerFiber, seq) {
    if (node === null || node === undefined || node === false || node === true) return null;
    if (typeof node === 'string' || typeof node === 'number') return { kind: 'text', text: String(node) };
    if (Array.isArray(node)) return { kind: 'frag', nodes: node.map((n) => renderNode(n, ownerFiber, seq)) };
    if (node.__portal) return renderNode(node.children, ownerFiber, seq);
    if (!node.__el) return null;
    const { type, props, key } = node;
    if (type === Fragment) return { kind: 'frag', nodes: props.children.map((c) => renderNode(c, ownerFiber, seq)) };
    if (typeof type === 'function') {
      const pos = seq.i++;
      const fkey = key != null ? 'k:' + String(key) : 'p:' + pos;
      const fpath = ownerFiber.path + '/' + fkey;
      let f = ownerFiber.children.get(fkey);
      if (!f || f.type !== type || f.path !== fpath) {
        f = { path: fpath, type, key: fkey, hooks: [], hookIndex: 0, children: new Map() };
        ownerFiber.children.set(fkey, f);
      }
      f.hookIndex = 0;
      const saved = currentFiber;
      currentFiber = f;
      let out;
      try { out = type(props); } finally { currentFiber = saved; }
      allFibers.push(f);
      const outSeq = { i: 0 };
      const rendered = renderNode(out, f, outSeq);
      return { kind: 'comp', fiber: f, node: rendered, props };
    }
    // DOM element: create a fake node so refs (chipRef/panelRef/anchorEl) work.
    const el = fakeDomNode(type);
    el.props = props;
    if (props && props.ref && typeof props.ref === 'object') props.ref.current = el;
    if (props && typeof props.ref === 'function') { try { props.ref(el); } catch {} }
    const kids = (props.children || []).map((c) => renderNode(c, ownerFiber, seq));
    return { kind: 'el', tag: String(type), props: props || {}, children: kids };
  }

  function renderRoots() {
    allFibers.length = 0;
    for (const [name, root] of roots) {
      if (!root.fiber) root.fiber = { path: name, type: root.Component, key: name, hooks: [], hookIndex: 0, children: new Map() };
      const f = root.fiber;
      f.path = name; f.type = root.Component; f.hookIndex = 0;
      const saved = currentFiber;
      currentFiber = f;
      let out;
      try { out = root.Component(root.props); } finally { currentFiber = saved; }
      allFibers.push(f);
      const outSeq = { i: 0 };
      root.tree = renderNode(out, f, outSeq);
    }
    dirty = false;
  }

  function runEffects() {
    for (const f of allFibers) {
      for (const slot of f.hooks) {
        if (!slot || !slot.pending) continue;
        const fn = slot.pending;
        slot.pending = null;
        try {
          if (typeof slot.cleanup === 'function') { try { slot.cleanup(); } catch {} }
          const c = fn();
          slot.cleanup = typeof c === 'function' ? c : null;
        } catch (e) {
          renderErrors.push('effect: ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)));
        }
      }
    }
  }

  async function flush(idleTicks = 5, maxRounds = 400) {
    let idle = 0;
    for (let round = 0; round < maxRounds; round++) {
      if (dirty) {
        renderErrors = [];
        try { renderRoots(); } catch (e) {
          renderErrors.push('render: ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)));
          dirty = false;
        }
        runEffects();
        await Promise.resolve();
        idle = 0;
        continue;
      }
      await new Promise((r) => setTimeout(r, 2));
      if (dirty) continue;
      idle++;
      if (idle >= idleTicks) break;
      if (dirty) idle = 0;
    }
  }

  return {
    React, ReactDOM,
    mount(name, Component, props) { roots.set(name, { Component, props, fiber: null, tree: null }); dirty = true; },
    unmount(name) { roots.delete(name); dirty = true; },
    trees() { return roots; },
    schedule, flush,
    errors() { return renderErrors; },
    async act(fn) { if (fn) await fn(); await flush(); },
  };
}

/* ---------------- fake environment ---------------- */
function makeStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(String(k), String(v)); },
    removeItem: (k) => { m.delete(k); },
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() { return m.size; },
  };
}

function fakeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(), style: {}, dataset: {}, attributes: {}, children: [], textContent: '', innerHTML: '',
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; },
    removeAttribute(k) { delete this.attributes[k]; },
    appendChild(c) { this.children.push(c); return c; },
    append(...cs) { this.children.push(...cs); },
    remove() {}, removeChild() {}, replaceChildren() {}, cloneNode() { return fakeElement(tag); },
    querySelector: () => null, querySelectorAll: () => [], closest: () => null,
    getBoundingClientRect: () => ({ left: 100, top: 100, right: 220, bottom: 128, width: 120, height: 28, x: 100, y: 100 }),
    offsetHeight: 240, offsetWidth: 320, focus() {}, blur() {}, scrollIntoView() {}, contains: () => false, isConnected: true,
    addEventListener() {}, removeEventListener() {}, getElementsByTagName: () => [],
  };
  return el;
}

function makeEnv(mock) {
  const localStorage = makeStorage();
  const doc = {
    baseURI: 'http://127.0.0.1:43123/', visibilityState: 'visible',
    documentElement: Object.assign(fakeElement('html'), { lang: 'zh', clientWidth: 1280, clientHeight: 800 }),
    head: fakeElement('head'), body: fakeElement('body'),
    createElement: (t) => fakeElement(t), createTextNode: (t) => ({ textContent: t }),
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {}, execCommand: () => true, readyState: 'complete',
  };
  const getComputedStyle = () => ({ paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px', getPropertyValue: () => '' });
  const win = {
    document: doc, innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1,
    location: { protocol: 'http:', hostname: '127.0.0.1', href: 'http://127.0.0.1:43123/', origin: 'http://127.0.0.1:43123', pathname: '/', search: '' },
    localStorage,
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    matchMedia: () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    visualViewport: { width: 1280, height: 800, offsetLeft: 0, offsetTop: 0, scale: 1, addEventListener() {}, removeEventListener() {} },
    getComputedStyle,
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    performance: { now: () => Date.now() },
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    getSelection: () => null, scrollTo() {},
  };
  win.window = win;
  win.self = win;
  win.globalThis = win;
  win.navigator = { language: 'zh-CN', clipboard: undefined, userAgent: 'node-offline' };

  const json = (body) => ({ ok: true, status: 200, json: async () => body });
  async function fetchImpl(input, init = {}) {
    const url = new URL(typeof input === 'string' ? input : input.url, 'http://127.0.0.1:43123/');
    let sub = url.pathname;
    const idx = sub.indexOf('/quota-statusbar/api');
    if (idx >= 0) sub = sub.slice(idx + '/quota-statusbar/api'.length);
    const method = String((init && init.method) || 'GET').toUpperCase();
    const body = init && init.body ? JSON.parse(init.body) : null;
    mock.calls.push({ sub: sub + url.search, method, body });
    const dm = { provider: 'stub', model: 'stub-model', displayName: '示例模型' };
    if (sub === '/settings' && method === 'GET') return json({ ok: true, settings: mock.settings, defaultModel: dm, extraKeys: [] });
    if (sub === '/settings') {
      const patch = (body && body.settings) || {};
      mock.settings = { ...mock.settings, ...patch, dockItems: { ...(mock.settings.dockItems || {}), ...(patch.dockItems || {}) } };
      return json({ ok: true, settings: mock.settings });
    }
    if (sub === '/quota') return json({ ok: true, snapshot: mock.quota(url), settings: mock.settings, defaultModel: dm });
    if (sub === '/dock-summary') return json({ ok: true, summary: { requests: 0, decodeMs: 0, decodeTokens: 0, avgTps: 0 }, sessionTurns: {}, settings: mock.settings });
    if (sub === '/adapters') return json({ ok: true, adapters: [], defaultModel: dm, settings: mock.settings });
    if (sub === '/live-speed') return json({ ok: true, live: false });
    if (sub === '/reset-cards/auto-history') return json({ ok: true, history: [] });
    return json({ ok: true });
  }
  win.fetch = fetchImpl;
  return { win, doc, localStorage, fetchImpl, getComputedStyle };
}

/* ---------------- tree helpers ---------------- */
function walk(node, fn) {
  if (!node) return;
  fn(node);
  if (node.kind === 'comp') walk(node.node, fn);
  else if (node.kind === 'frag') for (const n of node.nodes) walk(n, fn);
  else if (node.kind === 'el') for (const c of node.children) walk(c, fn);
}
function textOf(node) {
  if (!node) return '';
  if (node.kind === 'text') return node.text;
  if (node.kind === 'comp') return textOf(node.node);
  if (node.kind === 'frag') return node.nodes.map(textOf).join('');
  if (node.kind === 'el') return node.children.map(textOf).join('');
  return '';
}
function collectEls(trees, pred) {
  const out = [];
  for (const tree of trees) {
    walk(tree, (n) => { if (n.kind === 'el' && pred(n)) out.push(n); });
  }
  return out;
}
function allText(trees) { return trees.map(textOf).join('\n'); }
function allAttrText(trees) {
  const out = [];
  for (const tree of trees) {
    walk(tree, (n) => {
      if (n.kind !== 'el') return;
      for (const k of ['title', 'aria-label']) if (typeof n.props[k] === 'string') out.push(k + '=' + n.props[k]);
      if (typeof n.props.placeholder === 'string') out.push('placeholder=' + n.props.placeholder);
    });
  }
  return out.join('\n');
}
const hasClass = (n, cls) => String(n.props.className || '').split(/\s+/).includes(cls);
const classHas = (n, part) => String(n.props.className || '').includes(part);

function ringInfo(el) {
  const raw = el.props['data-quota-ring'];
  const value = raw === 'unlimited' ? 'unlimited' : Number(raw);
  const circles = el.children.filter((c) => c.kind === 'el' && c.tag === 'circle');
  const base = circles.filter((c) => String(c.props.stroke || '').includes('border-l3'));
  const filled = circles.filter((c) => String(c.props.stroke || '').includes('label-tertiary'));
  const paths = el.children.filter((c) => c.kind === 'el' && c.tag === 'path');
  return { raw, value, width: el.props.width, height: el.props.height, viewBox: el.props.viewBox,
    strokeWidth: el.props.strokeWidth, svgStroke: el.props.stroke,
    circles: circles.length, base: base.length, filled: filled.length, paths: paths.length,
    dash: filled.map((c) => c.props.strokeDasharray), transforms: filled.map((c) => c.props.transform),
    pathLength: filled.map((c) => c.props.pathLength), linecaps: filled.map((c) => c.props.strokeLinecap),
    baseCx: base[0] ? base[0].props.cx : undefined, baseCy: base[0] ? base[0].props.cy : undefined, baseR: base[0] ? base[0].props.r : undefined,
    baseStroke: base[0] ? base[0].props.stroke : undefined, filledStroke: filled[0] ? filled[0].props.stroke : undefined,
    baseHasOpacity: base[0] ? ('opacity' in base[0].props) : null,
    ds: paths.map((p) => p.props.d) };
}
const RING_L = 2 * Math.PI * 5.5;
const dashFor = (v) => (v === 100 ? undefined : `${RING_L * v / 100} ${RING_L}`);
function ringOk(ring, value) {
  if (!ring) return false;
  const wantUnlim = value === 'unlimited';
  if (wantUnlim !== (ring.raw === 'unlimited')) return false;
  if (!wantUnlim && !near(ring.value, value)) return false;
  if (ring.width !== 14 || ring.height !== 14 || ring.viewBox !== '0 0 14 14' || ring.strokeWidth !== 2 || ring.svgStroke !== undefined) return false;
  const pos = wantUnlim ? true : value > 0;
  if (ring.circles !== (pos ? 2 : 1) || ring.base !== 1 || ring.filled !== (pos ? 1 : 0) || ring.paths !== 0) return false;
  if (ring.baseCx !== 7 || ring.baseCy !== 7 || ring.baseR !== 5.5) return false;
  if (ring.baseStroke !== 'var(--dsw-alias-border-l3)' || ring.baseHasOpacity !== false) return false;
  if (!pos) return true;
  if (ring.filledStroke !== 'var(--dsw-alias-label-tertiary)' || ring.transforms[0] !== 'rotate(-90 7 7)' || ring.linecaps[0] !== 'round' || ring.pathLength[0] !== undefined) return false;
  if (wantUnlim) return ring.dash[0] === undefined;
  if (value === 100) return ring.dash[0] === undefined;
  return ring.dash[0] === dashFor(value);
}
function ringReadingIn(root) {
  const wraps = collectEls([root], (n) => hasClass(n, 'dqs-ring-reading'));
  if (!wraps.length) return { count: 0 };
  const w = wraps[0];
  const svgs = collectEls([w], (n) => n.tag === 'svg' && n.props['data-quota-ring'] !== undefined);
  const spans = w.children.filter((c) => c.kind === 'el' && c.tag === 'span');
  const firstChildSvg = w.children.length > 0 && w.children[0].kind === 'el' && w.children[0].tag === 'svg' && w.children[0].props['data-quota-ring'] !== undefined;
  return { count: wraps.length, ringInside: svgs.length, textSpan: spans.length, text: spans[0] ? norm(textOf(spans[0])) : '', svgFirst: firstChildSvg };
}
function walletIconIn(el) {
  const svgs = [];
  walk(el, (n) => {
    if (n.kind === 'el' && n.tag === 'svg') {
      const paths = n.children.filter((c) => c.kind === 'el' && c.tag === 'path');
      const ds = paths.map((p) => String(p.props.d || ''));
      if (ds.some((d) => d.startsWith('M14 6V4.8')) && n.props['data-quota-ring'] === undefined) svgs.push(ds);
    }
  });
  return svgs;
}

/* ---------------- snapshot fixtures ---------------- */
const NOW = Date.UTC(2027, 0, 1, 0, 0, 0);
function keyWindow(used, remaining, extra = {}) {
  return { id: 'keyQuota', label: '令牌额度', labelEn: 'Token quota', shortLabel: '密钥', shortLabelEn: 'Key',
    usedPercent: used, remainingPercent: remaining, used: extra.used, remaining: extra.remaining, total: extra.total, unit: extra.unit || 'USD', resetsAt: NOW + 3600_000 };
}
function keySnap(windows, extra = {}) {
  return { adapterId: 'newapi-key', adapterName: 'DemoAPI', shortName: '示例', status: 'ok', kind: 'quota', source: 'env', plan: { level: 'plan', productName: 'DemoAPI', version: 'NewAPI', renewAt: '2027-01-01' },
    windows, balance: null, facts: [], fetchedAt: NOW, activeProvider: 'stub', activeModel: 'stub-model', ...extra };
}
function walletSnap(amount = 8.8, extra = {}) {
  return { adapterId: 'custom:live', adapterName: '示例账户', shortName: '示例账户', status: 'ok', kind: 'balance', source: 'json', balance: { amount, currency: 'USD' }, windows: [], facts: [], fetchedAt: NOW, activeProvider: 'stub', activeModel: 'stub-model', ...extra };
}
function unconfiguredSnap() {
  return { adapterId: 'newapi-key', adapterName: 'DemoAPI', shortName: '示例', status: 'unconfigured', kind: 'plan', source: 'none', plan: null, windows: [], balance: null, facts: [],
    statusMessage: '未配置密钥', statusMessageEn: 'No key', fetchedAt: NOW, activeProvider: 'stub', activeModel: 'stub-model' };
}

/* ---------------- app boot ---------------- */
async function boot(initial) {
  const mock = {
    settings: {
      enabled: true, chipPlacement: 'both', statusbarEnabled: true, turnRateLineEnabled: true, replaceNativeStats: true,
      hideExternalStatsConfig: true, autoFollowModel: true, quotaDisplayMode: 'used',
      ...initial.settings,
    },
    quota: initial.quota,
    calls: [],
  };
  const env = makeEnv(mock);
  const rt = createRuntime();
  const sandbox = {
    window: env.win, document: env.doc, navigator: env.win.navigator, localStorage: env.localStorage, sessionStorage: makeStorage(),
    fetch: env.fetchImpl, getComputedStyle: env.getComputedStyle, console, URL, URLSearchParams, AbortController, TextEncoder, TextDecoder,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval: () => {}, requestAnimationFrame: () => 0,
    Event: env.win.Event, CustomEvent: env.win.CustomEvent, performance: env.win.performance,
    MutationObserver: env.win.MutationObserver, ResizeObserver: env.win.ResizeObserver, IntersectionObserver: env.win.IntersectionObserver,
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'), btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
  };
  sandbox.globalThis = sandbox;
  let modEntry = null;
  env.win.__ModuleLoader__ = { load(entry) { modEntry = entry; } };
  vm.createContext(sandbox);
  vm.runInContext(pkgClient, sandbox, { filename: 'quota-statusbar-client.js' });
  if (!modEntry) throw new Error('client module did not register');
  const plugin = modEntry.factory((id) => {
    if (id === 'react') return rt.React;
    if (id === 'react-dom') return rt.ReactDOM;
    return {};
  });
  const entries = [];
  const disposers = [];
  const slots = {
    entries: (name) => entries.filter((e) => e.config.name === name),
    subscribe: (name, fn) => () => {},
    inject: (name, fn) => { fn(); return () => {}; },
    register: (config, Component) => {
      entries.push({ config, Component, options: config, locale: config.locale, component: Component });
      return () => {};
    },
  };
  const ctx = {
    effect(fn) { try { const d = fn(); if (typeof d === 'function') disposers.push(d); } catch (e) { throw e; } },
    slots,
    locale: { register: () => () => {} },
    get: () => undefined,
    on: () => () => {},
    inject: (deps, cb) => { if (typeof cb === 'function') cb({ effect() {}, slots }); },
  };
  plugin.apply(ctx);
  const inject = (name) => entries.find((e) => e.config.name === name)?.config.inject() || {};
  const store = inject('conversation.input.right').store;
  if (!store) throw new Error('no store in registration');

  const projection = (key) => {
    if (key === 'modelSelection') return mock.projection || null;
    if (key === 'sessionStats') return mock.stats || null;
    return null;
  };
  const projectionResolved = (key) => {
    if (key === 'modelSelection') return { next: { provider: 'stub', model: 'stub-model' } };
    if (key === 'sessionStats') return mock.stats || null;
    return null;
  };
  const chipProps = { sessionId: 'sess-1', useProjection: projection, t: undefined, modelDirectories: undefined };
  const chipEntry = entries.find((e) => e.config.name === 'conversation.input.right');
  const dockEntry = entries.find((e) => e.config.name === 'conversation.composer.dock');
  const cardEntry = entries.find((e) => e.config.name === 'plugins.bundle.config');
  rt.mount('composer', chipEntry.Component, { ...chipEntry.config.inject(), ...chipProps, placement: 'composer' });
  rt.mount('dock', dockEntry.Component, { ...dockEntry.config.inject(), ...chipProps, useChat: () => undefined, useSessions: () => '', useSession: () => undefined });
  rt.mount('dockResolved', chipEntry.Component, { ...chipEntry.config.inject(), ...chipProps, useProjection: projectionResolved, placement: 'dock' });
  rt.mount('settings', cardEntry.Component, { ...cardEntry.config.inject(), view: 'full', mode: 'embedded', t: undefined });
  await rt.flush(8);

  const trees = () => [...rt.trees().values()].map((r) => r.tree).filter(Boolean);
  const treeOf = (name) => rt.trees().get(name)?.tree || null;
  return { mock, env, rt, store, trees, treeOf, entries };
}

/* ---------------- app interaction helpers ---------------- */
function chips(app, placement) {
  return collectEls(app.trees(), (n) => hasClass(n, 'dqs-chip') && hasClass(n, 'dqs-chip-' + placement));
}
function composerChip(app) { const c = chips(app, 'composer'); return c[0] || null; }
function dockChip(app) { const c = chips(app, 'dock'); return c.find((n) => !closestPreview(app, n)) || null; }
function closestPreview(app, node) { return false; } // tree nodes have no parents; preview chip is matched by preview query below
function previewChip(app) {
  const pv = collectEls(app.trees(), (n) => n.props['data-dock-preview'] !== undefined)[0];
  if (!pv) return null;
  return collectEls([pv], (n) => hasClass(n, 'dqs-chip') && hasClass(n, 'dqs-chip-dock'))[0] || null;
}
function popoverEl(app) {
  return collectEls(app.trees(), (n) => hasClass(n, 'dqs-popover') && n.props.role === 'dialog')[0] || null;
}
function inlineModeButtons(app) {
  const pop = popoverEl(app);
  if (!pop) return [];
  const grp = collectEls([pop], (n) => hasClass(n, 'dqs-inline-mode'))[0];
  if (!grp) return [];
  return collectEls([grp], (n) => n.tag === 'button');
}
function settingsModeButtons(app) {
  const st = app.treeOf('settings');
  if (!st) return [];
  return collectEls([st], (n) => n.tag === 'button' && hasClass(n, 'dqs-seg-btn') && ['已用', '余量', '双显'].includes(norm(textOf(n))));
}
async function fireEvent(app, el, type, extra = {}) {
  const handler = el && el.props && el.props[type];
  if (typeof handler !== 'function') throw new Error('no ' + type + ' handler on <' + el.tag + ' class="' + (el.props.className || '') + '"> ' + norm(textOf(el)));
  await app.rt.act(() => {
    const base = { preventDefault() {}, stopPropagation() {}, target: el.props, currentTarget: { ...el.props } };
    handler(Object.assign(base, extra));
  });
}
async function clickButtonByText(app, rootName, label) {
  const scope = rootName ? app.treeOf(rootName) : null;
  const els = collectEls([scope], (n) => n.tag === 'button');
  const target = els.find((n) => norm(textOf(n)) === label) || els.find((n) => norm(textOf(n)).includes(label));
  if (!target) {
    // dump button labels for debugging
    throw new Error('button not found: ' + label + '; have: ' + els.map((n) => norm(textOf(n))).join(' | ').slice(0, 400));
  }
  await fireEvent(app, target, 'onClick');
  return target;
}
async function clickMode(app, label) {
  const btns = inlineModeButtons(app);
  const target = btns.find((b) => norm(textOf(b)) === label);
  if (target) {
    await fireEvent(app, target, 'onClick');
    return 'popover';
  }
  const st = settingsModeButtons(app);
  const sb = st.find((b) => norm(textOf(b)) === label);
  if (sb) { await fireEvent(app, sb, 'onClick'); return 'settings'; }
  throw new Error('mode button not found: ' + label);
}
async function openPopover(app) {
  if (popoverEl(app)) return;
  const chip = composerChip(app);
  if (!chip) throw new Error('composer chip not found');
  await fireEvent(app, chip, 'onClick');
  for (let i = 0; i < 3 && !popoverEl(app); i++) await app.rt.flush(4);
  if (!popoverEl(app)) throw new Error('popover did not open; tree text: ' + norm(allText(app.trees())).slice(0, 300));
}
async function refreshSnapshot(app, snap) {
  app.mock.snapshotNext = snap;
  app.mock.quota = () => snap;
  await app.rt.act(() => { void app.store.fetchQuota('stub', 'stub-model', '', 'manual'); });
  await app.rt.flush(8);
}
function chipState(app) {
  const c = composerChip(app);
  if (!c) return { found: false };
  const ringEl = collectEls([c], (n) => n.tag === 'svg' && n.props['data-quota-ring'] !== undefined)[0] || null;
  const wallet = walletIconIn(c);
  const texts = [];
  walk(c, (n) => { if (n.kind === 'text') texts.push(n.text); });
  return {
    found: true,
    mode: app.store.getSnapshot().settings.quotaDisplayMode,
    text: norm(textOf(c)),
    title: c.props.title || '',
    aria: c.props['aria-label'] || '',
    unsynced: collectEls([c], (n) => hasClass(n, 'dqs-chip-unsynced')).length,
    ring: ringEl ? ringInfo(ringEl) : null,
    walletIcon: wallet.length > 0,
    reading: ringReadingIn(c),
    hasUndefined: /undefined|NaN/.test(norm(textOf(c))) || /undefined|NaN/.test(String(c.props.title || '')) || /undefined|NaN/.test(String(c.props['aria-label'] || '')),
  };
}
function dockChipState(app) {
  const all = chips(app, 'dock');
  const preview = previewChip(app);
  const c = all.find((n) => n !== preview);
  if (!c) return { found: false, count: all.length };
  const ringEl = collectEls([c], (n) => n.tag === 'svg' && n.props['data-quota-ring'] !== undefined)[0] || null;
  return { found: true, text: norm(textOf(c)), title: c.props.title || '', ring: ringEl ? ringInfo(ringEl) : null, walletIcon: walletIconIn(c).length > 0, reading: ringReadingIn(c) };
}
function previewState(app) {
  const pv = collectEls(app.trees(), (n) => n.props['data-dock-preview'] !== undefined)[0];
  if (!pv) return { found: false };
  const chip = previewChip(app);
  if (!chip) return { found: true, chip: null, text: norm(textOf(pv)) };
  const ringEl = collectEls([chip], (n) => n.tag === 'svg' && n.props['data-quota-ring'] !== undefined)[0] || null;
  const texts = [];
  walk(chip, (n) => { if (n.kind === 'text') texts.push(n.text); });
  return { found: true, text: norm(textOf(pv)), chipText: norm(textOf(chip)), ring: ringEl ? ringInfo(ringEl) : null, walletIcon: walletIconIn(chip).length > 0, reading: ringReadingIn(chip) };
}
async function setCheckbox(app, key, checked) {
  const st = app.treeOf('settings');
  const inputs = collectEls([st], (n) => n.tag === 'input' && n.props['data-chip-field'] === key);
  if (!inputs.length) throw new Error('checkbox not found: ' + key);
  await fireEvent(app, inputs[0], 'onChange', { currentTarget: { ...inputs[0].props, checked }, target: { ...inputs[0].props, checked } });
}

/* =========================================================================
 * Scenarios
 * ======================================================================= */
async function main() {
  /* 0. static checks on the ported client */
  const markersOk = [
    'function quotaRing(', 'function quotaNumbers(w,d,zh,describe=false){', 'function quotaWindow(', 'function quotaRatio(',
    'const circle={cx:7,cy:7,r:5.5},length=2*Math.PI*circle.r;',
    "h('circle',{...circle,stroke:'var(--dsw-alias-border-l3)'})",
    "h('circle',{...circle,stroke:'var(--dsw-alias-label-tertiary)',transform:'rotate(-90 7 7)',strokeDasharray:value===100?undefined:`${length*value/100} ${length}`,strokeLinecap:'round'})",
    "const unlimited=s?.plan?.level==='unlimited';", "'data-quota-ring':unlimited?'unlimited':value",
    "if(d.ringMode==='both')return used+'/'+left;", "return d.ringMode==='used'?(describe?used:fmt(u)):(describe?left:fmt(r));",
    "ratio=quotaNumbers(token,d,zh,!compact);", "(!compact&&showUsed&&money&&d.amount&&!d.percent?(zh?'已用':'Used '):'')",
    "return h('span',{className:'dqs-ring-reading'},quotaRing(raw,d,true),h('span',null,text));",
    "const text=raw?.plan?.level==='unlimited'?(zh?'不限额':'Unlimited'):keyCaption(d,raw,model,zh,true);",
    "if(allowance)return h('span',{className:'dqs-ring-reading'},quotaRing(raw||{windows:[w]},d),h('span',null,text));",
    "const fields=useWalletDisplay();", "ringMode:state.settings.quotaDisplayMode||'used'",
    'const display={...useWalletDisplay(),ringMode:state.settings.quotaDisplayMode||\'used\'};',
    "const cacheNote=linked?.stale?t('wallet.stale'):chipUnsynced?t('chip.unsynced'):'';",
    "bodyNode = h('span', { className: 'dqs-chip-muted' }, statusTag);",
    "const usedPct = quotaRatio(w, true), leftPct = quotaRatio(w, false);",
    "const pctText = (n) => n == null ? '—' : `${Number(n.toFixed(1))}%`;",
    "snapshot.plan?.level!=='unlimited' && Array.isArray(snapshot.windows)",
    "if(allowance)return", "['percent','百分比','amount']",
    '额度圆环跟随详情中的「已用 / 余量 / 双显」。双显时亮段和金额对应已用，百分比同时显示已用和剩余。钱包只显示余额。',
  ].every((m) => pkgClient.includes(m));
  check('静态: 14px连续环(14/r5.5/周长dash/ring-reading)/不限额满环/三态数值/勾选文案/钱包与状态精简 标记齐全', markersOk);
  check('静态: 旧四段环与旧文案已移除（无 4 段 for / 无 令牌不限额·非钱包余额 / 无 密钥剩余 · ）',
    !pkgClient.includes('for(let i=0;i<4;i++){') && !pkgClient.includes('令牌不限额 · 非钱包余额') && !pkgClient.includes('密钥剩余 · '));
  check('静态: 缺百分比时弹窗走 quotaRatio/pctText 回退（不再直拼 w.usedPercent% / w.remainingPercent%）',
    pkgClient.includes("const pctText = (n) => n == null ? '—' : `${Number(n.toFixed(1))}%`;") && !pkgClient.includes("`${t('pop.used')} ${w.usedPercent}%`") && !pkgClient.includes("`${t('pop.remaining')} ${w.remainingPercent}%`"));
  check('静态: CSS 含 14px 环/.dqs-ring-reading gap 6px/ellipsis',
    pkgClient.includes('.dqs-chip svg[data-quota-ring]{display:block;flex:none;width:14px;height:14px;margin:0!important;vertical-align:middle}') && pkgClient.includes('.dqs-ring-reading{display:inline-flex;align-items:center;min-width:0;max-width:100%;font:inherit;font-variant-numeric:tabular-nums;gap:6px}'));
  check('静态: 胶囊隐藏旧缓存徽标（无 chipUnsynced span 输出），保留 title 提示',
    !pkgClient.includes("h('span', { className: 'dqs-chip-unsynced' }, t('chip.unsynced'))") && pkgClient.includes("title: `${ariaSummary}${cacheNote ? ` (${cacheNote})` : ''}${autoTip}`"));
  let snapshot = keySnap([keyWindow(25, 75, { used: 2.5, remaining: 7.5, total: 10 })]);
  const app = await boot({ quota: () => snapshot });
  const errs0 = app.rt.errors();
  check('启动: 真实组件首次渲染无异常', errs0.length === 0, errs0.join(' || '));
  check('启动: 设置已加载', app.store.getSnapshot().settingsLoaded === true);

  /* 1. default: key quota used 25% / remaining 75% (continuous ring, compact bare percent) */
  let cs = chipState(app);
  check('默认(已用): composer 胶囊=示例 · $2.50 · 25%（含连续圆环）', cs.found && cs.text === '示例 · $2.50 · 25%' && cs.ring !== null, cs);
  check('默认(已用): 连续圆环 value=25 / 14×14 / r5.5 / 底圆1(border-l3) / 填充1(label-tertiary) / 按周长 dash / rotate(-90 7 7) / 无 pathLength',
    ringOk(cs.ring, 25) && cs.ring.width === 14 && cs.ring.height === 14 && cs.ring.dash[0] === dashFor(25), cs.ring);
  check('默认(已用): 环仅 circle（无分段 path）', cs.ring && cs.ring.paths === 0 && cs.ring.circles === 2, cs.ring);
  check('默认(已用): 环与文本由 .dqs-ring-reading 包裹（svg 在前 + 文本 span）', cs.reading.count === 1 && cs.reading.ringInside === 1 && cs.reading.textSpan === 1 && cs.reading.svgFirst && cs.reading.text === cs.text, cs.reading);
  check('默认(已用): 描述式文案 title=…已用25%（aria/title保留语义）', cs.title === '示例 · 密钥额度 · $2.50 · 已用25%', cs.title);
  check('默认(已用): 胶囊无旧版 Wallet 图标（额度用环）', cs.walletIcon === false, cs.walletIcon);
  check('默认(已用): 无 undefined/NaN（文本/title/aria）', cs.hasUndefined === false, { text: cs.text, title: cs.title, aria: cs.aria });
  const ds = dockChipState(app);
  check('默认(已用): dock 胶囊与 composer 文本一致', ds.found && ds.text === cs.text, { dock: ds.text, composer: cs.text });
  const ps0 = previewState(app);
  check('默认(已用): 预览存在且与胶囊一致（含环；.dqs-ring-reading 包裹）', ps0.found && ps0.chipText === cs.text && ringOk(ps0.ring, 25) && ps0.reading.count === 1 && ps0.reading.svgFirst && ps0.reading.text === cs.text, ps0);

  /* 2. popover: open + trigger original three-state buttons */
  await openPopover(app);
  let pop = popoverEl(app);
  check('弹窗: 点击胶囊可打开弹层（真实 onClick）', !!pop);
  let btns = inlineModeButtons(app);
  check('弹窗: .dqs-inline-mode 含 已用/余量/双显 三按钮，默认 已用 选中',
    btns.length === 3 && btns.map((b) => norm(textOf(b))).join(',') === '已用,余量,双显' && btns.map((b) => b.props['aria-pressed']).join(',') === 'true,false,false', btns.map((b) => [norm(textOf(b)), b.props['aria-pressed']]));
  check('弹窗: 首窗口显示 已用 25% 与金额 $2.50 / $10.00（used 模式不含余 75%）',
    norm(textOf(pop)).includes('已用 25%') && !norm(textOf(pop)).includes('余 75%') && norm(textOf(pop)).includes('$2.50 / $10.00'), norm(textOf(pop)).slice(0, 260));

  // click 双显 (real onClick -> store.updateSettings -> POST /settings)
  let via = await clickMode(app, '双显');
  check('三态触发(双显): 通过弹窗内原三态按钮点击', via === 'popover', via);
  check('三态触发(双显): POST /settings quotaDisplayMode=both', app.mock.settings.quotaDisplayMode === 'both' && app.mock.calls.some((c) => c.method === 'POST' && c.sub === '/settings' && c.body && c.body.settings && c.body.settings.quotaDisplayMode === 'both'), app.mock.calls.filter((c) => c.method === 'POST').slice(-2));
  cs = chipState(app);
  check('双显: 胶囊=示例 · $2.50 · 已用25%/剩余75%', cs.text === '示例 · $2.50 · 已用25%/剩余75%', cs.text);
  check('双显: 环主值=已用（value=25 / 按周长 dash(25%)，非余量 75）', ringOk(cs.ring, 25) && cs.ring.dash[0] === dashFor(25), cs.ring);
  btns = inlineModeButtons(app);
  check('双显: 按钮 aria-pressed 切换为 both', btns.map((b) => b.props['aria-pressed']).join(',') === 'false,false,true', btns.map((b) => [norm(textOf(b)), b.props['aria-pressed']]));
  pop = popoverEl(app);
  const popTextBoth = norm(textOf(pop));
  check('双显: 弹窗主值=已用 25% 且显示 (余 75%)', popTextBoth.includes('已用 25%') && popTextBoth.includes('(余 75%)'), popTextBoth.slice(0, 240));
  check('双显: 预览同步=示例 · $2.50 · 已用25%/剩余75%（环 value=25）', (() => { const p = previewState(app); return p.found && p.chipText === cs.text && ringOk(p.ring, 25); })(), previewState(app));
  let stBtns = settingsModeButtons(app);
  check('双显: 设置页三态 seg 同步 pressed=双显', stBtns.length === 3 && stBtns.find((b) => norm(textOf(b)) === '双显')?.props['aria-pressed'] === 'true', stBtns.map((b) => [norm(textOf(b)), b.props['aria-pressed']]));

  // click 余量
  via = await clickMode(app, '余量');
  check('三态触发(余量): popover 按钮点击 + POST remaining', via === 'popover' && app.mock.settings.quotaDisplayMode === 'remaining');
  cs = chipState(app);
  check('余量: 胶囊=示例 · $7.50 · 75%（单显裸百分比）', cs.text === '示例 · $7.50 · 75%', cs.text);
  check('余量: 描述式文案 title=…剩余75%', cs.title === '示例 · 密钥额度 · $7.50 · 剩余75%', cs.title);
  check('余量: 连续圆环主值=余量（value=75 / 按周长 dash(75%)）', ringOk(cs.ring, 75) && cs.ring.dash[0] === dashFor(75), cs.ring);
  pop = popoverEl(app);
  check('余量: 弹窗主值=剩余 75%', norm(textOf(pop)).includes('剩余 75%'), norm(textOf(pop)).slice(0, 220));
  check('余量: 预览同步=示例 · $7.50 · 75%（环 value=75）', (() => { const p = previewState(app); return p.found && p.chipText === cs.text && ringOk(p.ring, 75); })(), previewState(app));

  // click 已用 back
  via = await clickMode(app, '已用');
  check('三态触发(已用): popover 按钮点击 + POST used', via === 'popover' && app.mock.settings.quotaDisplayMode === 'used');
  cs = chipState(app);
  check('已用(回): 胶囊=示例 · $2.50 · 25%，环 value=25', cs.text === '示例 · $2.50 · 25%' && ringOk(cs.ring, 25), { text: cs.text, ring: cs.ring });
  check('已用(回): 预览同步', (() => { const p = previewState(app); return p.found && p.chipText === cs.text && ringOk(p.ring, 25); })());

  /* 2b. exact 48% / 52% (三态单显 48%、52%、双显精确 已用48%/剩余52%) */
  snapshot = keySnap([keyWindow(48, 52, { used: 4.8, remaining: 5.2, total: 10 })]);
  await refreshSnapshot(app, snapshot);
  if (!popoverEl(app)) await openPopover(app);
  via = await clickMode(app, '已用');
  cs = chipState(app);
  check('48/52 已用: 胶囊=示例 · $4.80 · 48%（精确 48%，非四舍五入）', cs.text === '示例 · $4.80 · 48%', cs.text);
  check('48/52 已用: title=…已用48%，环 value=48 / 按周长 dash(48%)', cs.title === '示例 · 密钥额度 · $4.80 · 已用48%' && ringOk(cs.ring, 48) && cs.ring.dash[0] === dashFor(48), { title: cs.title, ring: cs.ring });
  check('48/52 已用: 弹窗主值=已用 48%（不含余 52%）', (() => { const t = norm(textOf(popoverEl(app))); return t.includes('已用 48%') && !t.includes('余 52%'); })(), popoverEl(app) ? norm(textOf(popoverEl(app))).slice(0, 200) : 'no popover');
  check('48/52 已用: 预览同步（环 value=48）', (() => { const p = previewState(app); return p.found && p.chipText === cs.text && ringOk(p.ring, 48); })(), previewState(app));
  via = await clickMode(app, '余量');
  cs = chipState(app);
  check('48/52 余量: 胶囊=示例 · $5.20 · 52%（精确 52%）', cs.text === '示例 · $5.20 · 52%', cs.text);
  check('48/52 余量: title=…剩余52%，环 value=52 / 按周长 dash(52%)', cs.title === '示例 · 密钥额度 · $5.20 · 剩余52%' && ringOk(cs.ring, 52) && cs.ring.dash[0] === dashFor(52), { title: cs.title, ring: cs.ring });
  check('48/52 余量: 弹窗主值=剩余 52%', norm(textOf(popoverEl(app))).includes('剩余 52%'), norm(textOf(popoverEl(app))).slice(0, 200));
  check('48/52 余量: 预览同步（环 value=52）', (() => { const p = previewState(app); return p.found && p.chipText === cs.text && ringOk(p.ring, 52); })(), previewState(app));
  via = await clickMode(app, '双显');
  cs = chipState(app);
  check('48/52 双显: 胶囊=示例 · $4.80 · 已用48%/剩余52%（主金额=已用 $4.80）', cs.text === '示例 · $4.80 · 已用48%/剩余52%', cs.text);
  check('48/52 双显: title=…已用48%/剩余52%；环主值=已用（value=48 / 按周长 dash(48%)，非余量 52）',
    cs.title === '示例 · 密钥额度 · $4.80 · 已用48%/剩余52%' && ringOk(cs.ring, 48) && cs.ring.dash[0] === dashFor(48), { title: cs.title, ring: cs.ring });
  const pop48 = norm(textOf(popoverEl(app)));
  check('48/52 双显: 弹窗主值=已用 48% 且显示 (余 52%)、$4.80 / $10.00', pop48.includes('已用 48%') && pop48.includes('(余 52%)') && pop48.includes('$4.80 / $10.00'), pop48.slice(0, 240));
  stBtns = settingsModeButtons(app);
  check('48/52 双显: 设置页 seg 同步 pressed=双显', stBtns.find((b) => norm(textOf(b)) === '双显')?.props['aria-pressed'] === 'true', stBtns.map((b) => [norm(textOf(b)), b.props['aria-pressed']]));
  check('48/52 双显: 预览同步=示例 · $4.80 · 已用48%/剩余52%（环 value=48）', (() => { const p = previewState(app); return p.found && p.chipText === cs.text && ringOk(p.ring, 48); })(), previewState(app));
  await clickMode(app, '已用');

  /* 3. amount / percent checkboxes (settings WalletControls, real onChange) on 48/52 */
  await setCheckbox(app, 'percent', false);
  cs = chipState(app);
  check('勾选(仅金额): 胶囊=示例 · $4.80（单显裸金额，无百分比）', cs.text === '示例 · $4.80', cs);
  check('勾选(仅金额): 描述式 title=…已用$4.80（仅 aria/title 保留 已用 前缀）', cs.title === '示例 · 密钥额度 · 已用$4.80', cs.title);
  check('勾选(仅金额): 预览同步=示例 · $4.80（环 value=48）', (() => { const p = previewState(app); return p.found && p.chipText === cs.text && ringOk(p.ring, 48); })(), previewState(app));
  let st = app.treeOf('settings');
  let inputs = collectEls([st], (n) => n.tag === 'input' && n.props['data-chip-field']);
  let byKey = Object.fromEntries(inputs.map((n) => [n.props['data-chip-field'], n]));
  check('勾选(仅金额): amount 唯一项 disabled=true，percent enabled', byKey.amount.props.disabled === true && byKey.percent.props.disabled === false, { amount: byKey.amount.props, percent: byKey.percent.props });
  let ls = JSON.parse(app.env.localStorage.getItem('dqs.enhanced.caption.v1') || '{}');
  check('勾选(仅金额): localStorage amount=true percent=false', ls.amount === true && ls.percent === false, ls);
  // both -> percent-only (uncheck amount)
  await setCheckbox(app, 'percent', true);
  await setCheckbox(app, 'amount', false);
  cs = chipState(app);
  check('勾选(仅百分比): 已用模式胶囊=示例 · 48%（无金额）', cs.text === '示例 · 48%', cs.text);
  check('勾选(仅百分比): title=…已用48%', cs.title === '示例 · 密钥额度 · 已用48%', cs.title);
  via = await clickMode(app, '双显');
  cs = chipState(app);
  check('勾选(仅百分比)+双显: 胶囊=示例 · 已用48%/剩余52%，环=已用48', cs.text === '示例 · 已用48%/剩余52%' && ringOk(cs.ring, 48) && cs.ring.dash[0] === dashFor(48), { text: cs.text, ring: cs.ring });
  st = app.treeOf('settings');
  inputs = collectEls([st], (n) => n.tag === 'input' && n.props['data-chip-field']);
  byKey = Object.fromEntries(inputs.map((n) => [n.props['data-chip-field'], n]));
  check('勾选(仅百分比): percent 唯一项 disabled=true，amount enabled', byKey.percent.props.disabled === true && byKey.amount.props.disabled === false, { amount: byKey.amount.props, percent: byKey.percent.props });
  ls = JSON.parse(app.env.localStorage.getItem('dqs.enhanced.caption.v1') || '{}');
  check('勾选(仅百分比): localStorage amount=false percent=true', ls.amount === false && ls.percent === true, ls);
  // restore both
  await setCheckbox(app, 'amount', true);
  cs = chipState(app);
  check('双勾选+双显: 胶囊=示例 · $4.80 · 已用48%/剩余52%', cs.text === '示例 · $4.80 · 已用48%/剩余52%', cs.text);
  await clickMode(app, '已用');

  /* 3b. unlimited: full ring data-quota-ring="unlimited" + 不限额 (no % / no ∞ / no name; preview + popover details) */
  const unlim = keySnap([], { plan: { level: 'unlimited', productName: 'DemoAPI', version: 'NewAPI' } });
  snapshot = unlim;
  await refreshSnapshot(app, unlim);
  cs = chipState(app);
  check('不限额: 胶囊=完整圆环(data-quota-ring=unlimited) + 不限额（无名称/无%/无∞/无100%）',
    cs.found && cs.text === '不限额' && cs.ring !== null && cs.ring.raw === 'unlimited' && ringOk(cs.ring, 'unlimited') && !cs.text.includes('∞') && !cs.text.includes('100%') && !cs.text.includes('示例') && !cs.text.includes('%'), cs);
  check('不限额: 环为满环（填充圆 dash undefined / circles=2 / rotate(-90 7 7) / 无分段 path）',
    cs.ring && cs.ring.raw === 'unlimited' && cs.ring.circles === 2 && cs.ring.base === 1 && cs.ring.filled === 1 && cs.ring.dash[0] === undefined && cs.ring.transforms[0] === 'rotate(-90 7 7)' && cs.ring.paths === 0, cs.ring);
  check('不限额: .dqs-ring-reading 包裹环+文本（文本 span=不限额）', cs.reading.count === 1 && cs.reading.ringInside === 1 && cs.reading.textSpan === 1 && cs.reading.svgFirst && cs.reading.text === '不限额', cs.reading);
  check('不限额: title=示例 · 密钥不限额（语义保留，无 100%/∞）', cs.title.includes('密钥不限额') && !cs.title.includes('100%') && !cs.title.includes('∞'), cs.title);
  check('不限额: dock 胶囊=完整圆环(unlimited) + 不限额（无名称/无%/∞/100%）', (() => { const d = dockChipState(app); return d.found && d.text === '不限额' && d.ring !== null && d.ring.raw === 'unlimited' && ringOk(d.ring, 'unlimited') && !d.text.includes('100%') && !d.text.includes('%') && !d.text.includes('示例'); })(), dockChipState(app));
  check('不限额: 预览=完整圆环(unlimited) + 不限额（无%/∞/名称/100%）', (() => { const p = previewState(app); return p.found && p.chipText === '不限额' && p.ring !== null && p.ring.raw === 'unlimited' && ringOk(p.ring, 'unlimited') && !p.chipText.includes('100%') && !p.chipText.includes('%') && !p.chipText.includes('示例'); })(), previewState(app));
  await openPopover(app);
  pop = popoverEl(app);
  const popUnlim = pop ? norm(textOf(pop)) : '';
  check('不限额: 弹窗不显示窗口网格/∞/百分比（标题 密钥额度，无 已用 %/余 %）', !!pop && !popUnlim.includes('∞') && !/已用 \d/.test(popUnlim) && !/余 \d/.test(popUnlim) && !/\d+%/.test(popUnlim) && popUnlim.includes('密钥额度'), popUnlim.slice(0, 220));
  if (popoverEl(app)) { await fireEvent(app, composerChip(app), 'onClick'); await app.rt.flush(4); }

  /* 4. wallet icon (pure wallet balance snapshot) */
  const wallet = walletSnap(8.8);
  snapshot = wallet;
  await refreshSnapshot(app, wallet);
  cs = chipState(app);
  check('钱包: 胶囊=示例账户 · $8.80，使用 Wallet 图标（无环、无%）',
    cs.found && cs.text === '示例账户 · $8.80' && cs.walletIcon === true && cs.ring === null && cs.reading.count === 0 && !cs.text.includes('%'), cs);
  const dsW = dockChipState(app);
  check('钱包: dock 胶囊同为 示例账户 · $8.80 + Wallet 图标', dsW.found && dsW.text === '示例账户 · $8.80' && dsW.walletIcon === true && dsW.ring === null, dsW);
  check('钱包: 预览=示例账户 · $8.80 + Wallet 图标', (() => { const p = previewState(app); return p.found && p.chipText === '示例账户 · $8.80' && p.walletIcon === true && p.ring === null; })(), previewState(app));
  for (const m of ['remaining', 'both', 'used']) {
    await app.rt.act(() => { void app.store.updateSettings({ quotaDisplayMode: m }); });
    cs = chipState(app);
    check('钱包: 切三态「' + m + '」后仍=示例账户 · $8.80（不硬造百分比/环）', cs.text === '示例账户 · $8.80' && cs.walletIcon === true && cs.ring === null, { text: cs.text, ring: cs.ring, wallet: cs.walletIcon });
  }
  await setCheckbox(app, 'percent', false);
  cs = chipState(app);
  check('钱包: 取消百分比勾选后仍=示例账户 · $8.80', cs.text === '示例账户 · $8.80' && cs.walletIcon === true && cs.ring === null, cs.text);
  await setCheckbox(app, 'percent', true);

  /* 4b. allowance wallet: ring + amount, no legacy 余 prefix (Sub2API plan + account balance, balance view) */
  const allowSnap = { adapterId: 'sub2api-x', adapterName: 'Sub2API', shortName: 'Sub2API', status: 'ok', kind: 'plan', source: 'env', plan: { level: 'plan', productName: 'Sub2API', version: 'Sub2API' },
    windows: [{ id: 'relay', label: '中转额度', labelEn: 'Relay quota', shortLabel: '中转', shortLabelEn: 'Relay', usedPercent: 48, remainingPercent: 52, used: 4.8, remaining: 5.2, total: 10, unit: 'USD' }],
    balance: { amount: 8.8, currency: 'USD' }, facts: [], fetchedAt: NOW, activeProvider: 'stub', activeModel: 'stub-model' };
  snapshot = allowSnap;
  await refreshSnapshot(app, allowSnap);
  await openPopover(app);
  if (!popoverEl(app)) await openPopover(app);
  let viewBtn = collectEls(app.trees(), (n) => n.tag === 'button' && (norm(textOf(n)) === '剩余额度' || norm(textOf(n)) === '额度比例'))[0];
  if (viewBtn && norm(textOf(viewBtn)) === '额度比例') {
    const avail = collectEls(app.trees(), (n) => n.tag === 'button' && norm(textOf(n)) === '剩余额度')[0];
    viewBtn = avail || viewBtn;
  }
  if (viewBtn && norm(textOf(viewBtn)) === '剩余额度') await fireEvent(app, viewBtn, 'onClick');
  await app.rt.flush(4);
  if (popoverEl(app)) { await fireEvent(app, composerChip(app), 'onClick'); await app.rt.flush(4); }
  cs = chipState(app);
  check('额度钱包(Sub2API 余额视图): 胶囊=Sub2API · $8.80（无 余 前缀）+ 连续圆环（48%，非 Wallet 图标）',
    cs.found && cs.text === 'Sub2API · $8.80' && cs.ring !== null && ringOk(cs.ring, 48) && cs.walletIcon === false && cs.reading.count === 1 && cs.reading.ringInside === 1 && cs.reading.text === 'Sub2API · $8.80' && cs.reading.svgFirst, { text: cs.text, ring: cs.ring, wallet: cs.walletIcon, reading: cs.reading });

  /* 5. unconfigured: no prefix */
  const unc = unconfiguredSnap();
  snapshot = unc;
  await refreshSnapshot(app, unc);
  cs = chipState(app);
  check('待配置: composer 胶囊仅为 待配置（无 示例 前缀、无环/图标）', cs.found && cs.text === '待配置' && !cs.text.includes('示例') && cs.ring === null && cs.walletIcon === false, cs);
  const dsU = dockChipState(app);
  check('待配置: dock 胶囊仅为 待配置（无前缀/无图标/无环）', dsU.found && dsU.text === '待配置' && dsU.ring === null && dsU.walletIcon === false, dsU);
  const resEls = chips(app, 'dock').filter((n) => n !== previewChip(app));
  const resolvedChip = resEls[resEls.length - 1];
  check('待配置: 第二个 dock 胶囊同为 待配置（无前缀）', resolvedChip && norm(textOf(resolvedChip)) === '待配置' && walletIconIn(resolvedChip).length === 0, resolvedChip ? norm(textOf(resolvedChip)) : 'none');
  check('待配置: 预览仅为 —（无 示例 前缀）', (() => { const p = previewState(app); return p.found && p.chipText === '—'; })(), previewState(app));

  /* 6. stale cache: detail only, not in capsule */
  const staleKey = keySnap([keyWindow(25, 75, { used: 2.5, remaining: 7.5, total: 10 })], { stale: true });
  snapshot = staleKey;
  await refreshSnapshot(app, staleKey);
  cs = chipState(app);
  check('旧缓存: 胶囊=示例 · $2.50 · 25%（不含 旧缓存/远端未同步 文案，无 unsynced 徽标）',
    cs.found && cs.text === '示例 · $2.50 · 25%' && !/旧缓存|远端未同步|未同步/.test(cs.text) && cs.unsynced === 0, cs);
  check('旧缓存: 胶囊 title 仅提示 (远端未同步)（详情/tooltip 保留提示）', cs.title.includes('(远端未同步)') || cs.title.includes('旧缓存'), cs.title);
  await openPopover(app);
  pop = popoverEl(app);
  check('旧缓存: 弹窗详情仍显示 (使用缓存，拉新失败) 或 远端未同步 徽标', !!pop && (/使用缓存，拉新失败|远端未同步/.test(norm(textOf(pop)))), pop ? norm(textOf(pop)).slice(0, 260) : 'no popover');
  if (popoverEl(app)) { await fireEvent(app, composerChip(app), 'onClick'); await app.rt.flush(4); }

  /* 7. edge percents: 0.1 / 99.9 / 0 / 100 + continuous ring fills */
  const edges = [
    { used: 0.1, remaining: 99.9, usedMoney: 0.01, remMoney: 9.99 },
    { used: 99.9, remaining: 0.1, usedMoney: 9.99, remMoney: 0.01 },
    { used: 0, remaining: 100, usedMoney: 0, remMoney: 10 },
    { used: 100, remaining: 0, usedMoney: 10, remMoney: 0 },
  ];
  for (const e of edges) {
    snapshot = keySnap([keyWindow(e.used, e.remaining, { used: e.usedMoney, remaining: e.remMoney, total: 10 })]);
    await refreshSnapshot(app, snapshot);
    await openPopover(app);
    await clickMode(app, '已用');
    cs = chipState(app);
    const usedPct = e.used === 0.1 ? '0.1%' : e.used === 99.9 ? '99.9%' : e.used === 0 ? '0%' : '100%';
    const leftPct = e.remaining === 99.9 ? '99.9%' : e.remaining === 0.1 ? '0.1%' : e.remaining === 100 ? '100%' : '0%';
    const moneyU = '$' + e.usedMoney.toFixed(2);
    const moneyR = '$' + e.remMoney.toFixed(2);
    check('边界 used=' + usedPct + ': 已用胶囊=示例 · ' + moneyU + ' · ' + usedPct + '；title=…已用' + usedPct + '；环 value=' + e.used,
      cs.text === '示例 · ' + moneyU + ' · ' + usedPct && cs.title === '示例 · 密钥额度 · ' + moneyU + ' · 已用' + usedPct && ringOk(cs.ring, e.used), { text: cs.text, title: cs.title, ring: cs.ring });
    await clickMode(app, '余量');
    cs = chipState(app);
    check('边界 used=' + usedPct + ': 余量胶囊=示例 · ' + moneyR + ' · ' + leftPct + '；title=…剩余' + leftPct + '；环 value=' + e.remaining,
      cs.text === '示例 · ' + moneyR + ' · ' + leftPct && cs.title === '示例 · 密钥额度 · ' + moneyR + ' · 剩余' + leftPct && ringOk(cs.ring, e.remaining), { text: cs.text, title: cs.title, ring: cs.ring });
    await clickMode(app, '双显');
    cs = chipState(app);
    const expectBoth = '示例 · ' + moneyU + ' · 已用' + usedPct + '/剩余' + leftPct;
    check('边界 used=' + usedPct + ': 双显胶囊=' + expectBoth + '；环主值=已用（value=' + e.used + '）',
      cs.text === expectBoth && ringOk(cs.ring, e.used), { text: cs.text, ring: cs.ring });
    const ps = previewState(app);
    check('边界 used=' + usedPct + ': 预览同步（双显/环 value=' + e.used + '）', ps.found && ps.chipText === cs.text && ringOk(ps.ring, e.used), ps);
  }
  // missing percent fallbacks
  // Real quota at 100% (NOT unlimited) must still render 100% + full ring.
  snapshot = keySnap([keyWindow(100, 0, { used: 10, remaining: 0, total: 10 })]);
  await refreshSnapshot(app, snapshot);
  await openPopover(app);
  await clickMode(app, '已用');
  cs = chipState(app);
  check('真实限额100%仍显示: 胶囊=示例 · $10.00 · 100%，环 value=100 满环(dash undefined)，title=…已用100%',
    cs.text === '示例 · $10.00 · 100%' && ringOk(cs.ring, 100) && cs.ring.dash[0] === undefined && cs.title === '示例 · 密钥额度 · $10.00 · 已用100%', { text: cs.text, title: cs.title, ring: cs.ring });
  await clickMode(app, '余量');
  cs = chipState(app);
  check('真实限额100%(余量): 胶囊=示例 · $0.00 · 0%，环 value=0（无填充圆）', cs.text === '示例 · $0.00 · 0%' && ringOk(cs.ring, 0), { text: cs.text, ring: cs.ring });
  await clickMode(app, '已用');
  if (popoverEl(app)) { await fireEvent(app, composerChip(app), 'onClick'); await app.rt.flush(4); }
  if (popoverEl(app)) { await fireEvent(app, composerChip(app), 'onClick'); await app.rt.flush(4); }
  snapshot = keySnap([{ id: 'keyQuota', label: '令牌额度', labelEn: 'Token quota', shortLabel: '密钥', shortLabelEn: 'Key', usedPercent: 25, used: 2.5, remaining: 7.5, total: 10, unit: 'USD' }]);
  await refreshSnapshot(app, snapshot);
  await app.rt.act(() => { void app.store.updateSettings({ quotaDisplayMode: 'both' }); });
  cs = chipState(app);
  check('缺 remainingPercent 回退: 通用窗口 双显=密钥 已用25%/剩余75%，环 value=25', cs.text === '密钥 已用25%/剩余75%' && ringOk(cs.ring, 25), { text: cs.text, ring: cs.ring });
  snapshot = keySnap([{ id: 'keyQuota', label: '令牌额度', labelEn: 'Token quota', shortLabel: '密钥', shortLabelEn: 'Key', remainingPercent: 75, used: 2.5, remaining: 7.5, total: 10, unit: 'USD' }]);
  await refreshSnapshot(app, snapshot);
  cs = chipState(app);
  check('缺 usedPercent 回退: 通用窗口 双显=密钥 已用25%/剩余75%，环主值 25', cs.text === '密钥 已用25%/剩余75%' && ringOk(cs.ring, 25), { text: cs.text, ring: cs.ring });
  // Missing usedPercent: popover now falls back through quotaRatio (no undefined%).
  if (!popoverEl(app)) await openPopover(app);
  const fallbackPop = popoverEl(app) ? norm(textOf(popoverEl(app))) : '';
  check('缺 usedPercent 弹窗回退: 不出现 undefined/NaN，主值回退 已用 25%', !!popoverEl(app) && !/undefined|NaN/.test(fallbackPop) && fallbackPop.includes('已用 25%'), fallbackPop.slice(0, 220));
  if (popoverEl(app)) { await fireEvent(app, composerChip(app), 'onClick'); await app.rt.flush(4); }
  await app.rt.act(() => { void app.store.updateSettings({ quotaDisplayMode: 'used' }); });

  /* 8. global: undefined/NaN, errors, preview present */
  const allT = allText(app.trees());
  const allA = allAttrText(app.trees());
  const badTexts = [];
  for (const tree of app.trees()) walk(tree, (n) => { if (n.kind === 'text' && /undefined|NaN/.test(n.text)) badTexts.push(n.text); });
  check('全局: 所有渲染文本/属性无 undefined/NaN', badTexts.length === 0 && !/undefined|NaN/.test(allA), { badTexts: badTexts.slice(0, 8), attrHit: /undefined|NaN/.test(allA), attrSample: allA.slice(0, 200) });
  const errs = app.rt.errors();
  check('全局: 渲染/effect 无异常（无未定义 mode 等 ReferenceError/TypeError）', errs.length === 0, errs.join(' || '));
  check('全局: 预览与胶囊在三态/钱包/边界下均存在并同步', previewState(app).found === true);

  /* 9. settings: display mode seg triggers (real button) on a clean 25/75 snapshot */
  snapshot = keySnap([keyWindow(25, 75, { used: 2.5, remaining: 7.5, total: 10 })]);
  await refreshSnapshot(app, snapshot);
  const settingsClicked = await (async () => {
    if (popoverEl(app)) await fireEvent(app, composerChip(app), 'onClick');
    await app.rt.flush(4);
    try { await clickButtonByText(app, 'settings', '双显'); return 'settings-button'; } catch (e) { return 'ERR:' + e.message.slice(0, 120); }
  })();
  check('设置页三态: 点击设置页「双显」原按钮生效', settingsClicked === 'settings-button' && app.mock.settings.quotaDisplayMode === 'both', settingsClicked);
  cs = chipState(app);
  check('设置页三态: 胶囊同步=示例 · $2.50 · 已用25%/剩余75%（环 value=25），title 同步', cs.text === '示例 · $2.50 · 已用25%/剩余75%' && ringOk(cs.ring, 25) && cs.title === '示例 · 密钥额度 · $2.50 · 已用25%/剩余75%', { text: cs.text, title: cs.title, ring: cs.ring });
  check('设置页三态: 预览同步', (() => { const p = previewState(app); return p.found && p.chipText === cs.text && ringOk(p.ring, 25); })(), previewState(app));

  assert.equal(failures.length, 0, failures.join('\n'));
}

test('Wallet UI port: 14px ring, unlimited full ring + text, three-state 48/52, checkboxes, wallet/status slimming, missing-percent fallback (offline Node render)', async () => {
  await main();
});
