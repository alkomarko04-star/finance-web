(function () {
  'use strict';

  /* =====================================================================
   * Security rule for this file: user, sheet and email text is only ever
   * inserted with textContent / createTextNode (via h()). No innerHTML.
   * ===================================================================== */

  // ---------- device storage ----------
  // Speed over device privacy (owner's decision): the session token and the last data seen are
  // kept in localStorage so the app opens instantly. Falls back to sessionStorage, then memory,
  // where storage is blocked (e.g. some browsers inside the Apps Script iframe).
  function probeStorage(name) {
    try {
      var s = window[name];
      var k = '__probe__' + Date.now();
      s.setItem(k, '1');
      var ok = s.getItem(k) === '1';
      s.removeItem(k);
      return ok ? s : null;
    } catch (e) { return null; }
  }
  var STORE = probeStorage('localStorage') || probeStorage('sessionStorage');
  var Persist = {
    ok: !!STORE,
    get: function (k) { if (!STORE) return null; try { var v = STORE.getItem(k); return v ? JSON.parse(v) : null; } catch (e) { return null; } },
    set: function (k, v) { if (!STORE) return; try { STORE.setItem(k, JSON.stringify(v)); } catch (e) { /* quota: ignore */ } },
    del: function (k) { if (!STORE) return; try { STORE.removeItem(k); } catch (e) { /* ignore */ } },
    clearAll: function () {
      if (!STORE) return;
      try { Object.keys(STORE).filter(function (k) { return k.indexOf('fin.') === 0; }).forEach(function (k) { STORE.removeItem(k); }); } catch (e) { /* ignore */ }
    }
  };
  var TokenStore = (function () {
    var mem = null;
    return {
      persistent: Persist.ok,
      get: function () { return mem || Persist.get('fin.session'); },
      set: function (v) { mem = v || null; if (v) Persist.set('fin.session', v); else Persist.del('fin.session'); }
    };
  })();

  var S = { boot: null, view: 'dashboard', month: null, filters: {}, filtersOpen: false, redraw: null, modals: [], navToken: null, trail: [], lockBack: false, accountId: '', idleTimer: null, signingOut: false };
  var IDLE_MS = 30 * 60 * 1000;
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  // ---------- server calls ----------
  // Two transports, same server entry point (rpc):
  //  - inside Apps Script (HtmlService page): google.script.run
  //  - installed PWA (static hosting): POST JSON to the web app URL (doPost).
  //    text/plain keeps it a CORS "simple request" (no preflight), no cookies are sent.
  var API_URL = (window.FIN_CONFIG && window.FIN_CONFIG.apiUrl) || null;
  var IS_GAS = !API_URL && !!(window.google && google.script && google.script.run);

  function send(method, args) {
    var token = TokenStore.get();
    if (IS_GAS) {
      return new Promise(function (resolve, reject) {
        google.script.run.withSuccessHandler(resolve).withFailureHandler(reject).rpc(token, method, args);
      });
    }
    if (!API_URL) return Promise.reject(new Error('App is not configured (missing API URL).'));
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 45000) : null;
    return fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ token: token, method: method, args: args }),
      redirect: 'follow', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      if (timer) clearTimeout(timer);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }, function (e) { if (timer) clearTimeout(timer); throw e; });
  }

  var MUTATIONS = { txSave: 1, txDelete: 1, txUndo: 1, importSave: 1, accSave: 1, accArchive: 1, catSave: 1, ruleDelete: 1, budgetSave: 1, budgetDelete: 1,
    goalSave: 1, goalDelete: 1, recSave: 1, recDelete: 1, recPost: 1, recSkip: 1, tradeSave: 1, tradeDelete: 1,
    divSave: 1, divDelete: 1, priceSave: 1, priceRefresh: 1, settingsSave: 1, reviewDismiss: 1 };

  function call(method, args) {
    args = args || {};
    var q = null;
    if (MUTATIONS[method]) {
      // Ask the server to return fresh data for the current screen with the change (one round trip).
      q = viewQuery();
      args = Object.assign({}, args, { _after: q ? { method: q.method, args: q.args } : { method: '' } });
    }
    return send(method, args).then(function (res) {
      if (res && res.ok) {
        if (MUTATIONS[method]) S.lastAfter = res.after && res.after.boot ? { boot: res.after.boot, view: res.after.view, key: q && res.after.view ? q.key : null } : null;
        return res.data;
      }
      var err = new Error((res && res.error) || 'Request failed.');
      err.code = res && res.code;
      if (err.code === 'AUTH' && method !== 'logout' && TokenStore.get()) signedOut(err.message);
      throw err;
    }, function () {
      var err = new Error(navigator.onLine === false ? 'You are offline. Connect to the internet and try again.' : 'Could not reach the server. Check your connection and try again.');
      err.code = 'NET';
      throw err;
    });
  }

  // ---------- data cache (stale-while-revalidate, saved per profile on the device) ----------
  // Every screen renders instantly from the last data seen, then refreshes in the background.
  // After a change, entries are marked stale (still shown) and refreshed.
  var Cache = { data: {}, inflight: {}, gen: 0 };
  var persistTimer = null;
  function profileKey() { return S.boot ? 'fin.cache.' + S.boot.profile.id : null; }
  function persistCache() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(function () {
      var k = profileKey();
      if (!k) return;
      var out = {};
      var allTx = cacheKey('txList', TX_ALL);
      Object.keys(Cache.data).forEach(function (key) {
        if (key.indexOf('txList:') === 0 && key !== allTx) return; // don't save every search/filter
        out[key] = Cache.data[key].d;
      });
      Persist.set(k, out);
    }, 400);
  }
  /** Load this profile's saved screens into memory, marked stale (shown at once, then refreshed). */
  function hydrateCache(profileId) {
    var saved = Persist.get('fin.cache.' + profileId) || {};
    Object.keys(saved).forEach(function (key) {
      if (!Cache.data[key]) Cache.data[key] = { d: saved[key], j: JSON.stringify(saved[key]), stale: true };
    });
    return saved;
  }
  /** Data changed: keep showing what we have, but refresh everything. */
  function invalidateCache() {
    Cache.gen++;
    Cache.inflight = {};
    Object.keys(Cache.data).forEach(function (k) { Cache.data[k].stale = true; });
  }
  function viewQuery() {
    if (!S.boot) return null;
    switch (S.view) {
      case 'dashboard': case 'insights': { var month = (S.view === 'insights' && S.month) || S.boot.today.slice(0, 7); return { key: cacheKey('dashboard', { month: month }), method: 'dashboard', args: { month: month } }; }
      case 'transactions': return { key: cacheKey('txList', S.filters), method: 'txList', args: { filters: S.filters } };
      case 'plan': return { key: 'planList', method: 'planList', args: {} };
      case 'recurring': return { key: 'recList', method: 'recList', args: {} };
      case 'invest': return { key: 'invSummary', method: 'invSummary', args: {} };
      case 'accounts': case 'account': return { key: 'accSummary', method: 'accSummary', args: {} };
      case 'more': return { key: 'moreSummary', method: 'moreSummary', args: {} };
      default: return null;
    }
  }
  var TX_ALL = { q: '', from: '', to: '', category: '', account: '', type: '', min: '', max: '' };
  var LOADERS = {
    bootstrap: function () { return call('bootstrap'); },
    planList: function () { return call('planList'); },
    accSummary: function () { return call('accSummary'); },
    moreSummary: function () { return call('moreSummary'); },
    recList: function () { return call('recList'); },
    invSummary: function () { return call('invSummary'); },
    settings: function () { return Promise.all([call('emailStatus'), call('ruleList')]); },
    review: function () { return Promise.all([call('emailStatus'), call('reviewList')]); }
  };
  function cacheKey(method, args) { return method + ':' + JSON.stringify(args || {}); }
  function cachePut(key, d) { Cache.data[key] = { d: d, j: JSON.stringify(d), t: Date.now() }; persistCache(); }
  /** Fetched within the last few seconds and not invalidated: no need to ask the server again. */
  function isFresh(c) { return !!(c && !c.stale && c.t && Date.now() - c.t < 8000); }
  /** Memory only (used on sign-out / profile switch). The saved copy stays for that profile. */
  function clearCache() { Cache = { data: {}, inflight: {}, gen: Cache.gen + 1 }; }
  /** One request per key at a time; results from before a clearCache() are discarded. */
  function cachedFetch(key, loader) {
    if (Cache.inflight[key]) return Cache.inflight[key];
    var gen = Cache.gen;
    var p = loader().then(function (d) {
      if (Cache.gen === gen) { cachePut(key, d); delete Cache.inflight[key]; }
      return d;
    }, function (e) {
      if (Cache.gen === gen) delete Cache.inflight[key];
      throw e;
    });
    Cache.inflight[key] = p;
    return p;
  }
  function typingIn(el) {
    var a = document.activeElement;
    return !!(a && el.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
  }
  /** Render cached data immediately (if any), then refresh; re-render only if it changed. */
  function withCache(key, loader, el, alive, render) {
    var hit = Cache.data[key];
    if (isFresh(hit)) { render(hit.d); return Promise.resolve(); }
    var fresh = cachedFetch(key, loader);
    if (!hit) return fresh.then(function (d) { if (alive()) render(d); });
    render(hit.d);
    fresh.then(function (d) {
      if (alive() && JSON.stringify(d) !== hit.j && !typingIn(el)) render(d);
    }).catch(function () { /* keep showing cached data */ });
    return Promise.resolve();
  }
  /** Warm the main tabs in the background so the first visit is instant too. */
  function prefetch() {
    if (!S.boot) return;
    var month = S.boot.today.slice(0, 7);
    var jobs = [
      [cacheKey('dashboard', { month: month }), function () { return call('dashboard', { month: month }); }],
      [cacheKey('txList', TX_ALL), function () { return call('txList', { filters: TX_ALL }); }],
      ['planList', LOADERS.planList], ['accSummary', LOADERS.accSummary], ['moreSummary', LOADERS.moreSummary], ['recList', LOADERS.recList], ['invSummary', LOADERS.invSummary]
    ];
    jobs.forEach(function (j) {
      var c = Cache.data[j[0]];
      var got = !c || c.stale ? cachedFetch(j[0], j[1]) : Promise.resolve(c.d);
      got.then(function (d) { if (j[0] === 'invSummary') autoPrices(d); }).catch(function () {});
    });
  }

  // ---------- DOM helpers ----------
  function $(sel) { return document.querySelector(sel); }
  function append(el, c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { append(el, x); }); return; }
    if (c instanceof Node) el.appendChild(c); else el.appendChild(document.createTextNode(String(c)));
  }
  function h(tag, props) {
    var el = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v == null || v === false) return;
        if (k === 'class') el.className = v;
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'value') el.value = v;
        else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'readOnly') el[k] = !!v;
        else el.setAttribute(k, v === true ? '' : String(v));
      });
    }
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
  function field(label, control, hint) {
    return h('label', { 'class': 'field' }, h('span', { 'class': 'field-label' }, label), control, hint || null);
  }
  function input(props) { return h('input', Object.assign({ 'class': 'input' }, props || {})); }
  function select(options, value, props) {
    var s = h('select', Object.assign({ 'class': 'input' }, props || {}));
    options.forEach(function (o) {
      s.appendChild(h('option', { value: o[0], selected: String(o[0]) === String(value == null ? '' : value) }, o[1]));
    });
    return s;
  }
  function seg(options, value, onChange) {
    var el = h('div', { 'class': 'seg', role: 'group' });
    var btns = options.map(function (o) {
      var b = h('button', { type: 'button', 'aria-pressed': String(o[0] === value), onclick: function () {
        btns.forEach(function (x) { x.setAttribute('aria-pressed', 'false'); });
        b.setAttribute('aria-pressed', 'true');
        onChange(o[0]);
      } }, o[1]);
      el.appendChild(b);
      return b;
    });
    return el;
  }
  function errBox() { return h('div', { 'class': 'form-error', role: 'alert' }); }
  function errorBlock(e) { return h('div', { 'class': 'card' }, h('p', { 'class': 'neg' }, e.message || String(e)), h('button', { 'class': 'btn btn-sm', onclick: function () { go(S.view); } }, 'Retry')); }
  function empty(msg) { return h('div', { 'class': 'empty' }, msg); }
  function card(title, sub, cls) {
    return h('div', { 'class': 'card ' + (cls || '') }, h('div', { 'class': 'card-head' }, h('h2', null, title), sub ? h('span', { 'class': 'card-sub' }, sub) : null));
  }
  function busy(btn, promise) {
    if (btn) btn.disabled = true;
    return promise.then(function (v) { if (btn) btn.disabled = false; return v; }, function (e) { if (btn) btn.disabled = false; throw e; });
  }
  /** action: { label, fn } adds a button and keeps the message up longer. */
  function toast(msg, action) {
    var t = clear($('#toast'));
    clearTimeout(S.toastTimer);
    t.appendChild(document.createTextNode(msg));
    t.classList.toggle('has-action', !!action);
    if (action) t.appendChild(h('button', { type: 'button', onclick: function () { hideToast(); action.fn(); } }, action.label));
    S.toastTimer = setTimeout(hideToast, action ? 8000 : 3200);
  }
  function hideToast() { clearTimeout(S.toastTimer); clear($('#toast')).classList.remove('has-action'); }
  /** "Saved" / "Deleted" with an Undo button. token comes from the server; without one it is a plain message. */
  function undoToast(msg, token) {
    if (!token) { toast(msg); return; }
    toast(msg, { label: 'Undo', fn: function () {
      toast('Undoing…');
      call('txUndo', { token: token }).then(function () { toast('Undone'); refreshAll(); }).catch(function (e) { if (e.code !== 'AUTH') toast(e.message); });
    } });
  }
  function debounce(fn, ms) {
    var t;
    return function () { var a = arguments; clearTimeout(t); t = setTimeout(function () { fn.apply(null, a); }, ms); };
  }

  var ICONS = {
    home: 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
    list: 'M4 6h16M4 12h16M4 18h10',
    wallet: 'M3 7h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 7l12-4v4M16 13h2',
    target: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
    repeat: 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3',
    chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
    inbox: 'M3 13h5l2 3h4l2-3h5M5 5h14l2 8v6H3v-6z',
    gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 14.1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 9.9 3V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0 1.2 2.9H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
    more: 'M5 12h.01M12 12h.01M19 12h.01',
    plus: 'M12 5v14M5 12h14',
    out: 'M7 17L17 7M8 7h9v9',
    'in': 'M17 7L7 17M16 17H7V8',
    swap: 'M4 8h14l-3-3M20 16H6l3 3',
    paste: 'M9 3h6v4H9zM7 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-1',
    search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4',
    filter: 'M4 6h16M7 12h10M10 18h4',
    close: 'M6 6l12 12M18 6L6 18',
    keys: 'M6 6h.01M12 6h.01M18 6h.01M6 12h.01M12 12h.01M18 12h.01M12 18h.01',
    lock: 'M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4',
    del: 'M9 5h11v14H9l-6-7zM12.5 9.5l5 5M17.5 9.5l-5 5',
    pulse: 'M3 12h4l3-7 4 14 3-7h4',
    grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
    download: 'M12 4v12M7 11l5 5 5-5M5 20h14',
    face: 'M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2M9 9v1M15 9v1M12 9v4h-1M9 16c1.7 1.3 4.3 1.3 6 0'
  };
  function icon(name) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', name === 'more' || name === 'keys' ? '3' : '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    var p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', ICONS[name]);
    svg.appendChild(p);
    return svg;
  }

  // ---------- phone back button / gesture ----------
  // <back-stack>
  /**
   * Keeps one browser history entry per thing that Back can close or leave, so the phone's Back does
   * that instead of closing the app. With nothing left to go back to, Back closes the app as usual.
   *   depth(): how many such things there are now.   pop(): close or leave the topmost one.
   * Call the returned function after anything that may have changed depth().
   */
  function backStack(win, depth, pop) {
    var hist = win.history, at = 0, moving = null, queued = false;
    function read() { var s = hist.state; return (s && s.finBack) || 0; }
    function settle() {
      queued = false;
      if (moving) return; // continues when the browser has finished going back
      var want = depth();
      while (at < want) hist.pushState({ finBack: ++at }, '');
      if (at > want) {
        moving = win.setTimeout(arrived, 600); // in case the browser never reports back
        hist.go(want - at);
      }
    }
    function arrived() { win.clearTimeout(moving); moving = null; at = read(); settle(); }
    function sync() { if (!queued) { queued = true; win.setTimeout(settle, 0); } }
    win.addEventListener('popstate', function () {
      if (moving) { arrived(); return; }
      at = read();
      for (var n = depth() - at; n > 0; n--) pop();
      sync();
    });
    try { hist.scrollRestoration = 'manual'; } catch (e) { /* the app restores the scroll itself */ }
    at = read(); // after a reload the old entries are still there
    return sync;
  }
  // </back-stack>
  /** Form on top first, then the previous screen; on the PIN screens, back to the profiles. */
  var syncBack = IS_GAS ? function () {} : backStack(window,
    function () { return S.boot ? S.modals.length + S.trail.length : S.lockBack ? 1 : 0; },
    function () {
      if (!S.boot) { showLogin(); return; }
      if (S.modals.length) { S.modals[S.modals.length - 1].close(); return; }
      var p = S.trail.pop();
      if (!p) return;
      S.accountId = p.accountId;
      go(p.view, p);
    });
  var TABS = ['transactions', 'accounts', 'more']; // Back from these goes Home
  /** Remember where Back should lead before moving from the current screen to another one. */
  function leaveTrail(view) {
    if (view === S.view) return;
    var i = S.trail.map(function (p) { return p.view; }).indexOf(view);
    if (view === 'dashboard') S.trail = [];
    else if (TABS.indexOf(view) >= 0) S.trail = [{ view: 'dashboard', y: 0 }];
    else if (i >= 0) S.trail = S.trail.slice(0, i);
    else S.trail.push({ view: S.view, accountId: S.accountId, y: window.pageYOffset || 0 });
  }

  // ---------- modal ----------
  function openModal(title, body, opts) {
    opts = opts || {};
    var closed = false;
    var backdrop = h('div', { 'class': 'modal-backdrop' });
    var dialog = h('div', { 'class': 'modal' + (opts.cls ? ' ' + opts.cls : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      opts.bare ? null : h('div', { 'class': 'modal-head' }, h('h2', null, title), h('button', { 'class': 'icon-btn', type: 'button', 'aria-label': 'Close', onclick: function () { close(); } }, '×')),
      h('div', { 'class': 'modal-body' }, body));
    backdrop.appendChild(dialog);
    backdrop.addEventListener('mousedown', function (e) { if (e.target === backdrop) close(); });
    function onKey(e) { if (e.key === 'Escape' && S.modals[S.modals.length - 1] === api) close(); }
    document.addEventListener('keydown', onKey);
    hideToast(); // it would cover the form's buttons
    document.body.appendChild(backdrop);
    var api = { close: close, el: dialog };
    S.modals.push(api);
    syncBack();
    function close() {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKey);
      if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      S.modals = S.modals.filter(function (m) { return m !== api; });
      syncBack();
      Charts.hideTip();
      if (opts.onClose) opts.onClose();
    }
    setTimeout(function () {
      var f = dialog.querySelector('[data-autofocus]') || dialog.querySelector('input:not([type=hidden]),select,textarea');
      if (f) f.focus();
    }, 30);
    return api;
  }
  function closeAllModals() { S.modals.slice().forEach(function (m) { m.close(); }); }
  function confirmDialog(title, message, okLabel) {
    return new Promise(function (resolve) {
      var m = openModal(title, h('div', null, h('p', null, message), h('div', { 'class': 'actions' },
        h('button', { 'class': 'btn', type: 'button', onclick: function () { m.close(); } }, 'Cancel'),
        h('button', { 'class': 'btn btn-primary', type: 'button', 'data-autofocus': true, onclick: function () { resolve(true); m.close(); } }, okLabel || 'OK'))),
        { onClose: function () { resolve(false); } });
    });
  }

  // ---------- formatting ----------
  var fmtCache = {};
  function settings() { return (S.boot && S.boot.settings) || { currency: 'IDR', locale: 'id-ID', decimals: '' }; }
  function moneyFormatter() {
    var st = settings();
    var key = st.locale + '|' + st.currency + '|' + st.decimals;
    if (!fmtCache[key]) {
      var opts = { style: 'currency', currency: st.currency };
      var dec = st.decimals === '' || st.decimals == null ? (st.currency === 'IDR' ? 0 : null) : Number(st.decimals);
      if (dec != null) { opts.minimumFractionDigits = dec; opts.maximumFractionDigits = dec; }
      try { fmtCache[key] = new Intl.NumberFormat(st.locale, opts); } catch (e) {
        try { fmtCache[key] = new Intl.NumberFormat('en-US', opts); } catch (e2) { fmtCache[key] = new Intl.NumberFormat('en-US'); }
      }
    }
    return fmtCache[key];
  }
  function money(n) { return n == null || isNaN(n) ? '-' : moneyFormatter().format(n); }

  // ---------- number inputs: live thousand dots (1.500.000), comma for decimals ----------
  // <num-format> pure helpers, also run by test/num-format.test.js
  function numSig(s) { return String(s).replace(/[^0-9,\-\u2212]/g, ''); }
  // Re-group what the user typed. null = leave it alone (letters such as "50rb" or "Rp", parsed on save).
  function numTyped(raw, dec, neg) {
    var s = String(raw == null ? '' : raw);
    if (/[a-z]/i.test(s)) return null;
    var minus = !!neg && /^\s*[-\u2212]/.test(s);
    var body = s.replace(/[^0-9,]/g, '');
    if (!dec) body = body.replace(/,/g, '');
    var i = body.indexOf(',');
    var intp = i < 0 ? body : body.slice(0, i);
    var frac = i < 0 ? null : body.slice(i + 1).replace(/,/g, '').slice(0, dec);
    intp = intp.replace(/^0+(?=\d)/, '');
    if (intp === '' && frac != null) intp = '0';
    var out = intp.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + (frac != null ? ',' + frac : '');
    return (minus ? '-' : '') + out;
  }
  // A stored number (or numeric string such as "1500000.5") shown the same way.
  function numShow(v, dec, neg) {
    if (v === '' || v == null) return '';
    var x = typeof v === 'number' ? v : Number(String(v).trim());
    if (!isFinite(x)) { var t = numTyped(v, dec, neg); return t == null ? String(v) : t; }
    var p = Math.abs(x).toFixed(dec || 0).split('.');
    var frac = p[1] ? p[1].replace(/0+$/, '') : '';
    return numTyped((x < 0 ? '-' : '') + p[0] + (frac ? ',' + frac : ''), dec, neg);
  }
  // Formatted text back to a plain number for saving: "1.500.000,5" -> 1500000.5.
  // Sent as a number, not text, so "1,234" can never be re-read as 1234. Blanks and text with letters ("50rb") pass through.
  function numRaw(v) {
    var s = String(v == null ? '' : v).trim();
    if (s === '' || /[a-z]/i.test(s)) return s;
    var t = s.replace(/\u2212/g, '-').replace(/[^0-9,\-]/g, '').replace(',', '.');
    var n = Number(t);
    return t !== '' && t !== '-' && isFinite(n) ? n : s;
  }
  // </num-format>
  function numVal(v) { var n = Number(numRaw(v)); return isFinite(n) ? n : 0; }
  // Format an input as you type and keep the cursor next to the same digit.
  // opt.decimals: digits allowed after the comma (default 2); opt.negative: allow a leading minus.
  function numField(el, opt) {
    opt = opt || {};
    var dec = opt.decimals == null ? 2 : opt.decimals, neg = !!opt.negative;
    el.value = numShow(el.value, dec, neg);
    var prev = el.value;
    el.addEventListener('input', function (e) {
      var v = el.value, caret = el.selectionStart == null ? v.length : el.selectionStart;
      var it = (e && e.inputType) || '';
      if (dec && it === 'insertText' && e.data === '.' && v.indexOf(',') < 0 && caret === v.length && v.charAt(caret - 1) === '.') {
        v = v.slice(0, caret - 1) + ','; // a dot typed at the end starts the decimals
      } else if ((it === 'deleteContentBackward' || it === 'deleteContentForward') && v.length < prev.length && numSig(v) === numSig(prev)) {
        // only a thousands dot was deleted: delete the digit beside it instead
        var j;
        if (it === 'deleteContentBackward') { for (j = caret - 1; j >= 0 && !/\d/.test(v.charAt(j)); j--); if (j >= 0) { v = v.slice(0, j) + v.slice(j + 1); caret = j; } }
        else { for (j = caret; j < v.length && !/\d/.test(v.charAt(j)); j++); if (j < v.length) v = v.slice(0, j) + v.slice(j + 1); }
      }
      var out = numTyped(v, dec, neg);
      if (out == null) { if (el.value !== v) el.value = v; prev = v; return; }
      var n = numSig(v.slice(0, caret)).length, atEnd = caret >= v.length;
      if (out !== el.value) el.value = out;
      prev = out;
      if (document.activeElement === el) {
        var p = out.length;
        if (!atEnd) { var c = 0; p = 0; for (var k = 0; k < out.length && c < n; k++) { if (/[0-9,\-]/.test(out.charAt(k))) c++; p = k + 1; } }
        try { el.setSelectionRange(p, p); } catch (x) { /* some input types refuse */ }
      }
    });
    return el;
  }
  function signed(n) { return (n > 0 ? '+' : '') + money(n); }
  function compact(n) {
    try { return new Intl.NumberFormat(settings().locale, { notation: 'compact', maximumFractionDigits: 1 }).format(n); } catch (e) { return String(Math.round(n)); }
  }
  function plain(n, d) { try { return new Intl.NumberFormat(settings().locale, { maximumFractionDigits: d == null ? 2 : d }).format(n); } catch (e) { return String(n); } }
  function fmtDate(iso) { if (!iso) return ''; var p = iso.split('-'); return +p[2] + ' ' + MONTHS[+p[1] - 1] + ' ' + p[0]; }
  function shortDate(iso) { var p = iso.split('-'); return +p[2] + ' ' + MONTHS[+p[1] - 1]; }
  function fmtMonth(ym) { return MONTHS_LONG[+ym.slice(5, 7) - 1] + ' ' + ym.slice(0, 4); }
  function fmtMonthShort(ym) { return MONTHS[+ym.slice(5, 7) - 1] + ' ' + ym.slice(2, 4); }
  function shiftMonth(ym, n) {
    var y = +ym.slice(0, 4), m = +ym.slice(5, 7) - 1 + n;
    y += Math.floor(m / 12); m = ((m % 12) + 12) % 12;
    return y + '-' + (m < 9 ? '0' : '') + (m + 1);
  }
  function pct(n) { return Math.round(n) + '%'; }
  function typeLabel(t) { return { expense: 'Expense', income: 'Income', transfer: 'Transfer', adjustment: 'Adjustment' }[t] || t; }
  function acctTypeLabel(t) { return { bank: 'Bank', ewallet: 'E-wallet', cash: 'Cash', brokerage: 'Investment' }[t] || t; }
  function levelLabel(l) { return { ok: 'On track', warn: 'Near limit', over: 'Over budget' }[l]; }
  function statusChip(level) { return h('span', { 'class': 'status ' + level }, levelLabel(level)); }

  function accounts(includeArchived) { return (S.boot.accounts || []).filter(function (a) { return includeArchived || !a.archived; }); }
  function accName(id) { var a = (S.boot.accounts || []).filter(function (x) { return x.id === id; })[0]; return a ? a.name : ''; }
  function accountOptions(current, blankLabel) {
    var list = accounts(true).filter(function (a) { return !a.archived || a.id === current; }).map(function (a) { return [a.id, a.name]; });
    return blankLabel ? [['', blankLabel]].concat(list) : list;
  }
  /** Learned add-form shortcuts (see Ledger.addHabits). Empty for data saved by an older version. */
  function habits() { return Object.assign({ lastAccount: {}, cats: {}, again: [] }, S.boot.habits || {}); }
  /** The account last used for this type, else the first one. */
  function defaultAccount(type) {
    var last = habits().lastAccount[type || 'expense'];
    if (last && accounts().some(function (x) { return x.id === last; })) return last;
    var a = accounts().filter(function (x) { return x.type !== 'brokerage'; })[0] || accounts()[0];
    return a ? a.id : '';
  }

  // ---------- theme, idle lock, sign-out ----------
  function applyTheme(t) {
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
    else document.documentElement.removeAttribute('data-theme');
  }
  var lastBump = 0;
  function bumpIdle() {
    if (!S.boot) return;
    var now = Date.now();
    if (now - lastBump < 5000) return;
    lastBump = now;
    clearTimeout(S.idleTimer);
    S.idleTimer = setTimeout(function () { lock('Locked after 30 minutes of inactivity.'); }, IDLE_MS);
  }
  ['pointerdown', 'keydown', 'touchstart', 'scroll'].forEach(function (ev) { document.addEventListener(ev, bumpIdle, { passive: true }); });

  function lock(message) {
    var hadToken = !!TokenStore.get();
    var done = function () { TokenStore.set(null); signedOut(message || 'Locked.'); };
    if (hadToken) call('logout').then(done, done); else done();
  }
  function signedOut(message) {
    clearCache();
    clearTimeout(S.idleTimer);
    TokenStore.set(null);
    S.boot = null;
    S.redraw = null;
    closeAllModals();
    hideToast(); // an Undo must not be left for the next person
    Charts.hideTip();
    showLogin(message);
  }

  // ---------- auth screens ----------
  /** Lock screen look: body colour and browser bar colour follow it while it is shown. */
  function lockChrome(on) {
    document.body.classList.toggle('is-locked', !!on);
    Array.prototype.forEach.call(document.querySelectorAll('meta[name="theme-color"]'), function (m) {
      if (!m.hasAttribute('data-orig')) m.setAttribute('data-orig', m.getAttribute('content') || '');
      m.setAttribute('content', on ? '#1746a8' : m.getAttribute('data-orig'));
    });
  }
  function lockFrame(children) {
    lockChrome(true);
    var inner = h('div', { 'class': 'lock-in' }, children);
    if (!TokenStore.persistent) inner.appendChild(h('p', { 'class': 'lock-note' }, 'This browser blocks storage here, so a page refresh will ask you to sign in again.'));
    var root = h('div', { 'class': 'lock' }, inner);
    clear($('#root')).appendChild(root);
    return root;
  }
  /** Opening screen picture: volcano, sun and blue hills. */
  function sunScene() {
    function el(tag, attrs, kids) {
      var n = document.createElementNS('http://www.w3.org/2000/svg', tag);
      Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
      (kids || []).forEach(function (c) { n.appendChild(c); });
      return n;
    }
    function sun(r, opacity) { return el('circle', { cx: 286, cy: 292, r: r, fill: '#ffffff', opacity: opacity }); }
    function hill(d, fill, opacity) { return el('path', { d: d, fill: fill, opacity: opacity || 1 }); }
    return h('div', { 'class': 'sun-scene', 'aria-hidden': 'true' }, el('svg', { viewBox: '0 0 390 630', preserveAspectRatio: 'xMidYMax slice' }, [
      el('defs', {}, [el('linearGradient', { id: 'sunVol', x1: 0, y1: 0, x2: 0, y2: 1 }, [
        el('stop', { offset: 0, 'stop-color': '#3b6fce' }), el('stop', { offset: 1, 'stop-color': '#8fb6f7' })])]),
      sun(86, .12), sun(62, .18), sun(40, 1),
      hill('M-40 440C40 412 88 330 124 270c4-7 9-8 14-5 7 4 13 4 20 0 5-3 10-2 14 5 36 60 96 140 188 170v60H-40z', 'url(#sunVol)'),
      hill('M148 268c4 0 7-1 10-3 5-3 10-2 14 5 36 60 96 140 188 170v40H190c-4-60-46-130-42-212z', '#a9c8fb', .45),
      hill('M0 418c50-26 96-22 146-2s110 22 160-6c34-18 62-20 84-14v234H0z', '#5b92f2'),
      hill('M0 462c60-32 118-14 170 4s130 14 220-34v198H0z', '#2f69dc'),
      hill('M0 520c40-34 110-46 180-20s140 18 210-10v140H0z', '#1746a8'),
      hill('M0 548c70-30 150-28 220-8s120 12 170 0v90H0z', '#0b2a5b')]));
  }
  function greeting() {
    var hr = new Date().getHours();
    return hr >= 4 && hr < 11 ? 'Good morning' : hr >= 11 && hr < 17 ? 'Good afternoon' : 'Good evening';
  }
  /** Shown while the app starts (same markup as in web/index.html and Index.html). */
  function splash() {
    return h('div', { 'class': 'splash', role: 'status' }, h('span', { 'class': 'splash-mark', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')), h('span', { 'class': 'splash-name' }, 'Finance'));
  }
  function avatar(p, extra) {
    var letter = String(p.name || '?').trim().charAt(0).toUpperCase() || '?';
    return h('span', { 'class': 'av av-' + ((p._i || 0) % 2) + (extra ? ' ' + extra : ''), 'aria-hidden': 'true' }, letter);
  }

  // ---------- Face ID / fingerprint ----------
  // The server gives this phone a random sign-in secret (only its hash is kept there). The secret is
  // stored here encrypted with a key that the phone's Face ID / fingerprint prompt produces
  // (WebAuthn "prf" extension), so it can only be used after a successful biometric check.
  var Bio = (function () {
    function rand(n) { var a = new Uint8Array(n); crypto.getRandomValues(a); return a; }
    function b64(buf) { var s = '', a = new Uint8Array(buf); for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s); }
    function unb64(s) { var bin = atob(s), a = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); return a; }
    function key(prf) { return crypto.subtle.importKey('raw', prf, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']); }
    function storeKey(profileId) { return 'fin.bio.' + profileId; }
    function friendly(e) {
      if (e && (e.name === 'NotAllowedError' || e.name === 'AbortError')) return new Error('Cancelled. You can use your PIN instead.');
      if (e && e.name === 'InvalidStateError') return new Error('This phone already has a key for this profile. Try again.');
      return e instanceof Error ? e : new Error(String(e));
    }
    function prfFrom(cred) {
      var ext = cred.getClientExtensionResults ? cred.getClientExtensionResults() : {};
      return ext && ext.prf && ext.prf.results && ext.prf.results.first ? ext.prf.results.first : null;
    }
    function assertPrf(credId, salt) {
      return navigator.credentials.get({ publicKey: {
        challenge: rand(32), allowCredentials: [{ type: 'public-key', id: credId }], userVerification: 'required', timeout: 60000,
        extensions: { prf: { eval: { first: salt } } }
      } }).then(function (cred) {
        var out = prfFrom(cred);
        if (!out) throw new Error('This phone can\'t unlock with Face ID or fingerprint here. Use your PIN.');
        return out;
      });
    }
    return {
      supported: function () {
        return !IS_GAS && !!(window.isSecureContext && window.PublicKeyCredential && navigator.credentials && window.crypto && crypto.subtle);
      },
      has: function (profileId) { return !!Persist.get(storeKey(profileId)); },
      forget: function (profileId) { Persist.del(storeKey(profileId)); },
      /** Create the passkey, get its secret key, then ask the server (with the PIN) for a sign-in secret. */
      enroll: function (profile, pin) {
        var salt = rand(32), credId;
        return navigator.credentials.create({ publicKey: {
          challenge: rand(32), rp: { name: 'Finance' },
          user: { id: rand(16), name: 'finance-' + profile.id, displayName: profile.name + ' (Finance)' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
          authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
          timeout: 60000, extensions: { prf: { eval: { first: salt } } }
        } }).then(function (cred) {
          credId = new Uint8Array(cred.rawId);
          var ext = cred.getClientExtensionResults ? cred.getClientExtensionResults() : {};
          if (!ext.prf || ext.prf.enabled === false) throw new Error('This phone or browser can\'t use Face ID or fingerprint for this app. Update the phone, or keep using your PIN.');
          return prfFrom(cred) || assertPrf(credId, salt);
        }).then(function (prf) {
          return call('bioEnroll', { pin: pin }).then(function (k) {
            var iv = rand(12);
            return key(prf).then(function (aes) { return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, aes, new TextEncoder().encode(k.secret)); })
              .then(function (ct) { Persist.set(storeKey(profile.id), { v: 1, cred: b64(credId), salt: b64(salt), iv: b64(iv), ct: b64(ct), device: k.device }); });
          });
        }).catch(function (e) { throw friendly(e); });
      },
      /** Face ID / fingerprint prompt, then sign in. Resolves like a PIN login. */
      unlock: function (profileId) {
        var r = Persist.get(storeKey(profileId));
        if (!r) return Promise.reject(new Error('Face ID is not set up on this phone.'));
        return assertPrf(unb64(r.cred), unb64(r.salt)).then(key).then(function (aes) {
          return crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(r.iv) }, aes, unb64(r.ct));
        }).then(function (plain) {
          return call('bioLogin', { profile: profileId, device: r.device, secret: new TextDecoder().decode(plain), home: true });
        }).catch(function (e) {
          if (e && e.code === 'BIO_GONE') Persist.del(storeKey(profileId));
          if (e && e.name === 'OperationError') { Persist.del(storeKey(profileId)); e = new Error('Face ID sign-in needs to be set up again. Use your PIN.'); }
          throw friendly(e);
        });
      },
      device: function (profileId) { var r = Persist.get(storeKey(profileId)); return r ? r.device : null; }
    };
  })();

  function showLogin(message) {
    S.lockBack = false;
    syncBack();
    applyTheme('system');
    var msg = h('p', { 'class': 'lock-msg', role: 'status' }, message || '');
    var list = h('div', { 'class': 'lock-profiles' }, h('p', { 'class': 'lock-sub' }, 'Loading...'));
    lockFrame([
      sunScene(),
      h('div', { 'class': 'sun-head' }, h('p', null, greeting()), h('h1', null, 'Who\'s in?')),
      h('div', { 'class': 'sun-sheet' }, msg, list)
    ]).classList.add('sun');
    var saved = Persist.get('fin.profiles');
    var savedJson = saved ? JSON.stringify(saved) : '';
    if (saved) drawProfiles(saved); // instant; refreshed below (lock status etc.)
    call('profiles').then(function (profiles) {
      Persist.set('fin.profiles', profiles);
      if (JSON.stringify(profiles) !== savedJson && document.body.contains(list)) drawProfiles(profiles);
    }).catch(function (e) { if (!saved) { msg.className = 'lock-msg err'; msg.textContent = e.message; } });
    function drawProfiles(profiles) {
      clear(list);
      var last = Persist.get('fin.lastProfile');
      profiles.forEach(function (p, i) {
        p._i = i;
        var bioOn = p.ready && p.hasPin && !p.lockedMinutes && Bio.supported() && Bio.has(p.id);
        var how = !p.ready ? 'Not set up' : p.lockedMinutes ? 'Locked for ' + p.lockedMinutes + ' min' : !p.hasPin ? 'Set your PIN' : bioOn ? 'Face ID or fingerprint' : 'Enter PIN';
        list.appendChild(h('button', { 'class': 'lock-prof' + (p.id === last ? ' last' : ''), type: 'button', disabled: !p.ready,
          'aria-label': p.name + ', ' + how, onclick: function () { openProfile(p); } },
          avatar(p), h('span', { 'class': 'who' }, h('span', { 'class': 'nm' }, p.name), h('span', { 'class': 'how' }, how)), icon(bioOn ? 'face' : p.lockedMinutes ? 'lock' : 'keys')));
      });
    }
  }

  /** Tap on a profile: Face ID at once when this phone has it for them (the tap lets the prompt open), else the PIN pad. */
  function openProfile(p) {
    S.lockBack = true;
    syncBack();
    if (!p.hasPin) { showSetup(p); return; }
    if (!p.lockedMinutes && Bio.supported() && Bio.has(p.id)) showBio(p); else showPin(p);
  }

  function signedIn(res) {
    if (S.boot) return; // already in (e.g. the PIN finished while a Face ID prompt was still open)
    TokenStore.set(res.token);
    enterApp(res);
  }

  function pinInput(props) {
    var el = input(Object.assign({ type: 'password', inputmode: 'numeric', pattern: '[0-9]*', maxlength: 6, autocomplete: 'off', 'class': 'input pin-input' }, props || {}));
    el.addEventListener('input', function () { el.value = el.value.replace(/\D/g, '').slice(0, 6); });
    return el;
  }

  function showPin(p, message) {
    var code = '', working = false;
    var bioOn = Bio.supported() && Bio.has(p.id);
    var dots = h('div', { 'class': 'pin-dots', role: 'status' });
    for (var i = 0; i < 6; i++) dots.appendChild(h('i'));
    var msg = h('p', { 'class': 'lock-msg' + (message ? ' err' : ''), role: 'alert' }, message || '');
    var back = h('button', { 'class': 'key ghost', type: 'button', onclick: backspace });
    function paint() {
      Array.prototype.forEach.call(dots.children, function (d, i) { d.classList.toggle('on', i < code.length); });
      dots.setAttribute('aria-label', code.length + ' of 6 digits entered');
      clear(back).appendChild(code ? icon('del') : document.createTextNode('Cancel'));
      back.setAttribute('aria-label', code ? 'Delete' : 'Back to profiles');
    }
    function backspace() {
      if (working) return;
      if (code) { code = code.slice(0, -1); paint(); } else showLogin();
    }
    function press(d) {
      if (working || code.length >= 6) return;
      code += d;
      msg.textContent = '';
      paint();
      if (code.length === 6) submit();
    }
    function submit() {
      working = true;
      dots.classList.remove('shake');
      dots.classList.add('busy');
      call('login', { profile: p.id, pin: code, home: true }).then(signedIn).catch(function (e) {
        working = false;
        code = '';
        dots.classList.remove('busy');
        paint();
        msg.className = 'lock-msg err';
        msg.textContent = e.message;
        void dots.offsetWidth; // restart the shake
        dots.classList.add('shake');
      });
    }
    var pad = h('div', { 'class': 'keypad' });
    '123456789'.split('').forEach(function (d) { pad.appendChild(h('button', { 'class': 'key', type: 'button', onclick: function () { press(d); } }, d)); });
    pad.appendChild(bioOn ? h('button', { 'class': 'key ghost', type: 'button', 'aria-label': 'Use Face ID or fingerprint', onclick: function () { if (!working) showBio(p); } }, icon('face')) : h('span'));
    pad.appendChild(h('button', { 'class': 'key', type: 'button', onclick: function () { press('0'); } }, '0'));
    pad.appendChild(back);
    var root = lockFrame([
      h('div', { 'class': 'lock-top' }, avatar(p, 'sm'), h('h2', null, p.name), h('p', { 'class': 'lock-sub' }, 'Enter your PIN'), dots, msg),
      pad
    ]);
    paint();
    // A computer keyboard works too.
    function onKey(e) {
      if (!document.body.contains(root)) { document.removeEventListener('keydown', onKey); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (/^[0-9]$/.test(e.key)) { e.preventDefault(); press(e.key); }
      else if (e.key === 'Backspace') { e.preventDefault(); if (code) backspace(); }
      else if (e.key === 'Escape' && !working) showLogin();
    }
    document.addEventListener('keydown', onKey);
  }

  /** Face ID / fingerprint: the prompt opens at once; cancel or failure falls back to the PIN pad. */
  function showBio(p) {
    var root = lockFrame([
      h('div', { 'class': 'bio-ring' }, avatar(p)),
      h('h2', { 'class': 'bio-title' }, 'Unlocking ' + p.name + '…'),
      h('p', { 'class': 'lock-sub' }, 'Face ID or fingerprint'),
      h('button', { 'class': 'lock-ghost-btn', type: 'button', onclick: function () { showPin(p); } }, 'Enter PIN instead')
    ]);
    Bio.unlock(p.id).then(signedIn).catch(function (e) {
      if (document.body.contains(root)) showPin(p, e.message);
    });
  }

  function showSetup(p) {
    var code = input({ autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'XXXXX-XXXXX', 'data-autofocus': true });
    var pin1 = pinInput({ 'aria-label': 'New PIN', autocomplete: 'new-password' });
    var pin2 = pinInput({ 'aria-label': 'Confirm PIN', autocomplete: 'new-password' });
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-primary', type: 'submit', style: 'width:100%' }, 'Set PIN');
    function submit() {
      err.textContent = '';
      if (!/^\d{6}$/.test(pin1.value)) { err.textContent = 'PIN must be exactly 6 digits.'; return; }
      if (pin1.value !== pin2.value) { err.textContent = 'The two PINs do not match.'; return; }
      busy(btn, call('setupPin', { profile: p.id, code: code.value, pin: pin1.value, home: true })).then(signedIn).catch(function (e) { err.textContent = e.message; });
    }
    lockFrame([
      h('div', { 'class': 'lock-top' }, avatar(p, 'sm')),
      h('div', { 'class': 'auth-card' },
        h('h1', null, 'Set up ' + p.name), h('p', { 'class': 'muted' }, 'Enter the one-time setup code from the app owner, then choose a 6-digit PIN.'),
        h('form', { 'class': 'stack', style: 'margin-top:16px', onsubmit: function (e) { e.preventDefault(); submit(); } },
          field('Setup code', code), field('New PIN', pin1), field('Confirm PIN', pin2), err, btn),
        h('button', { 'class': 'btn btn-ghost', type: 'button', style: 'margin-top:8px', onclick: function () { showLogin(); } }, '‹ Back'))
    ]);
  }

  // ---------- app shell & navigation ----------
  var VIEWS = {
    dashboard: { title: 'Home', render: renderDashboard },
    insights: { title: 'Insights', render: renderInsights },
    transactions: { title: 'Activity', render: renderTransactions },
    accounts: { title: 'Accounts', render: renderAccounts },
    account: { title: 'Account', render: renderAccountDetail },
    plan: { title: 'Budgets & goals', render: renderPlan },
    recurring: { title: 'Recurring', render: renderRecurring },
    invest: { title: 'Investments', render: renderInvest },
    review: { title: 'Review queue', render: renderReview },
    settings: { title: 'Settings', render: renderSettings },
    more: { title: 'More', render: renderMore }
  };
  var NAV = [['dashboard', 'Home', 'home'], ['insights', 'Insights', 'pulse'], ['transactions', 'Activity', 'list'], ['accounts', 'Accounts', 'wallet'],
    ['plan', 'Budgets & goals', 'target'], ['recurring', 'Recurring', 'repeat'], ['invest', 'Investments', 'chart'],
    ['review', 'Review queue', 'inbox'], ['settings', 'Settings', 'gear']];
  var MORE = ['insights', 'plan', 'recurring', 'invest', 'review', 'settings']; // phone "More" menu
  // Email import is switched off in the app for now (server code stays). Set to true to bring back
  // the Review queue, its banner and the Email import settings card.
  var EMAIL_IMPORT = false;
  if (!EMAIL_IMPORT) {
    NAV = NAV.filter(function (n) { return n[0] !== 'review'; });
    MORE = MORE.filter(function (v) { return v !== 'review'; });
    delete VIEWS.review;
  }

  /**
   * Open the app with an existing session. If this device has saved data for the last profile,
   * show it immediately and refresh in the background (an expired session goes to the PIN
   * screen). Otherwise one request for profile + dashboard.
   */
  function loadApp() {
    var pid = Persist.get('fin.lastProfile');
    var saved = pid ? Persist.get('fin.cache.' + pid) : null;
    if (saved && saved.bootstrap && saved.bootstrap.profile && saved.bootstrap.profile.id === pid) {
      startShell(saved.bootstrap);
      cachedFetch('bootstrap', LOADERS.bootstrap).then(function (b) {
        if (!S.boot) return;
        S.boot = b;
        applyTheme(b.settings.theme);
        updateBadges();
        setTimeout(prefetch, 300);
      }).catch(function (e) { if (e.code !== 'AUTH' && e.code !== 'NET') toast(e.message); });
      return;
    }
    lockChrome(true);
    clear($('#root')).appendChild(splash());
    call('home').then(enterApp).catch(function (e) { if (e.code !== 'AUTH') showLogin(e.message); });
  }

  /** Draw the app for a profile from whatever data is available (saved copy or fresh). */
  function startShell(boot, fresh) {
    lockChrome(false);
    clearCache();
    S.boot = boot;
    Object.keys(fresh || {}).forEach(function (k) { cachePut(k, fresh[k]); }); // fresh first, so hydrate won't override
    hydrateCache(boot.profile.id);
    Persist.set('fin.lastProfile', boot.profile.id);
    fmtCache = {};
    applyTheme(boot.settings.theme);
    renderShell();
    lastBump = 0;
    bumpIdle();
    S.trail = S.view === 'dashboard' ? [] : [{ view: 'dashboard', y: 0 }];
    go(S.view);
  }

  /** res: { boot, dashboard? } from home/login/setupPin. */
  function enterApp(res) {
    if (!res || !res.boot) { clear($('#root')); call('home').then(enterApp).catch(function (e) { if (e.code !== 'AUTH') showLogin(e.message); }); return; }
    var fresh = { bootstrap: res.boot };
    if (res.dashboard) fresh[cacheKey('dashboard', { month: res.boot.today.slice(0, 7) })] = res.dashboard;
    startShell(res.boot, fresh);
    setTimeout(prefetch, 400);
  }

  function renderShell() {
    var root = clear($('#root'));
    var side = h('aside', { 'class': 'sidebar' },
      h('div', { 'class': 'brand' }, h('h2', null, 'Finance'), h('div', { 'class': 'who' }, S.boot.profile.name)));
    NAV.forEach(function (n) {
      side.appendChild(h('button', { 'class': 'nav-btn', type: 'button', 'data-view': n[0], onclick: function () { go(n[0]); } },
        icon(n[2]), n[1], n[0] === 'review' ? h('span', { 'class': 'nav-count hidden', id: 'review-count' }) : null));
    });
    side.appendChild(h('div', { 'class': 'bottom' }, h('button', { 'class': 'btn', type: 'button', onclick: function () { lock(); } }, icon('lock'), 'Lock')));
    var main = h('main', { 'class': 'main' },
      h('div', { 'class': 'topbar' }, h('h1', { id: 'view-title' }),
        h('div', { 'class': 'row' },
          h('button', { 'class': 'btn desktop-only', type: 'button', onclick: openPaste }, 'Paste to log'),
          h('button', { 'class': 'btn btn-primary desktop-only', type: 'button', onclick: function () { openTxForm(); } }, '+ Add transaction'),
          h('button', { 'class': 'icon-btn mobile-only', type: 'button', 'aria-label': 'Lock', onclick: function () { lock(); } }, icon('lock')))),
      h('section', { id: 'view' }));
    var bn = function (v, label, ic) { return h('button', { type: 'button', 'data-view': v, 'aria-label': label, onclick: function () { go(v); } }, icon(ic), h('span', { 'class': 'nav-label' }, label)); };
    var bottom = h('nav', { 'class': 'bottomnav', 'aria-label': 'Main' },
      bn('dashboard', 'Home', 'home'), bn('transactions', 'Activity', 'list'),
      h('button', { 'class': 'fab', type: 'button', 'aria-label': 'Add transaction', onclick: function () { openTxForm(); } }, icon('plus')),
      bn('accounts', 'Accounts', 'wallet'), bn('more', 'More', 'more'), h('span', { 'class': 'nav-ind off', 'aria-hidden': 'true' }));
    root.appendChild(h('div', { 'class': 'app' }, side, main));
    root.appendChild(bottom);
    updateBadges();
  }

  function updateBadges() {
    var el = $('#review-count');
    if (!el || !S.boot) return;
    el.textContent = S.boot.reviewPending ? String(S.boot.reviewPending) : '';
    el.classList.toggle('hidden', !S.boot.reviewPending);
  }

  /** back: the trail entry when this is a step back (keeps its scroll position). */
  function go(view, back) {
    if (!S.boot) return;
    if (!VIEWS[view]) view = 'dashboard';
    if (!back) leaveTrail(view);
    S.view = view;
    syncBack();
    S.redraw = null;
    Charts.hideTip();
    document.querySelectorAll('[data-view]').forEach(function (b) {
      var v = b.getAttribute('data-view');
      var cur = v === view || (v === 'accounts' && view === 'account') || (v === 'more' && MORE.indexOf(view) >= 0 && !b.closest('.sidebar'));
      if (cur) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    var NAV_POS = { dashboard: 0, transactions: 1, accounts: 3, account: 3, more: 4 };
    var pos = NAV_POS[view] != null ? NAV_POS[view] : (MORE.indexOf(view) >= 0 ? 4 : -1);
    var ind = $('.bottomnav .nav-ind');
    if (ind) {
      if (pos >= 0) ind.parentNode.style.setProperty('--nav-i', String(pos));
      ind.classList.toggle('off', pos < 0);
    }
    $('#view-title').textContent = view === 'dashboard' ? 'Hi, ' + S.boot.profile.name : VIEWS[view].title;
    var el = clear($('#view'));
    el.appendChild(h('div', { 'class': 'loading' }, 'Loading...'));
    var token = {};
    S.navToken = token;
    var alive = function () { return S.navToken === token && !!S.boot; };
    Promise.resolve().then(function () { return VIEWS[view].render(el, alive); }).then(function () { if (back && back.y && alive()) window.scrollTo(0, back.y); }).catch(function (e) {
      if (alive() && e.code !== 'AUTH') { clear(el).appendChild(errorBlock(e)); }
    });
    window.scrollTo(0, 0);
  }

  /** Reload balances/categories and redraw the current view (after any change). */
  function refreshAll() {
    var after = S.lastAfter;
    S.lastAfter = null;
    invalidateCache(); // everything refreshes; screens keep showing what they have meanwhile
    if (after && after.boot) {
      // The save already returned fresh balances (and the current screen): no extra request.
      S.boot = after.boot;
      cachePut('bootstrap', after.boot);
      if (after.key && after.view) cachePut(after.key, after.view);
      updateBadges();
      go(S.view);
      setTimeout(prefetch, 300);
      return Promise.resolve();
    }
    return call('bootstrap').then(function (b) {
      S.boot = b;
      cachePut('bootstrap', b);
      updateBadges();
      go(S.view);
      setTimeout(prefetch, 600);
    }).catch(function (e) { if (e.code !== 'AUTH') toast(e.message); });
  }

  window.addEventListener('resize', debounce(function () { if (S.redraw) S.redraw(); }, 200));

  // ---------- dashboard ----------
  function tile(label, value, sub, cls) {
    return h('div', { 'class': 'card tile ' + (cls || 'span-3') }, h('div', { 'class': 'label' }, label), h('div', { 'class': 'value num' }, value), sub ? h('div', { 'class': 'sub' }, sub) : null);
  }
  function deltaText(cur, base, suffix) {
    if (!(base > 0)) return 'No spending to compare ' + suffix.replace(/^vs /, 'with ');
    var d = ((cur - base) / base) * 100;
    if (Math.abs(d) < 0.5) return 'Same as ' + suffix.replace(/^vs /, '');
    return (d > 0 ? '▲ ' : '▼ ') + Math.abs(Math.round(d)) + '% ' + (d > 0 ? 'more' : 'less') + ' ' + suffix;
  }
  function banner(text, actions) {
    return h('div', { 'class': 'banner' }, h('span', null, text), actions ? h('div', { 'class': 'row' }, actions) : null);
  }
  /** A due recurring item with Record and Skip (Recurring screen). */
  function reminderBanner(r) {
    var when = r.status === 'overdue' ? 'overdue by ' + (-r.days) + ' day' + (r.days === -1 ? '' : 's') : r.status === 'today' ? 'due today' : 'due in ' + r.days + ' day' + (r.days === 1 ? '' : 's');
    return banner('⏰ ' + r.name + ' — ' + money(r.amount) + ' ' + when + ' (' + fmtDate(r.next_due) + ')', [
      h('button', { 'class': 'btn btn-sm btn-primary', type: 'button', onclick: function () { openRecPost(r); } }, 'Record'),
      h('button', { 'class': 'btn btn-sm', type: 'button', onclick: function (e) { skipRec(r, e.target); } }, 'Skip')
    ]);
  }

  /** "± Rp 1,2 jt": a rounded amount. Exact remaining budgets tempt people to spend up to the last rupiah. */
  function roughly(n) {
    if (!(n > 0)) return 0;
    var step = Math.pow(10, Math.max(0, Math.floor(Math.log(n) / Math.LN10) - 1));
    return Math.floor(n / step) * step;
  }

  /** Main card on Home: what is left of this month's budgets, or the total balance. */
  function homeHero(d) {
    var limit = d.budgets.reduce(function (s, b) { return s + b.limit; }, 0);
    var spent = d.budgets.reduce(function (s, b) { return s + b.spent; }, 0);
    var key = 'fin.hero.' + S.boot.profile.id;
    var canLeft = limit > 0;
    var box = h('div', { 'class': 'hero home-hero' });
    function draw() {
      var left = canLeft && Persist.get(key) !== 'total';
      clear(box);
      var tab = function (label, on, v) {
        return h('button', { type: 'button', 'aria-pressed': String(on), onclick: function () { Persist.set(key, v); draw(); } }, label);
      };
      box.appendChild(h('div', { 'class': 'h-top' },
        canLeft ? h('div', { 'class': 'h-tabs', role: 'group', 'aria-label': 'Main number' }, tab('Left to spend', left, 'left'), tab('Total balance', !left, 'total'))
          : h('span', { 'class': 'h-label' }, 'Total balance'),
        h('span', { 'class': 'h-label' }, left ? MONTHS_LONG[+d.month.slice(5, 7) - 1] : d.accounts.length + ' account' + (d.accounts.length === 1 ? '' : 's'))));
      if (left) {
        var p = d.month.split('-'), days = new Date(Date.UTC(+p[0], +p[1], 0)).getUTCDate(), day = +d.today.slice(8, 10);
        var rest = limit - spent, daysLeft = days - day + 1;
        var used = spent / limit * 100, time = day / days * 100;
        var pace = rest < 0 ? 'Over budget' : used > time + 5 ? 'Faster than planned' : used < time - 5 ? 'Under budget' : 'On pace';
        var perDay = roughly(rest / daysLeft);
        box.appendChild(h('div', { 'class': 'h-value' }, rest < 0 ? moneyShort(-rest) + ' over' : '± ' + moneyShort(roughly(rest))));
        box.appendChild(h('div', { 'class': 'pace' + (rest < 0 ? ' over' : ''), role: 'img', 'aria-label': pct(used) + ' of budget used, ' + pct(time) + ' of the month gone' },
          h('i', { style: 'width:' + Math.min(100, used).toFixed(1) + '%' }), h('u', { style: 'left:' + Math.min(99, time).toFixed(1) + '%' })));
        box.appendChild(h('div', { 'class': 'h-foot spread' },
          h('span', null, pace + (perDay > 0 ? ' · about ' + moneyShort(perDay) + ' a day' : '')),
          h('span', null, daysLeft === 1 ? 'Last day' : daysLeft + ' days left')));
      } else {
        box.appendChild(h('div', { 'class': 'h-value' }, money(d.accounts.reduce(function (s, a) { return s + a.balance; }, 0))));
        box.appendChild(h('div', { 'class': 'h-split' },
          h('div', { 'class': 'h-cell' }, h('span', null, 'Income'), h('span', null, money(d.thisMonth.income))),
          h('div', { 'class': 'h-cell' }, h('span', null, 'Spent'), h('span', null, money(d.thisMonth.expense)))));
        box.appendChild(h('div', { 'class': 'h-foot' }, deltaText(d.thisMonth.expense, d.prevToDate.expense, 'vs same day last month') +
          (d.invest.cost > 0 ? ' · Holdings ' + money(d.invest.missingPrices ? d.invest.cost : d.invest.marketValue) : '')));
      }
    }
    draw();
    return box;
  }

  /** Bills that are due and budgets near or over their limit. Null when there is nothing to do. */
  function attentionCard(d) {
    var rows = [];
    var row = function (ic, cls, title, sub, label, btnCls, fn) {
      rows.push(h('div', { 'class': 'att-row' }, h('span', { 'class': 'att-ico ' + cls, 'aria-hidden': 'true' }, icon(ic)),
        h('span', { 'class': 'att-main' }, h('span', { 'class': 'm' }, title), h('span', { 'class': 'meta' }, sub)),
        h('button', { 'class': 'btn ' + btnCls, type: 'button', 'aria-label': label + ' ' + title, onclick: fn }, label)));
    };
    if (EMAIL_IMPORT && d.reviewPending) row('inbox', '', 'Imported items', d.reviewPending + ' waiting for review', 'Review', '', function () { go('review'); });
    d.reminders.forEach(function (r) {
      var when = r.status === 'overdue' ? 'overdue by ' + (-r.days) + ' day' + (r.days === -1 ? '' : 's') : r.status === 'today' ? 'due today' : r.days === 1 ? 'due tomorrow' : 'due in ' + r.days + ' days';
      row('repeat', r.status === 'overdue' ? 'warn' : '', r.name, money(r.amount) + ' · ' + when, 'Record', 'btn-primary', function () { openRecPost(r); });
    });
    d.budgets.filter(function (b) { return b.level !== 'ok'; }).sort(function (a, b) { return b.pct - a.pct; }).forEach(function (b) {
      row('target', 'warn', b.category, b.remaining < 0 ? money(-b.remaining) + ' over budget' : pct(b.pct) + ' of budget used', 'View', '', function () { go('plan'); });
    });
    if (!rows.length) return null;
    var box = h('div', { 'class': 'att' }, rows.slice(0, 4));
    if (rows.length > 4) {
      var more = h('button', { 'class': 'link-btn att-more', type: 'button', onclick: function () {
        box.removeChild(more);
        rows.slice(4).forEach(function (r) { box.appendChild(r); });
      } }, 'Show ' + (rows.length - 4) + ' more');
      box.appendChild(more);
    }
    return h('section', null, h('div', { 'class': 'sect-head' }, h('h2', null, 'Needs attention')), box);
  }

  function renderDashboard(el, alive) {
    var month = S.boot.today.slice(0, 7);
    return withCache(cacheKey('dashboard', { month: month }), function () { return call('dashboard', { month: month }); }, el, alive, function (d) {
      if (!alive()) return;
      clear(el);
      S.boot.reviewPending = d.reviewPending;
      updateBadges();
      var week = (d.last7 || []).reduce(function (s, x) { return s + x.amount; }, 0);
      el.appendChild(h('div', { 'class': 'dash-b' },
        homeHero(d),
        attentionCard(d),
        h('section', null,
          h('div', { 'class': 'sect-head' }, h('h2', null, 'Recent'), d.recent.length ? h('button', { 'class': 'link-btn', type: 'button', onclick: function () { go('transactions'); } }, 'See all ›') : null),
          d.recent.length ? txItems(d.recent) : empty('No transactions yet. Tap + to add your first one.')),
        d.recent.length ? h('button', { 'class': 'more-row ins-link', type: 'button', onclick: function () { S.month = null; go('insights'); } },
          icon('chart'), h('span', { 'class': 'mr-title' }, 'Insights'), h('span', { 'class': 'mr-value' }, money(week) + ' in 7 days'), h('span', { 'class': 'mr-chev', 'aria-hidden': 'true' }, '›')) : null));
    });
  }

  // ---------- insights (charts, month by month) ----------
  function renderInsights(el, alive) {
    var month = S.month || S.boot.today.slice(0, 7);
    return withCache(cacheKey('dashboard', { month: month }), function () { return call('dashboard', { month: month }); }, el, alive, function (d) {
      if (!alive()) return;
      clear(el);
      var top = h('div', { 'class': 'dash-b' });
      top.appendChild(h('div', { 'class': 'hero' },
        h('div', { 'class': 'h-top' },
          h('span', { 'class': 'h-label' }, 'Spent'),
          h('span', { 'class': 'pill-nav' },
            h('button', { type: 'button', 'aria-label': 'Previous month', onclick: function () { S.month = shiftMonth(d.month, -1); go('insights'); } }, '‹'),
            MONTHS[+d.month.slice(5, 7) - 1] + ' ' + d.month.slice(0, 4),
            h('button', { type: 'button', 'aria-label': 'Next month', disabled: d.isCurrent, onclick: function () { S.month = shiftMonth(d.month, 1); go('insights'); } }, '›'),
            d.isCurrent ? null : h('button', { 'class': 'wide', type: 'button', onclick: function () { S.month = null; go('insights'); } }, 'Now'))),
        h('div', { 'class': 'h-value' }, money(d.thisMonth.expense)),
        h('div', { 'class': 'h-foot' }, deltaText(d.thisMonth.expense, d.isCurrent ? d.prevToDate.expense : d.prevMonth.expense, d.isCurrent ? 'vs same day last month' : 'vs previous month') +
          ' · Income ' + money(d.thisMonth.income))));

      if (d.last7 && d.last7.length) {
        var wmax = Math.max.apply(null, d.last7.map(function (x) { return x.amount; }).concat([1]));
        var wsum = d.last7.reduce(function (s, x) { return s + x.amount; }, 0);
        var DAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
        var bars = h('div', { 'class': 'wbars', role: 'img', 'aria-label': 'Spending per day, last 7 days: ' + d.last7.map(function (x) { return shortDate(x.date) + ' ' + money(x.amount); }).join(', ') });
        d.last7.forEach(function (x, i) {
          var p = x.date.split('-');
          var dow = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])).getUTCDay();
          bars.appendChild(h('div', { 'class': 'wbar' + (i === d.last7.length - 1 ? ' today' : ''), title: shortDate(x.date) + ': ' + money(x.amount), 'aria-hidden': 'true' },
            h('i', { style: 'height:' + Math.max(4, Math.round((x.amount / wmax) * 84)) + 'px' }), DAYS[dow]));
        });
        top.appendChild(h('div', { 'class': 'wcard' },
          h('div', { 'class': 'sect-head' }, h('h2', null, d.isCurrent ? 'Last 7 days' : 'Last 7 days of ' + MONTHS[+d.month.slice(5, 7) - 1]), h('span', { 'class': 'muted small num' }, money(wsum) + ' spent')),
          bars));
      }

      el.appendChild(top);

      var grid = h('div', { 'class': 'grid' });
      var lineCard = card('Spending pace', 'Cumulative, this month vs last', 'span-8');
      var lineBox = h('div'); lineCard.appendChild(lineBox); grid.appendChild(lineCard);
      var catCard = card('Where it went', fmtMonth(d.month), 'span-4');
      var catBox = h('div'); catCard.appendChild(catBox); grid.appendChild(catCard);
      var ieCard = card('Income vs expenses', 'Last 6 months', 'span-6');
      var ieBox = h('div'); ieCard.appendChild(ieBox); grid.appendChild(ieCard);
      var wkCard = card('Weekly spending', 'Last 12 weeks', 'span-6');
      var wkBox = h('div'); wkCard.appendChild(wkBox); grid.appendChild(wkCard);

      el.appendChild(grid);

      function draw() {
        var len = Math.max(d.daily.current.length, d.daily.previous.length);
        var labels = [], cur = [], prev = [];
        for (var i = 0; i < len; i++) {
          labels.push(String(i + 1));
          cur.push(i < d.daily.current.length ? d.daily.current[i] : null);
          prev.push(i < d.daily.previous.length ? d.daily.previous[i] : null);
        }
        var nCur = fmtMonthShort(d.month), nPrev = fmtMonthShort(d.prev);
        Charts.line(lineBox, {
          labels: labels, title: 'Cumulative spending by day',
          series: [{ name: nCur, cls: 's1', values: cur }, { name: nPrev, cls: 's2', values: prev }],
          fmt: money, fmtTick: compact, xTicks: [0, 7, 14, 21, len - 1], tipTitle: function (i) { return 'Day ' + (i + 1); },
          table: { headers: ['Day', nCur, nPrev], rows: labels.map(function (l, i) { return [l, cur[i] == null ? '-' : money(cur[i]), prev[i] == null ? '-' : money(prev[i])]; }) }
        });

        var cats = d.categories.slice(0, 7).map(function (c) { return { label: c.category, value: c.amount }; });
        var rest = d.categories.slice(7).reduce(function (s, c) { return s + c.amount; }, 0);
        if (rest > 0) cats.push({ label: 'Everything else', value: rest });
        if (cats.length) {
          Charts.hbars(catBox, { items: cats, fmt: money, total: d.thisMonth.expense,
            table: { headers: ['Category', 'Amount'], rows: d.categories.map(function (c) { return [c.category, money(c.amount)]; }) } });
        } else { clear(catBox).appendChild(empty('No spending this month yet.')); }

        Charts.columns(ieBox, {
          labels: d.monthly.map(function (m) { return MONTHS[+m.month.slice(5, 7) - 1]; }), title: 'Income and expenses per month',
          series: [{ name: 'Income', cls: 's1', values: d.monthly.map(function (m) { return m.income; }) },
            { name: 'Expenses', cls: 's2', values: d.monthly.map(function (m) { return m.expense; }) }],
          fmt: money, fmtTick: compact, tipTitle: function (i) { return fmtMonth(d.monthly[i].month); },
          table: { headers: ['Month', 'Income', 'Expenses'], rows: d.monthly.map(function (m) { return [fmtMonth(m.month), money(m.income), money(m.expense)]; }) }
        });

        Charts.columns(wkBox, {
          labels: d.weekly.map(function (w) { return shortDate(w.week); }), title: 'Spending per week',
          series: [{ name: 'Spent', cls: 's1', values: d.weekly.map(function (w) { return w.amount; }) }],
          fmt: money, fmtTick: compact, tipTitle: function (i) { return 'Week of ' + fmtDate(d.weekly[i].week); },
          table: { headers: ['Week of', 'Spent'], rows: d.weekly.map(function (w) { return [fmtDate(w.week), money(w.amount)]; }) }
        });
      }
      draw();
      S.redraw = draw;
    });
  }

  function budgetRow(b, actions) {
    return h('div', { 'class': 'list-item', style: 'display:block' },
      h('div', { 'class': 'spread' }, h('span', { 'class': 'title' }, b.category), statusChip(b.level)),
      h('div', { 'class': 'progress ' + b.level }, h('span', { style: 'width:' + Math.min(100, b.pct).toFixed(1) + '%' })),
      h('div', { 'class': 'spread small muted', style: 'margin-top:4px' },
        h('span', { 'class': 'num' }, money(b.spent) + ' of ' + money(b.limit)),
        h('span', { 'class': 'num' }, b.remaining >= 0 ? money(b.remaining) + ' left' : money(-b.remaining) + ' over')),
      actions || null);
  }
  function goalRow(g, actions) {
    return h('div', { 'class': 'list-item', style: 'display:block' },
      h('div', { 'class': 'spread' }, h('span', { 'class': 'title' }, g.name), h('span', { 'class': 'num small' }, pct(g.pct))),
      h('div', { 'class': 'progress' }, h('span', { style: 'width:' + g.pct.toFixed(1) + '%' })),
      h('div', { 'class': 'spread small muted', style: 'margin-top:4px' },
        h('span', { 'class': 'num' }, money(g.saved) + ' of ' + money(g.target)),
        h('span', null, (g.linked_account_id ? accName(g.linked_account_id) : 'Manual') + (g.target_date ? ' · by ' + fmtDate(g.target_date) : ''))),
      actions || null);
  }

  // ---------- transactions ----------
  function amountCell(t) {
    if (t.type === 'expense') return h('span', { 'class': 'amt num' }, '−' + money(t.amount));
    if (t.type === 'income') return h('span', { 'class': 'amt num pos' }, '+' + money(t.amount));
    if (t.type === 'adjustment') return h('span', { 'class': 'amt num' }, signed(t.amount));
    return h('span', { 'class': 'amt num muted' }, money(t.amount));
  }
  function txTitle(t) {
    if (t.type === 'transfer') return t.merchant || 'Transfer';
    if (t.type === 'adjustment') return t.source === 'import' && t.merchant ? t.merchant : 'Balance adjustment';
    return t.merchant || t.category || typeLabel(t.type);
  }
  function initials(text) {
    var w = String(text || '').replace(/[^0-9A-Za-zÀ-ɏ ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
    if (!w.length) return '•';
    return (w.length === 1 ? w[0].slice(0, 2) : w[0][0] + w[1][0]).toUpperCase();
  }
  function dayBefore(iso) { var p = iso.split('-'); return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2] - 1)).toISOString().slice(0, 10); }
  function dayLabel(iso) {
    var today = S.boot.today;
    if (iso === today) return 'Today';
    if (iso === dayBefore(today)) return 'Yesterday, ' + shortDate(iso);
    return iso.slice(0, 4) === today.slice(0, 4) ? shortDate(iso) : fmtDate(iso);
  }
  function txItem(t) {
    var acct = t.type === 'transfer' ? accName(t.account_id) + ' → ' + accName(t.to_account_id) : (t.account_id ? accName(t.account_id) : 'Past record');
    var cat = t.type === 'transfer' ? 'Transfer' : t.type === 'adjustment' ? (t.source === 'import' ? 'Savings' : 'Adjustment') : (t.category || 'Uncategorized');
    var cls = t.type === 'income' ? 'in' : t.type === 'transfer' ? 'tr' : t.type === 'adjustment' ? 'adj' : '';
    var ava = t.type === 'transfer' ? '⇄' : t.type === 'adjustment' ? '±' : initials(txTitle(t));
    return h('button', { 'class': 'tx-item', type: 'button', onclick: function () { openTxForm(t); } },
      h('span', { 'class': 'tx-ava ' + cls, 'aria-hidden': 'true' }, ava),
      h('span', { 'class': 'tx-main' }, h('span', { 'class': 'm' }, txTitle(t)), h('span', { 'class': 'meta' }, cat + ' · ' + acct)),
      amountCell(t));
  }
  /** Flat list (dashboard "Recent"). */
  function txItems(items) {
    var box = h('div', { 'class': 'tx-groups' });
    items.forEach(function (t) { box.appendChild(txItem(t)); });
    return box;
  }
  /** List grouped by day, newest first, with the day's spending. */
  function txList(items) {
    var box = h('div', { 'class': 'tx-groups' });
    var i = 0;
    while (i < items.length) {
      var day = items[i].date, group = [];
      while (i < items.length && items[i].date === day) group.push(items[i++]);
      var spent = group.reduce(function (s, t) { return s + (t.type === 'expense' ? Number(t.amount) || 0 : 0); }, 0);
      box.appendChild(h('div', { 'class': 'tx-ghead' }, h('span', null, dayLabel(day)), h('span', { 'class': 'num' }, spent ? '−' + money(spent) : '')));
      group.forEach(function (t) { box.appendChild(txItem(t)); });
    }
    if (!items.length) box.appendChild(empty('No transactions match.'));
    return box;
  }

  function renderTransactions(el, alive) {
    clear(el);
    var f = S.filters;
    var q = input({ type: 'search', placeholder: 'Search merchant, note or category', value: f.q || '', 'aria-label': 'Search' });
    var from = input({ type: 'date', value: f.from || '' });
    var to = input({ type: 'date', value: f.to || '' });
    var cat = select([['', 'All categories']].concat(S.boot.categories.map(function (c) { return [c.name, c.name]; })), f.category);
    var acc = select([['', 'All accounts']].concat(accounts(true).map(function (a) { return [a.id, a.name]; })), f.account);
    var type = select([['', 'All types'], ['expense', 'Expense'], ['income', 'Income'], ['transfer', 'Transfer'], ['adjustment', 'Adjustment']], f.type);
    var min = numField(input({ inputmode: 'decimal', placeholder: 'Min', value: f.min || '' }));
    var max = numField(input({ inputmode: 'decimal', placeholder: 'Max', value: f.max || '' }));
    var hasExtra = !!(f.from || f.to || f.category || f.account || f.min || f.max || f.type === 'adjustment');
    var panel = h('div', { 'class': 'filters' + (S.filtersOpen || hasExtra ? '' : ' hidden') },
      field('From', from), field('To', to), field('Category', cat), field('Account', acc), field('Type', type),
      field('Min amount', min), field('Max amount', max),
      h('div', { 'class': 'field' }, h('span', { 'class': 'field-label' }, ' '), h('button', { 'class': 'btn', type: 'button', onclick: function () { S.filters = {}; S.filtersOpen = false; go('transactions'); } }, 'Clear')));
    var toggle = h('button', { 'class': 'chip', type: 'button', 'aria-label': 'More filters', 'aria-pressed': String(!panel.classList.contains('hidden')), onclick: function () {
      S.filtersOpen = panel.classList.contains('hidden');
      panel.classList.toggle('hidden', !S.filtersOpen);
      toggle.setAttribute('aria-pressed', String(S.filtersOpen));
    } }, icon('filter'));
    var chipDefs = [['', 'All'], ['expense', 'Expense'], ['income', 'Income'], ['transfer', 'Transfer']];
    var chips = chipDefs.map(function (c) {
      return h('button', { 'class': 'chip', type: 'button', onclick: function () { type.value = c[0]; syncChips(); load(); } }, c[1]);
    });
    function syncChips() { chips.forEach(function (b, i) { b.setAttribute('aria-pressed', String(chipDefs[i][0] === type.value)); }); }
    syncChips();

    var sSpent = h('span', null, '…'), sIncome = h('span', null, '…'), sFoot = h('div', { 'class': 'h-foot' }, ' ');
    var summary = h('div', { 'class': 'hero' },
      h('div', { 'class': 'h-split' },
        h('div', { 'class': 'h-cell' }, h('span', null, 'Spent'), sSpent),
        h('div', { 'class': 'h-cell' }, h('span', null, 'Income'), sIncome)),
      sFoot);
    var listBox = h('div', null, h('div', { 'class': 'loading' }, 'Loading...'));
    el.appendChild(h('div', { 'class': 'activity-b' },
      h('div', { 'class': 'search-row' }, q),
      summary,
      h('div', { 'class': 'chips', role: 'group', 'aria-label': 'Type' }, chips, toggle),
      panel,
      listBox));

    var seq = 0;
    function load() {
      S.filters = { q: q.value, from: from.value, to: to.value, category: cat.value, account: acc.value, type: type.value, min: numRaw(min.value), max: numRaw(max.value) };
      var mine = ++seq;
      var key = cacheKey('txList', S.filters);
      var hit = Cache.data[key];
      var filters = S.filters;
      if (hit) show(hit.d);
      if (isFresh(hit)) return;
      cachedFetch(key, function () { return call('txList', { filters: filters }); }).then(function (res) {
        if (!alive() || mine !== seq) return;
        if (!hit || JSON.stringify(res) !== hit.j) show(res);
      }).catch(function (e) { if (alive() && mine === seq && !hit) clear(listBox).appendChild(errorBlock(e)); });
    }
    function show(res) {
      sSpent.textContent = money(res.sum.expense);
      sIncome.textContent = money(res.sum.income);
      var filtered = Object.keys(S.filters).some(function (k) { return !!S.filters[k]; });
      sFoot.textContent = res.total + ' transaction' + (res.total === 1 ? '' : 's') + (filtered ? ' matching your filters' : ', all time') +
        (res.total > res.items.length ? ' · showing newest ' + res.items.length : '');
      clear(listBox).appendChild(txList(res.items));
    }
    q.addEventListener('input', debounce(load, 300));
    type.addEventListener('change', syncChips);
    [from, to, cat, acc, type, min, max].forEach(function (x) { x.addEventListener('change', load); });
    load();
  }

  /**
   * Add/edit transaction form. Also used for paste results and review-queue items.
   * opts: { source, title, notes, duplicates, catSource, reviewId, onSaved }
   */
  /** "Balance Rp X" for the account a transaction spends from, flagged when the amount is more than that. */
  function balanceText(accId, amount, spends, editing) {
    var a = (S.boot.accounts || []).filter(function (x) { return x.id === accId; })[0];
    if (!a) return { text: '', short: false };
    var bal = Number(a.balance) || 0;
    if (editing && editing.account_id === accId && (editing.type === 'expense' || editing.type === 'transfer')) bal += Number(editing.amount) || 0;
    var short = spends && amount > bal;
    return { short: short, text: short ? 'Not enough in ' + a.name + ': balance ' + money(bal) : 'Balance in ' + a.name + ': ' + money(bal) };
  }
  function openTxForm(tx, opts) {
    opts = opts || {};
    var editing = !!(tx && tx.id);
    if (!accounts().length && !editing) { toast('Add an account first.'); go('accounts'); return; }
    if (!editing && !opts.source && !opts.reviewId && !opts.full && (!tx || tx.type !== 'adjustment')) { openQuickAdd(tx || {}); return; }
    var t = Object.assign({ type: 'expense', date: S.boot.today, account_id: defaultAccount(tx && tx.type), to_account_id: '', amount: '', category: '', merchant: '', note: '' }, tx || {});
    var state = { type: t.type, autoCat: false, accountTouched: editing || !!(tx && tx.account_id) };
    var err = errBox();
    var amount = numField(input({ inputmode: 'decimal', autocomplete: 'off', placeholder: 'e.g. 50.000 or 50rb', value: t.amount === '' || t.amount == null ? '' : String(t.amount), 'data-autofocus': true }));
    var date = input({ type: 'date', value: t.date, required: true });
    var pastRecord = editing && !t.account_id && t.source === 'import';
    var account = select(accountOptions(t.account_id, pastRecord ? 'No account (past record)' : null), t.account_id);
    var toAccount = select(accountOptions(t.to_account_id, 'Choose account'), t.to_account_id);
    var merchant = input({ value: t.merchant, maxlength: 100, autocomplete: 'off', placeholder: 'Merchant or payee' });
    var category = h('select', { 'class': 'input' });
    var note = input({ value: t.note, maxlength: 500, placeholder: 'Optional' });
    var catHint = h('span', { 'class': 'hint' }, opts.catSource === 'rule' ? 'Suggested from your past choices' : opts.catSource === 'keyword' ? 'Suggested' : '');
    var amtHint = h('span', { 'class': 'hint' });
    var accLabel = h('span', { 'class': 'field-label' }, 'Account');
    var accBal = h('span', { 'class': 'hint acc-bal-hint' });
    var fAccount = h('label', { 'class': 'field' }, accLabel, account, accBal);
    var fTo = field('To account', toAccount);
    var fee = numField(input({ inputmode: 'decimal', autocomplete: 'off', placeholder: 'Optional, e.g. 2.500', value: t.fee ? String(t.fee) : '' }));
    var feeTouched = false;
    fee.addEventListener('input', function () { feeTouched = true; paintBal(); });
    var fFee = field('Admin fee', fee, h('span', { 'class': 'hint' }, 'Paid by the sending account on top of the amount. The other account gets only the amount.'));
    var fMerchant = field(state.type === 'income' ? 'Payer' : 'Merchant / payee', merchant);
    var fCat = field('Category', category, catHint);

    function fillCats() {
      var kind = state.type === 'income' ? 'income' : 'expense';
      var cur = category.value || t.category;
      clear(category);
      category.appendChild(h('option', { value: '' }, 'Choose a category'));
      S.boot.categories.filter(function (c) { return c.kind === kind && (!c.archived || c.name === cur); }).forEach(function (c) {
        category.appendChild(h('option', { value: c.name, selected: c.name === cur }, c.name));
      });
    }
    function sync() {
      var tr = state.type === 'transfer', adj = state.type === 'adjustment';
      fTo.classList.toggle('hidden', !tr);
      fFee.classList.toggle('hidden', !tr);
      fCat.classList.toggle('hidden', tr || adj);
      fMerchant.classList.toggle('hidden', adj);
      accLabel.textContent = tr ? 'From account' : 'Account';
      amtHint.textContent = adj ? 'Positive adds to the balance, negative subtracts.' : tr ? 'Transfers move money between your accounts and are not counted as spending.' : '';
      fillCats();
      paintBal();
    }
    function paintBal() {
      var toNum = function (x) { return /[a-z]/i.test(String(x || '')) ? Number(String(x).replace(/[^0-9]/g, '')) || 0 : numVal(x); };
      var amt = toNum(amount.value) + (state.type === 'transfer' ? toNum(fee.value) : 0);
      var b = balanceText(account.value, amt, state.type === 'expense' || state.type === 'transfer', editing ? tx : null);
      accBal.textContent = b.text;
      accBal.classList.toggle('short', b.short);
    }
    amount.addEventListener('input', paintBal);
    account.addEventListener('change', paintBal);
    var typeSeg = seg([['expense', 'Expense'], ['income', 'Income'], ['transfer', 'Transfer'], ['adjustment', 'Adjust']], t.type, function (v) { state.type = v; sync(); });

    merchant.addEventListener('change', function () {
      if (!merchant.value.trim() || (category.value && !state.autoCat)) return;
      call('suggest', { merchant: merchant.value, type: state.type }).then(function (s) {
        if (s.category && (state.autoCat || !category.value)) {
          category.value = s.category;
          catHint.textContent = s.source === 'rule' ? 'Suggested from your past choices' : 'Suggested';
          state.autoCat = true;
        }
        if (!state.accountTouched && s.account_id) { account.value = s.account_id; paintBal(); }
      }).catch(function () { /* suggestion is optional */ });
    });
    category.addEventListener('change', function () {
      state.autoCat = false;
      catHint.textContent = category.value && merchant.value.trim() ? 'Will be remembered for this merchant' : '';
    });
    account.addEventListener('change', function () { state.accountTouched = true; });

    var dupBox = h('div');
    var saveBtn = h('button', { 'class': 'btn btn-primary', type: 'submit' }, editing ? 'Save changes' : 'Save');
    var notes = opts.notes && opts.notes.length ? h('div', { 'class': 'hint' }, opts.notes.map(function (n) { return h('div', null, '• ' + n); })) : null;
    var form = h('form', { 'class': 'stack', onsubmit: function (e) { e.preventDefault(); save(false); } },
      typeSeg, notes,
      h('div', { 'class': 'form-grid' }, field('Amount', amount, amtHint), field('Date', date), fAccount, fTo, fFee, fMerchant, fCat,
        h('div', { 'class': 'full' }, field('Note', note))),
      dupBox, err,
      h('div', { 'class': 'actions' },
        editing ? h('button', { 'class': 'btn btn-danger left', type: 'button', onclick: doDelete }, 'Delete') : null,
        h('button', { 'class': 'btn', type: 'button', onclick: function () { m.close(); } }, 'Cancel'), saveBtn));
    var m = openModal(editing ? 'Edit transaction' : (opts.title || 'Add transaction'), form);
    sync();
    if (opts.duplicates && opts.duplicates.length) showDups(opts.duplicates, false);

    function payload() {
      return {
        id: t.id, type: state.type, amount: numRaw(amount.value), date: date.value, account_id: account.value,
        to_account_id: state.type === 'transfer' ? toAccount.value : '',
        fee: state.type !== 'transfer' ? undefined : feeTouched || t.fee !== undefined ? numRaw(fee.value) : undefined,
        category: state.type === 'expense' || state.type === 'income' ? category.value : '',
        merchant: state.type === 'adjustment' ? '' : merchant.value, note: note.value, source: opts.source || 'manual'
      };
    }
    function save(force) {
      err.textContent = '';
      if ((state.type === 'expense' || state.type === 'income') && !category.value) { err.textContent = 'Choose a category.'; category.focus(); return; }
      busy(saveBtn, call('txSave', { tx: payload(), force: force, reviewId: opts.reviewId })).then(function (res) {
        if (!res.saved && res.duplicates) { showDups(res.duplicates, true); return; }
        m.close();
        undoToast('Saved', res.undo);
        if (opts.onSaved) opts.onSaved();
        refreshAll();
      }).catch(function (e) { err.textContent = e.message; });
    }
    function showDups(list, fromSave) {
      clear(dupBox).appendChild(h('div', { 'class': 'dup-box' },
        h('strong', null, '⚠ Possible duplicate'),
        h('p', { 'class': 'small muted' }, 'This matches ' + (list.length === 1 ? 'an existing transaction' : list.length + ' existing transactions') + ' (same amount and account, within a day):'),
        list.map(function (d) { return h('div', { 'class': 'small' }, fmtDate(d.date) + ' · ' + txTitle(d) + ' · ' + money(d.amount) + ' · ' + accName(d.account_id)); }),
        fromSave ? h('div', { 'class': 'actions' },
          h('button', { 'class': 'btn btn-sm', type: 'button', onclick: function () { m.close(); } }, 'Discard'),
          h('button', { 'class': 'btn btn-sm btn-primary', type: 'button', onclick: function () { save(true); } }, 'Save anyway')) : null));
    }
    function doDelete() {
      confirmDialog('Delete transaction?', 'This removes it from your sheet. You can undo it right after.', 'Delete').then(function (ok) {
        if (!ok) return;
        call('txDelete', { id: t.id }).then(function (res) { m.close(); undoToast('Deleted', res.undo); refreshAll(); }).catch(function (e) { err.textContent = e.message; });
      });
    }
  }

  /** Quick add (new expense, income or transfer): keypad, category tiles, quick amounts. */
  function openQuickAdd(tx) {
    var t = Object.assign({ type: 'expense', date: S.boot.today, account_id: defaultAccount(tx && tx.type), to_account_id: '', amount: '', category: '', merchant: '' }, tx || {});
    var st = { type: t.type, category: t.category || '', digits: t.amount ? String(Math.round(Math.abs(Number(t.amount)) || 0) || '') : '',
      showAll: false, autoCat: false, accountTouched: !!(tx && tx.account_id) };
    var MAX_DIGITS = 13;
    var err = errBox();
    var dupBox = h('div');
    var amount = h('input', { 'class': 'qa-amount', inputmode: 'none', autocomplete: 'off', 'aria-label': 'Amount', placeholder: money(0), 'data-autofocus': true });
    var hint = h('div', { 'class': 'qa-hint' });
    var qaFee = h('input', { inputmode: 'numeric', autocomplete: 'off', placeholder: 'optional', 'aria-label': 'Admin fee', value: t.fee ? money(Number(t.fee)) : '' });
    qaFee.addEventListener('input', function () { var d = qaFee.value.replace(/\D/g, '').slice(0, 12); qaFee.value = d ? money(Number(d)) : ''; paintQaBal(); });
    var qaFeeBox = h('label', { 'class': 'qa-fee' }, h('span', null, 'Admin fee'), qaFee);
    function feeNum() { return st.type === 'transfer' ? Number(qaFee.value.replace(/\D/g, '')) || 0 : 0; }
    var qaBal = h('div', { 'class': 'qa-bal' });
    function paintQaBal() {
      var b = balanceText(account.value, (Number(st.digits) || 0) + feeNum(), st.type !== 'income', null);
      qaBal.textContent = b.text;
      qaBal.classList.toggle('short', b.short);
    }
    var account = select(accountOptions(t.account_id), t.account_id, { 'class': 'qa-pill', 'aria-label': 'Account' });
    var toAccount = select(accountOptions(t.to_account_id, 'To account'), t.to_account_id, { 'class': 'qa-pill', 'aria-label': 'To account' });
    var arrow = h('span', { 'aria-hidden': 'true' }, '→');
    // Today / Yesterday / Pick date. The date input lies invisibly over the last pill, so a tap opens the phone's own picker.
    var date = h('input', { type: 'date', value: t.date, required: true, 'aria-label': 'Pick date', onclick: function () { try { date.showPicker(); } catch (e) { /* opens by itself */ } } });
    var yesterday = dayBefore(S.boot.today);
    var dToday = h('button', { 'class': 'qa-pill', type: 'button', onclick: function () { date.value = S.boot.today; paintDate(); } }, 'Today');
    var dYest = h('button', { 'class': 'qa-pill', type: 'button', onclick: function () { date.value = yesterday; paintDate(); } }, 'Yesterday');
    var dText = h('span', null);
    var dPick = h('label', { 'class': 'qa-pill qa-dpick' }, dText, date);
    function paintDate() {
      if (!date.value) date.value = S.boot.today;
      var other = date.value !== S.boot.today && date.value !== yesterday;
      dToday.setAttribute('aria-pressed', String(date.value === S.boot.today));
      dYest.setAttribute('aria-pressed', String(date.value === yesterday));
      dPick.classList.toggle('on', other);
      dText.textContent = other ? (date.value.slice(0, 4) === S.boot.today.slice(0, 4) ? shortDate(date.value) : fmtDate(date.value)) : 'Pick date';
    }
    date.addEventListener('change', paintDate);
    var merchant = input({ value: t.merchant, maxlength: 100, autocomplete: 'off', placeholder: 'Merchant or payee', 'aria-label': 'Merchant or payee' });
    var cats = h('div', { 'class': 'qa-cats', role: 'group', 'aria-label': 'Category' });
    var saveBtn = h('button', { 'class': 'qa-save', type: 'submit' }, 'Save');

    function paintAmount() { amount.value = st.digits ? money(Number(st.digits)) : ''; }
    function setDigits(d) { st.digits = String(d).replace(/\D/g, '').replace(/^0+/, '').slice(0, MAX_DIGITS); paintAmount(); if (typeof paintQaBal === 'function') paintQaBal(); }
    amount.addEventListener('input', function () { setDigits(amount.value); });

    var TYPES = [['expense', 'Expense'], ['income', 'Income'], ['transfer', 'Transfer']];
    var tabs = TYPES.map(function (x) {
      return h('button', { type: 'button', onclick: function () {
        st.type = x[0];
        if (!st.accountTouched) account.value = defaultAccount(st.type);
        sync();
      } }, x[1]);
    });
    // Repeat purchases: one tap fills in everything, the amount can still be changed.
    var again = habits().again.filter(function (g) {
      return accounts().some(function (a) { return a.id === g.account_id; }) &&
        S.boot.categories.some(function (c) { return c.name === g.category && c.kind === 'expense' && !c.archived; });
    });
    var againBox = h('div', { 'class': 'qa-again', role: 'group', 'aria-label': 'Add again' }, again.map(function (g) {
      return h('button', { type: 'button', onclick: function () {
        merchant.value = g.merchant;
        st.category = g.category;
        st.autoCat = false;
        account.value = g.account_id;
        st.accountTouched = true;
        st.repeat = g.merchant;
        err.textContent = '';
        setDigits(Math.round(g.amount));
        drawCats();
      } }, h('span', null, g.merchant), h('span', { 'class': 'num' }, money(g.amount)));
    }));
    function drawCats() {
      clear(cats);
      if (st.type === 'transfer') { cats.classList.add('hidden'); return; }
      cats.classList.remove('hidden');
      var kind = st.type === 'income' ? 'income' : 'expense';
      var used = habits().cats;
      var list = S.boot.categories.filter(function (c) { return c.kind === kind && (!c.archived || c.name === st.category); })
        .map(function (c, i) { return { name: c.name, i: i, n: used[c.name] || 0 }; })
        .sort(function (a, b) { return b.n - a.n || a.i - b.i; }) // most used first
        .map(function (c) { return c.name; });
      if (st.category && list.indexOf(st.category) < 0) st.category = '';
      var shown = list;
      if (!st.showAll && list.length > 8) {
        shown = list.slice(0, 7);
        if (st.category && shown.indexOf(st.category) < 0) shown = [st.category].concat(list.slice(0, 6));
      }
      shown.forEach(function (name) {
        cats.appendChild(h('button', { 'class': 'qa-cat', type: 'button', title: name, 'aria-pressed': String(name === st.category), onclick: function () {
          st.category = st.category === name ? '' : name;
          st.autoCat = false;
          drawCats();
        } }, name));
      });
      if (shown.length < list.length) {
        cats.appendChild(h('button', { 'class': 'qa-cat', type: 'button', onclick: function () { st.showAll = true; drawCats(); } }, 'More ···'));
      }
    }
    function sync() {
      tabs.forEach(function (b, i) { b.setAttribute('aria-pressed', String(TYPES[i][0] === st.type)); });
      var tr = st.type === 'transfer';
      toAccount.classList.toggle('hidden', !tr);
      arrow.classList.toggle('hidden', !tr);
      qaFeeBox.classList.toggle('hidden', !tr);
      var showAgain = st.type === 'expense' && again.length > 0;
      againBox.classList.toggle('hidden', !showAgain);
      form.classList.toggle('with-again', showAgain);
      quick.classList.toggle('hidden', showAgain); // the repeat chips take the place of +10rb ... +500rb
      merchant.placeholder = st.type === 'income' ? 'Payer' : tr ? 'Note (optional)' : 'Merchant or payee';
      merchant.setAttribute('aria-label', merchant.placeholder);
      hint.textContent = tr ? 'Transfers are not counted as spending. An admin fee is.' : '';
      saveBtn.textContent = 'Save ' + st.type;
      drawCats();
      paintQaBal();
    }

    merchant.addEventListener('change', function () {
      if (!merchant.value.trim() || st.type === 'transfer' || (st.category && !st.autoCat)) return;
      call('suggest', { merchant: merchant.value, type: st.type }).then(function (s) {
        if (s.category && (st.autoCat || !st.category)) { st.category = s.category; st.autoCat = true; drawCats(); }
        if (!st.accountTouched && s.account_id) { account.value = s.account_id; paintQaBal(); }
      }).catch(function () { /* suggestion is optional */ });
    });
    account.addEventListener('change', function () { st.accountTouched = true; paintQaBal(); });

    var QUICK = [[10000, '+10rb'], [25000, '+25rb'], [50000, '+50rb'], [100000, '+100rb'], [500000, '+500rb']];
    var quick = h('div', { 'class': 'qa-quick' }, QUICK.map(function (x) {
      return h('button', { type: 'button', 'aria-label': 'Add ' + money(x[0]), onclick: function () { setDigits(Number(st.digits || 0) + x[0]); } }, x[1]);
    }));
    var KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '000', '0', '⌫'];
    var keys = h('div', { 'class': 'qa-keys' }, KEYS.map(function (k) {
      return h('button', { type: 'button', 'aria-label': k === '⌫' ? 'Delete digit' : k, onclick: function () {
        setDigits(k === '⌫' ? st.digits.slice(0, -1) : st.digits + k);
      } }, k);
    }));

    var form = h('form', { 'class': 'qa', onsubmit: function (e) { e.preventDefault(); save(false); } },
      h('div', { 'class': 'qa-panel' },
        h('div', { 'class': 'qa-top' },
          h('button', { 'class': 'qa-round', type: 'button', 'aria-label': 'Close', onclick: function () { m.close(); } }, icon('close')),
          h('div', { 'class': 'qa-tabs', role: 'group', 'aria-label': 'Type' }, tabs),
          h('button', { 'class': 'qa-round', type: 'button', 'aria-label': 'Paste from a bank message', onclick: function () { m.close(); openPaste(); } }, icon('paste'))),
        h('div', { 'class': 'qa-row' }, account, arrow, toAccount),
        qaBal,
        amount,
        qaFeeBox,
        h('div', { 'class': 'qa-row' }, dToday, dYest, dPick),
        hint),
      h('div', { 'class': 'qa-body' }, againBox, cats, merchant, quick, keys, dupBox),
      h('div', { 'class': 'qa-foot' }, err, saveBtn,
        h('button', { 'class': 'link-btn', type: 'button', onclick: function () {
          m.close();
          openTxForm({ type: st.type, amount: st.digits, fee: feeNum() || undefined, date: date.value, account_id: account.value, to_account_id: toAccount.value, category: st.category, merchant: merchant.value }, { full: true, title: 'Add transaction' });
        } }, 'More options (note, adjustment)')));
    var m = openModal('Add transaction', form, { cls: 'quick', bare: true });
    paintAmount();
    paintDate();
    sync();

    function payload() {
      var tr = st.type === 'transfer';
      return { type: st.type, amount: st.digits, date: date.value, account_id: account.value,
        to_account_id: tr ? toAccount.value : '', fee: tr ? String(feeNum()) : undefined, category: tr ? '' : st.category,
        merchant: tr ? '' : merchant.value, note: tr ? merchant.value : '', source: 'manual' };
    }
    function save(force) {
      err.textContent = '';
      if (!st.digits) { err.textContent = 'Enter an amount.'; return; }
      if (st.type !== 'transfer' && !st.category) { err.textContent = 'Pick a category.'; return; }
      busy(saveBtn, call('txSave', { tx: payload(), force: force, repeat: !!st.repeat && st.repeat === merchant.value })).then(function (res) {
        if (!res.saved && res.duplicates) { showDups(res.duplicates); return; }
        m.close();
        undoToast('Saved ' + (st.type === 'transfer' ? 'transfer' : merchant.value.trim() || st.category) + ' · ' + money(Number(st.digits)), res.undo);
        refreshAll();
      }).catch(function (e) { err.textContent = e.message; });
    }
    function showDups(list) {
      clear(dupBox).appendChild(h('div', { 'class': 'dup-box' },
        h('strong', null, '⚠ Possible duplicate'),
        h('p', { 'class': 'small muted' }, 'This matches ' + (list.length === 1 ? 'an existing transaction' : list.length + ' existing transactions') + ' (same amount and account, within a day):'),
        list.map(function (d) { return h('div', { 'class': 'small' }, fmtDate(d.date) + ' · ' + txTitle(d) + ' · ' + money(d.amount) + ' · ' + accName(d.account_id)); }),
        h('div', { 'class': 'actions' },
          h('button', { 'class': 'btn btn-sm', type: 'button', onclick: function () { m.close(); } }, 'Discard'),
          h('button', { 'class': 'btn btn-sm btn-primary', type: 'button', onclick: function () { save(true); } }, 'Save anyway'))));
      dupBox.scrollIntoView({ block: 'nearest' });
    }
  }

  function openPaste() {
    var ta = h('textarea', { 'class': 'input', maxlength: 5000, placeholder: 'Paste a payment notification or email text here', 'data-autofocus': true });
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-primary', type: 'submit' }, 'Read text');
    var m = openModal('Paste to log', h('form', { 'class': 'stack', onsubmit: function (e) { e.preventDefault(); parse(); } },
      h('p', { 'class': 'muted small' }, 'The text is read on the server and is not stored. You will check and edit everything before saving.'),
      ta, err, h('div', { 'class': 'actions' }, h('button', { 'class': 'btn', type: 'button', onclick: function () { m.close(); } }, 'Cancel'), btn)));
    function parse() {
      if (!ta.value.trim()) { err.textContent = 'Paste some text first.'; return; }
      busy(btn, call('parsePaste', { text: ta.value })).then(function (r) {
        m.close();
        openTxForm({ type: r.parsed.type, amount: r.parsed.amount == null ? '' : r.parsed.amount, date: r.parsed.date,
          merchant: r.parsed.merchant, category: r.category, account_id: r.account_id },
          { source: 'paste', title: 'Check and save', notes: r.parsed.notes, duplicates: r.duplicates, catSource: r.categorySource });
      }).catch(function (e) { err.textContent = e.message; });
    }
  }

  // ---------- accounts ----------
  var ACC_GROUPS = [
    { key: 'bank', name: 'Banks', types: ['bank'], color: '#60a5fa' },
    { key: 'wallet', name: 'E-wallets & cash', types: ['ewallet', 'cash'], color: '#bfd3ff' },
    { key: 'invest', name: 'Investments', types: ['brokerage'], color: '#f59e0b' }
  ];
  var NW_RANGES = [[30, '1M'], [90, '3M'], [180, '6M'], [365, '1Y']];
  function moneyShort(n) {
    var st = settings();
    try {
      return new Intl.NumberFormat(st.locale, { style: 'currency', currency: st.currency, notation: 'compact', maximumFractionDigits: 1 }).format(n);
    } catch (e) { return money(n); }
  }
  function signedShort(n) { return (n > 0 ? '+' : n < 0 ? '−' : '') + moneyShort(Math.abs(n)); }
  /** SVG path through the values, scaled to w x h with a little padding. */
  function linePath(values, w, hgt, pad) {
    var min = Math.min.apply(null, values), max = Math.max.apply(null, values);
    if (max === min) { max += 1; min -= 1; }
    var step = values.length > 1 ? w / (values.length - 1) : 0;
    return values.map(function (v, i) {
      var x = values.length > 1 ? i * step : w / 2;
      var y = pad + (hgt - 2 * pad) * (1 - (v - min) / (max - min));
      return (i ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
    }).join(' ');
  }
  function lineChart(values, opts) {
    var W = 300, H = opts.height || 56;
    var s = svg('svg', { viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', 'class': 'line-chart ' + (opts.cls || ''), role: 'img', 'aria-label': opts.label });
    s.style.height = H + 'px';
    var d = linePath(values, W, H, 4);
    if (opts.area) s.appendChild(svg('path', { d: d + ' L' + W + ' ' + H + ' L0 ' + H + ' Z', 'class': 'lc-area' }));
    s.appendChild(svg('path', { d: d, 'class': 'lc-line', 'vector-effect': 'non-scaling-stroke' }));
    return s;
  }
  function accGroup(a) {
    for (var i = 0; i < ACC_GROUPS.length; i++) if (ACC_GROUPS[i].types.indexOf(a.type) >= 0) return ACC_GROUPS[i];
    return ACC_GROUPS[0];
  }
  function openAccount(id) { S.accountId = id; go('account'); }
  function accMeta(a) {
    if (a.invest) return 'Cash ' + moneyShort(a.balance) + ' · ' + a.invest.stocks + ' investment' + (a.invest.stocks === 1 ? '' : 's');
    var n = a.monthCount;
    return acctTypeLabel(a.type) + (n ? ' · ' + n + ' this month' : '');
  }
  function accDelta(a) {
    if (a.invest && a.invest.unrealizedPct != null) {
      var p = a.invest.unrealizedPct;
      return h('span', { 'class': 'acc-delta ' + (p > 0 ? 'up' : p < 0 ? 'down' : '') }, (p > 0 ? '+' : '') + plain(p, 1) + '% P/L');
    }
    var c = a.monthChange;
    return h('span', { 'class': 'acc-delta ' + (c > 0 ? 'up' : c < 0 ? 'down' : '') }, c ? signedShort(c) : 'No change');
  }
  function accRow(a) {
    return h('button', { 'class': 'acc-row', type: 'button', onclick: function () { openAccount(a.id); } },
      accAvatar(a),
      h('span', { 'class': 'acc-main' }, h('span', { 'class': 'acc-name' }, a.name), h('span', { 'class': 'acc-meta' }, accMeta(a))),
      h('span', { 'class': 'acc-right' }, h('span', { 'class': 'acc-bal' }, money(a.total)), accDelta(a)));
  }

  function renderAccounts(el, alive) {
    return withCache('accSummary', LOADERS.accSummary, el, alive, function (d) {
      clear(el);
      var active = d.accounts.filter(function (a) { return !a.archived; });
      var archived = d.accounts.filter(function (a) { return a.archived; });
      var page = h('div', { 'class': 'acc-b' });
      var range = S.nwRange || 30;

      // Net worth card
      var hero = h('div', { 'class': 'hero nw' });
      var series = d.netWorth.slice(-range);
      var change = d.total - series[0];
      var label = NW_RANGES.filter(function (r) { return r[0] === range; })[0][1];
      hero.appendChild(h('div', { 'class': 'h-top' },
        h('span', { 'class': 'h-label' }, 'Net worth' + (active.some(function (a) { return a.invest; }) ? ' · incl. investments' : '')),
        h('span', { 'class': 'nw-chip' }, (change >= 0 ? '▲ ' : '▼ ') + signedShort(change) + ' · ' + label)));
      hero.appendChild(h('div', { 'class': 'h-value' }, money(d.total)));
      hero.appendChild(lineChart(series, { cls: 'on-navy', height: 52, label: 'Net worth over ' + label + ': from ' + money(series[0]) + ' to ' + money(d.total) }));
      var seg = h('div', { 'class': 'nw-range', role: 'group', 'aria-label': 'Period' });
      NW_RANGES.forEach(function (r) {
        seg.appendChild(h('button', { type: 'button', 'aria-pressed': r[0] === range ? 'true' : 'false',
          onclick: function () { S.nwRange = r[0]; renderAccounts(el, alive); } }, r[1]));
      });
      hero.appendChild(seg);
      var gTotals = ACC_GROUPS.map(function (g) {
        return { g: g, total: active.filter(function (a) { return accGroup(a) === g; }).reduce(function (s, a) { return s + a.total; }, 0),
          items: active.filter(function (a) { return accGroup(a) === g; }) };
      }).filter(function (x) { return x.items.length; });
      var pos = gTotals.reduce(function (s, x) { return s + Math.max(0, x.total); }, 0);
      if (pos > 0 && gTotals.length > 1) {
        var bar = h('div', { 'class': 'stackbar', 'aria-hidden': 'true' });
        var legend = h('div', { 'class': 'nw-legend' });
        gTotals.forEach(function (x) {
          var pct = Math.max(0, x.total) / pos * 100;
          if (pct > 0) bar.appendChild(h('span', { style: 'width:' + pct.toFixed(2) + '%;background:' + x.g.color }));
          legend.appendChild(h('span', null, h('i', { style: 'background:' + x.g.color }), x.g.name.split(' ')[0] + ' ' + Math.round(pct) + '%'));
        });
        hero.appendChild(bar);
        hero.appendChild(legend);
      }
      page.appendChild(hero);

      page.appendChild(h('div', { 'class': 'sect-head' }, h('h2', null, 'Your accounts')));
      if (!active.length) page.appendChild(empty('No accounts yet. Add your bank, e-wallet or cash.'));
      S.accOpen = S.accOpen || {};
      gTotals.forEach(function (x) {
        var open = S.accOpen[x.g.key] !== false;
        var list = h('div', { 'class': 'acc-list' });
        x.items.forEach(function (a) { list.appendChild(accRow(a)); });
        var head = h('button', { 'class': 'acc-ghead', type: 'button', 'aria-expanded': open ? 'true' : 'false', onclick: function () {
          var now = head.getAttribute('aria-expanded') !== 'true';
          head.setAttribute('aria-expanded', now ? 'true' : 'false');
          S.accOpen[x.g.key] = now;
          wrap.classList.toggle('closed', !now);
        } }, h('span', null, h('span', { 'class': 'chev', 'aria-hidden': 'true' }, '›'), x.g.name, h('span', { 'class': 'acc-count' }, String(x.items.length))),
          h('span', { 'class': 'num' }, money(x.total)));
        var wrap = h('div', { 'class': 'acc-wrap' + (open ? '' : ' closed') }, h('div', null, list));
        page.appendChild(h('section', { 'class': 'acc-group' }, head, wrap));
      });
      page.appendChild(h('button', { 'class': 'acc-add', type: 'button', onclick: function () { openAccountForm(); } },
        h('span', { 'class': 'acc-add-ico', 'aria-hidden': 'true' }, icon('plus')),
        h('span', { 'class': 'acc-main' }, h('span', { 'class': 'acc-name' }, 'Add account'), h('span', { 'class': 'acc-meta' }, 'Bank, e-wallet, cash or investment'))));
      if (archived.length) {
        var det = h('details', { 'class': 'acc-archived' }, h('summary', null, 'Archived accounts (' + archived.length + ')'));
        var al = h('div', { 'class': 'acc-list' });
        archived.forEach(function (a) { al.appendChild(accRow(a)); });
        det.appendChild(al);
        page.appendChild(det);
      }
      page.appendChild(h('p', { 'class': 'hint' }, 'Net worth counts investments at cost in the history line and at today\'s prices for today. To correct a balance, open the account and tap Fix balance.'));
      el.appendChild(page);
    });
  }

  function renderAccountDetail(el, alive) {
    return withCache('accSummary', LOADERS.accSummary, el, alive, function (d) {
      clear(el);
      var a = d.accounts.filter(function (x) { return x.id === S.accountId; })[0];
      if (!a) { go('accounts'); return; }
      $('#view-title').textContent = a.name;
      var page = h('div', { 'class': 'acc-b' });
      page.appendChild(h('div', { 'class': 'acc-top' },
        h('button', { 'class': 'icon-btn round', type: 'button', 'aria-label': 'Back to accounts', onclick: function () { go('accounts'); } }, h('span', { 'aria-hidden': 'true', 'class': 'back' }, '‹')),
        h('button', { 'class': 'btn btn-sm', type: 'button', onclick: function () { openAccountForm(a); } }, 'Edit')));

      var card = h('div', { 'class': 'acc-card ' + (a.type === 'brokerage' ? 'inv' : '') },
        h('div', { 'class': 'c-top' }, h('span', { 'class': 'c-name' }, accAvatar(a), a.name), h('span', { 'class': 'c-badge' }, acctTypeLabel(a.type) + (a.archived ? ' · Archived' : ''))),
        h('div', { 'class': 'c-body' },
          h('span', { 'class': 'c-label' }, a.invest ? 'Cash + investments' : 'Current balance'),
          h('span', { 'class': 'c-value' }, money(a.total)),
          h('span', { 'class': 'c-foot' }, a.invest
            ? 'Cash ' + money(a.balance) + ' · Investments ' + money(a.invest.value) + (a.invest.missingPrices ? ' (some at cost)' : '')
            : 'Opened ' + fmtDate(a.opening_date) + ' with ' + money(a.opening_balance))));
      page.appendChild(card);

      var act = function (label, ic, fn) { return h('button', { 'class': 'qa-tile', type: 'button', onclick: fn }, h('span', { 'class': 'qa-ico' }, icon(ic)), label); };
      page.appendChild(h('div', { 'class': 'qa-tiles three' },
        act('Transfer', 'swap', function () { openTxForm({ type: 'transfer', account_id: a.id }); }),
        act('Add here', 'plus', function () { openTxForm({ type: 'expense', account_id: a.id }); }),
        act('Fix balance', 'pulse', function () { openTxForm({ type: 'adjustment', account_id: a.id }); })));

      var hist = a.history || [];
      var c30 = hist.length ? a.balance - hist[0] : 0;
      page.appendChild(h('div', { 'class': 'wcard' },
        h('div', { 'class': 'sect-head' }, h('h2', null, 'Last 30 days'), h('span', { 'class': 'muted small' }, 'Net ' + signed(c30))),
        hist.length > 1 ? lineChart(hist, { area: true, height: 64, label: 'Balance over the last 30 days: from ' + money(hist[0]) + ' to ' + money(a.balance) }) : null,
        h('div', { 'class': 'acc-flows' },
          h('div', null, h('span', null, 'Money in this month'), h('span', { 'class': 'in' }, '+' + money(a.monthIn))),
          h('div', null, h('span', null, 'Money out this month'), h('span', null, '−' + money(a.monthOut))))));

      page.appendChild(h('div', { 'class': 'sect-head' }, h('h2', null, 'Recent in ' + a.name),
        h('button', { 'class': 'link-btn', type: 'button', onclick: function () { S.filters = Object.assign({}, TX_ALL, { account: a.id }); go('transactions'); } }, 'See all ›')));
      page.appendChild(a.recent.length ? txItems(a.recent) : empty('Nothing in this account yet.'));
      el.appendChild(page);
    });
  }
  // Common Indonesian banks and e-wallets: brand-coloured marks (not official logo files).
  var BRANDS = {
    bank: [
      ['bca', 'BCA', 'BCA', '#0060af', '#ffffff'], ['mandiri', 'Mandiri', 'mandiri', '#003d79', '#ffb700'],
      ['bri', 'BRI', 'BRI', '#00529c', '#ffffff'], ['bni', 'BNI', 'BNI', '#006885', '#f15a23'],
      ['bsi', 'BSI', 'BSI', '#00a39d', '#ffffff'], ['cimb', 'CIMB Niaga', 'CIMB', '#7a0019', '#ffffff'],
      ['permata', 'PermataBank', 'Permata', '#00843d', '#ffffff'], ['danamon', 'Danamon', 'Danamon', '#f37021', '#ffffff'],
      ['btn', 'BTN', 'BTN', '#0b3b8c', '#ffd200'], ['jago', 'Bank Jago', 'jago', '#ffb300', '#1a1a1a'],
      ['seabank', 'SeaBank', 'SeaBank', '#ff6a13', '#ffffff'], ['blu', 'blu', 'blu', '#00aeef', '#ffffff'],
      ['jenius', 'Jenius', 'Jenius', '#00b5e2', '#ffffff']
    ],
    ewallet: [
      ['gopay', 'GoPay', 'gopay', '#00aed6', '#ffffff'], ['ovo', 'OVO', 'OVO', '#4c2a86', '#ffffff'],
      ['dana', 'DANA', 'DANA', '#118eea', '#ffffff'], ['shopeepay', 'ShopeePay', 'SPay', '#ee4d2d', '#ffffff'],
      ['linkaja', 'LinkAja', 'LinkAja', '#e82127', '#ffffff']
    ]
  };
  var ACC_EMOJI = ['💵', '💰', '🏦', '👛', '💳', '📈', '🪙', '🐷', '🏠', '🚗', '✈️', '🎓', '🛒', '🎁', '💼', '⭐'];
  function brandByKey(key) {
    var all = BRANDS.bank.concat(BRANDS.ewallet);
    for (var i = 0; i < all.length; i++) if (all[i][0] === key) return all[i];
    return null;
  }
  /** The account's brand: chosen icon, or (for older accounts) a name that matches a known bank or e-wallet. */
  function accBrand(a) {
    if (a.icon && a.icon.indexOf('brand:') === 0) return brandByKey(a.icon.slice(6));
    if (a.icon) return null;
    var list = BRANDS[a.type] || [];
    var n = String(a.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    for (var i = 0; i < list.length; i++) {
      var b = list[i];
      if (n === b[0] || n === b[1].toLowerCase().replace(/[^a-z0-9]/g, '')) return b;
    }
    return null;
  }
  function brandMark(b, cls) {
    var len = b[2].length;
    return h('span', { 'class': 'brand-mark ' + (cls || '') + (len > 5 ? ' long' : len > 3 ? ' mid' : ''), style: 'background:' + b[3] + ';color:' + b[4], 'aria-hidden': 'true' }, b[2]);
  }
  function accAvatar(a) {
    var b = accBrand(a);
    if (b) return brandMark(b, 'acc-ava');
    if (a.icon) return h('span', { 'class': 'acc-ava emoji', 'aria-hidden': 'true' }, a.icon);
    var cls = a.type === 'brokerage' ? 'inv' : a.type === 'bank' ? 'bank' : a.type === 'cash' ? 'cash' : '';
    return h('span', { 'class': 'acc-ava ' + cls, 'aria-hidden': 'true' }, a.type === 'cash' ? 'Rp' : initials(a.name));
  }

  function openAccountForm(a) {
    a = a || {};
    var cur = accBrand(a);
    var st = { type: a.type || 'bank', brand: cur ? cur[0] : (a.id && (a.type === 'bank' || a.type === 'ewallet') ? 'other' : ''), icon: a.icon && a.icon.indexOf('brand:') !== 0 ? a.icon : '' };
    var name = input({ value: a.name || '', maxlength: 60, placeholder: 'Account name' });
    var opening = numField(input({ inputmode: 'decimal', value: a.opening_balance != null ? String(a.opening_balance) : '0' }), { negative: true });
    var openingDate = input({ type: 'date', value: a.opening_date || S.boot.today });
    var archived = h('input', { type: 'checkbox', checked: !!a.archived });
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-primary', type: 'submit' }, 'Save');

    var TYPES = [['bank', 'Bank', '🏦'], ['ewallet', 'E-wallet', '📱'], ['cash', 'Cash', '💵'], ['brokerage', 'Investment', '📈']];
    var typeRow = h('div', { 'class': 'acc-types', role: 'radiogroup', 'aria-label': 'Type of account' });
    var brandBox = h('div', { 'class': 'acc-brand-box' });
    var nameBox = h('div', { 'class': 'field' }, h('span', { 'class': 'field-label' }, 'Name'), name);
    var emojiBox = h('div', { 'class': 'field' }, h('span', { 'class': 'field-label' }, 'Icon'));
    var emojiGrid = h('div', { 'class': 'emoji-grid', role: 'radiogroup', 'aria-label': 'Icon' });
    emojiBox.appendChild(emojiGrid);

    function draw() {
      clear(typeRow);
      TYPES.forEach(function (t) {
        typeRow.appendChild(h('button', { type: 'button', role: 'radio', 'aria-checked': st.type === t[0] ? 'true' : 'false', onclick: function () {
          if (st.type === t[0]) return;
          st.type = t[0]; st.brand = ''; draw();
        } }, h('span', { 'aria-hidden': 'true' }, t[2]), t[1]));
      });
      var list = BRANDS[st.type];
      clear(brandBox);
      if (list) {
        var grid = h('div', { 'class': 'brand-grid', role: 'radiogroup', 'aria-label': st.type === 'bank' ? 'Bank' : 'E-wallet' });
        list.concat([['other', 'Other', '…', 'var(--surface-2)', 'var(--ink-2)']]).forEach(function (b) {
          grid.appendChild(h('button', { type: 'button', role: 'radio', 'class': 'brand-opt', 'aria-checked': st.brand === b[0] ? 'true' : 'false', onclick: function () {
            st.brand = b[0];
            if (b[0] !== 'other') name.value = b[1];
            else if (brandByKey(name.value.toLowerCase())) name.value = '';
            draw();
            if (b[0] === 'other') name.focus();
          } }, brandMark(b), h('span', null, b[0] === 'other' ? 'Other' : b[1])));
        });
        brandBox.appendChild(h('div', { 'class': 'field' }, h('span', { 'class': 'field-label' }, st.type === 'bank' ? 'Which bank?' : 'Which e-wallet?'), grid));
      }
      var manual = !list || st.brand === 'other';
      nameBox.classList.toggle('hidden', !manual);
      name.placeholder = st.type === 'bank' ? 'Bank name' : st.type === 'ewallet' ? 'E-wallet name' : st.type === 'cash' ? 'e.g. Wallet, Home cash' : 'e.g. Stockbit, Pluang, Indodax';
      emojiBox.classList.toggle('hidden', !manual);
      clear(emojiGrid);
      [''].concat(ACC_EMOJI).forEach(function (e) {
        emojiGrid.appendChild(h('button', { type: 'button', role: 'radio', 'aria-checked': st.icon === e ? 'true' : 'false', 'aria-label': e || 'No icon (initials)',
          onclick: function () { st.icon = e; draw(); } }, e || 'Aa'));
      });
    }
    draw();

    var m = openModal(a.id ? 'Edit account' : 'Add account', h('form', { 'class': 'stack acc-form', onsubmit: function (e) {
      e.preventDefault();
      err.textContent = '';
      var list = BRANDS[st.type];
      if (list && !st.brand) { err.textContent = st.type === 'bank' ? 'Choose a bank, or Other.' : 'Choose an e-wallet, or Other.'; return; }
      var brand = list && st.brand !== 'other' ? brandByKey(st.brand) : null;
      var nm = brand ? brand[1] : name.value.trim();
      if (!nm) { err.textContent = 'Enter a name.'; name.focus(); return; }
      var icon = brand ? 'brand:' + brand[0] : st.icon;
      busy(btn, call('accSave', { account: { id: a.id, name: nm, type: st.type, icon: icon, opening_balance: numRaw(opening.value), opening_date: openingDate.value, archived: archived.checked } }))
        .then(function () { m.close(); toast('Account saved'); refreshAll(); }).catch(function (x) { err.textContent = x.message; });
    } },
      h('div', { 'class': 'field' }, h('span', { 'class': 'field-label' }, 'Type of account'), typeRow),
      brandBox, nameBox, emojiBox,
      h('div', { 'class': 'form-grid' }, field('Opening balance', opening), field('Opening date', openingDate),
        a.id ? h('label', { 'class': 'check full' }, archived, 'Archived (hidden from forms, history kept)') : null),
      err, h('div', { 'class': 'actions' }, h('button', { 'class': 'btn', type: 'button', onclick: function () { m.close(); } }, 'Cancel'), btn)));
  }

  // ---------- budgets & goals ----------
  function svg(tag, attrs) {
    var el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    return el;
  }
  function ring(pctUsed, level) {
    var c = 2 * Math.PI * 18;
    var s = svg('svg', { viewBox: '0 0 46 46', 'aria-hidden': 'true' });
    s.appendChild(svg('circle', { 'class': 'ring-bg', cx: 23, cy: 23, r: 18, fill: 'none', 'stroke-width': 6 }));
    var used = Math.max(0, Math.min(100, pctUsed)) / 100 * c;
    if (used > 0) s.appendChild(svg('circle', { 'class': 'ring ' + level, cx: 23, cy: 23, r: 18, fill: 'none', 'stroke-width': 6, 'stroke-linecap': 'round',
      'stroke-dasharray': used.toFixed(1) + ' ' + c.toFixed(1), transform: 'rotate(-90 23 23)' }));
    return s;
  }
  function renderPlan(el, alive) {
    return withCache('planList', LOADERS.planList, el, alive, function (d) {
      if (!alive()) return;
      clear(el);
      var wrap = h('div', { 'class': 'plan-b' });
      var spent = d.status.reduce(function (s, b) { return s + b.spent; }, 0);
      var limit = d.status.reduce(function (s, b) { return s + b.limit; }, 0);
      var daysLeft = null;
      if (d.month === S.boot.today.slice(0, 7)) {
        var y = +d.month.slice(0, 4), mo = +d.month.slice(5, 7);
        daysLeft = new Date(Date.UTC(y, mo, 0)).getUTCDate() - +S.boot.today.slice(8, 10) + 1;
      }
      if (d.status.length) {
        var left = limit - spent;
        var scale = Math.max(limit, spent) || 1;
        var COLORS = ['#f59e0b', '#fb923c', '#60a5fa', '#bfd3ff', '#93c5fd', '#fde68a', '#c7d2fe'];
        var bar = h('div', { 'class': 'stackbar', 'aria-hidden': 'true' });
        d.status.filter(function (b) { return b.spent > 0; }).sort(function (a, b) { return b.spent - a.spent; }).forEach(function (b, i) {
          bar.appendChild(h('span', { title: b.category + ': ' + money(b.spent), style: 'width:' + (b.spent / scale * 100).toFixed(2) + '%;background:' + COLORS[i % COLORS.length] }));
        });
        wrap.appendChild(h('div', { 'class': 'hero' },
          h('div', { 'class': 'h-top' },
            h('span', { 'class': 'h-label' }, (left >= 0 ? 'Left to spend in ' : 'Over budget in ') + fmtMonth(d.month)),
            daysLeft != null ? h('span', { 'class': 'pill-nav', style: 'padding:6px 10px' }, daysLeft + ' day' + (daysLeft === 1 ? '' : 's') + ' left') : null),
          h('div', { 'class': 'h-value' }, money(Math.abs(left))),
          bar,
          h('div', { 'class': 'h-foot' }, money(spent) + ' spent of ' + money(limit) + ' across ' + d.status.length + ' budget' + (d.status.length === 1 ? '' : 's'))));
      }

      wrap.appendChild(h('div', { 'class': 'sect-head' }, h('h2', null, 'Budgets'),
        h('button', { 'class': 'btn btn-sm', type: 'button', onclick: function () { openBudgetForm(null, d.budgets); } }, '+ Budget')));
      if (!d.status.length) wrap.appendChild(empty('No budgets yet. Add a monthly limit for a category to get warnings near the limit.'));
      else {
        var tiles = h('div', { 'class': 'btiles' });
        d.status.forEach(function (s) {
          var raw = d.budgets.filter(function (b) { return b.category === s.category; })[0];
          tiles.appendChild(h('button', { 'class': 'btile', type: 'button', 'aria-label': 'Edit ' + s.category + ' budget: ' + money(s.spent) + ' of ' + money(s.limit), onclick: function () { openBudgetForm(raw, d.budgets); } },
            ring(s.pct, s.level),
            h('div', null,
              h('span', { 'class': 'b-name' }, s.category),
              h('span', { 'class': 'b-pct ' + s.level }, pct(s.pct) + ' used'),
              h('span', { 'class': 'b-left num' }, s.remaining >= 0 ? money(s.remaining) + ' left' : money(-s.remaining) + ' over'))));
        });
        wrap.appendChild(tiles);
      }

      wrap.appendChild(h('div', { 'class': 'sect-head' }, h('h2', null, 'Savings goals'),
        h('button', { 'class': 'btn btn-sm', type: 'button', onclick: function () { openGoalForm(); } }, '+ Goal')));
      if (!d.goals.length) wrap.appendChild(empty('No goals yet. Link a goal to an account to track it automatically.'));
      var goals = h('div', { 'class': 'tx-groups' });
      d.goals.forEach(function (g) {
        goals.appendChild(h('button', { 'class': 'goal-item', type: 'button', 'aria-label': 'Edit goal ' + g.name, onclick: function () { openGoalForm(g); } },
          h('span', { 'class': 'tx-ava in', 'aria-hidden': 'true' }, initials(g.name)),
          h('span', { 'class': 'g-main' },
            h('span', { 'class': 'g-top' }, h('span', null, g.name), h('span', { 'class': 'num' }, pct(g.pct))),
            h('span', { 'class': 'progress' }, h('span', { style: 'width:' + Math.min(100, g.pct).toFixed(1) + '%' })),
            h('span', { 'class': 'small muted' }, money(g.saved) + ' of ' + money(g.target) + ' · ' +
              (g.linked_account_id ? accName(g.linked_account_id) : 'Manual') + (g.target_date ? ' · by ' + fmtDate(g.target_date) : '')))));
      });
      wrap.appendChild(goals);
      el.appendChild(wrap);
    });
  }
  function openBudgetForm(b, existing) {
    var editing = !!b;
    b = b || {};
    var used = (existing || []).map(function (x) { return x.category; });
    var cats = S.boot.categories.filter(function (c) { return c.kind === 'expense' && !c.archived && (editing ? c.name === b.category : used.indexOf(c.name) < 0); });
    if (!cats.length) { toast('Every expense category already has a budget.'); return; }
    var category = select(cats.map(function (c) { return [c.name, c.name]; }), b.category, { disabled: editing });
    var limit = numField(input({ inputmode: 'decimal', value: b.monthly_limit ? String(b.monthly_limit) : '', placeholder: 'e.g. 2.000.000' }));
    var warn = input({ type: 'number', min: 0, max: 100, step: 1, value: b.warn_pct ? String(b.warn_pct) : '', placeholder: settings().budget_warn_pct });
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-primary', type: 'submit' }, 'Save');
    var m = openModal(editing ? 'Edit budget' : 'Add budget', h('form', { 'class': 'stack', onsubmit: function (e) {
      e.preventDefault();
      busy(btn, call('budgetSave', { budget: { category: category.value, monthly_limit: numRaw(limit.value), warn_pct: warn.value } }))
        .then(function () { m.close(); toast('Budget saved'); refreshAll(); }).catch(function (x) { err.textContent = x.message; });
    } },
      h('div', { 'class': 'form-grid' }, field('Category', category), field('Monthly limit', limit), field('Warn at % (blank = default)', warn)),
      err, h('div', { 'class': 'actions' },
        editing ? h('button', { 'class': 'btn btn-danger left', type: 'button', onclick: function () {
          confirmDialog('Remove budget?', 'Remove the budget for ' + b.category + '?', 'Remove').then(function (ok) {
            if (ok) call('budgetDelete', { category: b.category }).then(function () { m.close(); refreshAll(); }).catch(function (x) { err.textContent = x.message; });
          });
        } }, 'Remove') : null,
        h('button', { 'class': 'btn', type: 'button', onclick: function () { m.close(); } }, 'Cancel'), btn)));
  }
  function openGoalForm(g) {
    g = g || {};
    var name = input({ value: g.name || '', maxlength: 60 });
    var target = numField(input({ inputmode: 'decimal', value: g.target ? String(g.target) : '', placeholder: 'e.g. 10.000.000' }));
    var date = input({ type: 'date', value: g.target_date || '' });
    var linked = select([['', 'Track manually']].concat(accounts().map(function (a) { return [a.id, 'Balance of ' + a.name]; })), g.linked_account_id || '');
    var saved = numField(input({ inputmode: 'decimal', value: g.saved_amount ? String(g.saved_amount) : '0' }));
    var fSaved = field('Saved so far', saved);
    var sync = function () { fSaved.classList.toggle('hidden', !!linked.value); };
    linked.addEventListener('change', sync);
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-primary', type: 'submit' }, 'Save');
    var m = openModal(g.id ? 'Edit goal' : 'Add goal', h('form', { 'class': 'stack', onsubmit: function (e) {
      e.preventDefault();
      busy(btn, call('goalSave', { goal: { id: g.id, name: name.value, target_amount: numRaw(target.value), target_date: date.value, linked_account_id: linked.value, saved_amount: linked.value ? 0 : numRaw(saved.value) } }))
        .then(function () { m.close(); toast('Goal saved'); refreshAll(); }).catch(function (x) { err.textContent = x.message; });
    } },
      h('div', { 'class': 'form-grid' }, field('Name', name), field('Target amount', target), field('Target date (optional)', date), field('Progress from', linked), fSaved),
      err, h('div', { 'class': 'actions' },
        g.id ? h('button', { 'class': 'btn btn-danger left', type: 'button', onclick: function () {
          confirmDialog('Delete goal?', 'Delete "' + g.name + '"?', 'Delete').then(function (ok) {
            if (ok) call('goalDelete', { id: g.id }).then(function () { m.close(); refreshAll(); }).catch(function (x) { err.textContent = x.message; });
          });
        } }, 'Delete') : null,
        h('button', { 'class': 'btn', type: 'button', onclick: function () { m.close(); } }, 'Cancel'), btn)));
    sync();
  }

  // ---------- recurring ----------
  function freqText(r) {
    var unit = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }[r.freq];
    return r.interval > 1 ? 'Every ' + r.interval + ' ' + unit + 's' : 'Every ' + unit;
  }
  function renderRecurring(el, alive) {
    return withCache('recList', LOADERS.recList, el, alive, function (d) {
      if (!alive()) return;
      clear(el);
      el.appendChild(h('div', { 'class': 'spread', style: 'margin-bottom:14px' },
        h('p', { 'class': 'muted', style: 'margin:0' }, 'Bills, subscriptions and salary. You get a reminder on Home; nothing is recorded until you press Record.'),
        h('button', { 'class': 'btn btn-primary', type: 'button', onclick: function () { openRecForm(); } }, '+ Add recurring')));
      if (d.reminders.length) {
        var st = h('div', { 'class': 'stack', style: 'margin-bottom:16px' });
        d.reminders.forEach(function (r) { st.appendChild(reminderBanner(r)); });
        el.appendChild(st);
      }
      var c = card('All recurring items', null, 'span-12');
      var list = h('div', { 'class': 'list' });
      d.items.forEach(function (r) {
        list.appendChild(h('div', { 'class': 'list-item' },
          h('div', null, h('div', { 'class': 'title' }, r.name, r.active ? null : h('span', { 'class': 'badge', style: 'margin-left:6px' }, 'Paused')),
            h('div', { 'class': 'meta' }, typeLabel(r.type) + ' · ' + freqText(r) + ' · next ' + fmtDate(r.next_due) + ' · ' + (r.type === 'transfer' ? accName(r.account_id) + ' → ' + accName(r.to_account_id) : accName(r.account_id)))),
          h('div', { 'class': 'row', style: 'justify-content:flex-end' }, h('span', { 'class': 'num' }, money(r.amount)),
            r.active ? h('button', { 'class': 'btn btn-sm', type: 'button', onclick: function () { openRecPost(r); } }, 'Record') : null,
            h('button', { 'class': 'btn btn-sm btn-ghost', type: 'button', onclick: function () { openRecForm(r); } }, 'Edit'))));
      });
      if (!d.items.length) list.appendChild(empty('Nothing recurring yet.'));
      c.appendChild(list);
      el.appendChild(c);
    });
  }
  function openRecForm(r) {
    var editing = !!(r && r.id);
    r = Object.assign({ type: 'expense', amount: '', account_id: defaultAccount(), to_account_id: '', category: '', merchant: '', freq: 'monthly', interval: 1,
      start_date: S.boot.today, next_due: '', remind_days_before: 3, active: true, name: '' }, r || {});
    var state = { type: r.type };
    var name = input({ value: r.name, maxlength: 60, placeholder: 'e.g. Rent, Netflix, Salary' });
    var amount = numField(input({ inputmode: 'decimal', value: r.amount === '' ? '' : String(r.amount) }));
    var account = select(accountOptions(r.account_id), r.account_id);
    var toAccount = select(accountOptions(r.to_account_id, 'Choose account'), r.to_account_id);
    var category = h('select', { 'class': 'input' });
    var merchant = input({ value: r.merchant, maxlength: 100 });
    var freq = select([['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly'], ['yearly', 'Yearly']], r.freq);
    var interval = input({ type: 'number', min: 1, max: 365, step: 1, value: String(r.interval) });
    var start = input({ type: 'date', value: r.start_date });
    var next = input({ type: 'date', value: r.next_due || r.start_date });
    var remind = input({ type: 'number', min: 0, max: 60, step: 1, value: String(r.remind_days_before) });
    var active = h('input', { type: 'checkbox', checked: !!r.active });
    var fTo = field('To account', toAccount), fCat = field('Category', category);
    function sync() {
      fTo.classList.toggle('hidden', state.type !== 'transfer');
      fCat.classList.toggle('hidden', state.type === 'transfer');
      var kind = state.type === 'income' ? 'income' : 'expense';
      var cur = category.value || r.category;
      clear(category).appendChild(h('option', { value: '' }, 'Choose a category'));
      S.boot.categories.filter(function (c) { return c.kind === kind && (!c.archived || c.name === cur); }).forEach(function (c) { category.appendChild(h('option', { value: c.name, selected: c.name === cur }, c.name)); });
    }
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-primary', type: 'submit' }, 'Save');
    var m = openModal(editing ? 'Edit recurring' : 'Add recurring', h('form', { 'class': 'stack', onsubmit: function (e) {
      e.preventDefault();
      busy(btn, call('recSave', { rec: { id: r.id, name: name.value, type: state.type, amount: numRaw(amount.value), account_id: account.value,
        to_account_id: state.type === 'transfer' ? toAccount.value : '', category: state.type === 'transfer' ? '' : category.value, merchant: merchant.value,
        freq: freq.value, interval: interval.value, start_date: start.value, next_due: editing ? next.value : start.value, remind_days_before: remind.value, active: active.checked } }))
        .then(function () { m.close(); toast('Saved'); refreshAll(); }).catch(function (x) { err.textContent = x.message; });
    } },
      seg([['expense', 'Expense'], ['income', 'Income'], ['transfer', 'Transfer']], r.type, function (v) { state.type = v; sync(); }),
      h('div', { 'class': 'form-grid' }, field('Name', name), field('Amount', amount), field('Account', account), fTo, fCat, field('Merchant / payee', merchant),
        field('Frequency', freq), field('Every (number of periods)', interval), field('First date', start),
        editing ? field('Next due', next) : null, field('Remind days before', remind), h('label', { 'class': 'check' }, active, 'Active')),
      err, h('div', { 'class': 'actions' },
        editing ? h('button', { 'class': 'btn btn-danger left', type: 'button', onclick: function () {
          confirmDialog('Delete recurring item?', 'Past transactions stay; only the schedule is removed.', 'Delete').then(function (ok) {
            if (ok) call('recDelete', { id: r.id }).then(function () { m.close(); refreshAll(); }).catch(function (x) { err.textContent = x.message; });
          });
        } }, 'Delete') : null,
        h('button', { 'class': 'btn', type: 'button', onclick: function () { m.close(); } }, 'Cancel'), btn)));
    sync();
  }
  function openRecPost(r) {
    var amount = numField(input({ inputmode: 'decimal', value: String(r.amount) }));
    var date = input({ type: 'date', value: r.next_due });
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-primary', type: 'submit' }, 'Record');
    var m = openModal('Record ' + r.name, h('form', { 'class': 'stack', onsubmit: function (e) {
      e.preventDefault();
      busy(btn, call('recPost', { id: r.id, amount: numRaw(amount.value), date: date.value })).then(function (res) {
        m.close(); toast('Recorded. Next due ' + fmtDate(res.next_due)); refreshAll();
      }).catch(function (x) { err.textContent = x.message; });
    } }, h('p', { 'class': 'muted small' }, 'Adjust the amount if this bill varied.'),
      h('div', { 'class': 'form-grid' }, field('Amount', amount), field('Date', date)), err,
      h('div', { 'class': 'actions' }, h('button', { 'class': 'btn', type: 'button', onclick: function () { m.close(); } }, 'Cancel'), btn)));
  }
  function skipRec(r, btn) {
    busy(btn, call('recSkip', { id: r.id })).then(function (res) { toast('Skipped. Next due ' + fmtDate(res.next_due)); refreshAll(); }).catch(function (e) { toast(e.message); });
  }

  // ---------- investments ----------
  // Asset keys ("BBCA", "US:VOO", "C:BTC", "O:Gold") are explained in core/Holdings.js.
  var KINDS = {
    idx: { name: 'Indonesian stocks & ETFs', short: 'Indonesia', emoji: '🇮🇩', prefix: '', unit: 'share', color: '#60a5fa', ph: 'e.g. BBCA or XIIT' },
    us: { name: 'US stocks & ETFs', short: 'US', emoji: '🇺🇸', prefix: 'US:', unit: 'share', color: '#bfd3ff', ph: 'e.g. VOO or AAPL' },
    crypto: { name: 'Crypto', short: 'Crypto', emoji: '🪙', prefix: 'C:', unit: 'coin', color: '#f59e0b', ph: 'e.g. BTC or Solana' },
    other: { name: 'Other', short: 'Other', emoji: '📦', prefix: 'O:', unit: 'unit', color: '#34d399', ph: 'e.g. Gold, mutual fund' }
  };
  var KIND_ORDER = ['idx', 'us', 'crypto', 'other'];
  // Offered right away; any other coin is found by searching CoinGecko.
  var COINS = [['BTC', 'bitcoin', 'Bitcoin'], ['ETH', 'ethereum', 'Ethereum'], ['SOL', 'solana', 'Solana'], ['BNB', 'binancecoin', 'BNB'], ['XRP', 'ripple', 'XRP'],
    ['USDT', 'tether', 'Tether'], ['USDC', 'usd-coin', 'USDC'], ['DOGE', 'dogecoin', 'Dogecoin'], ['ADA', 'cardano', 'Cardano'], ['TRX', 'tron', 'TRON']];
  var COIN_API = 'https://api.coingecko.com/api/v3/';
  var PRICE_MAX_AGE = 15 * 60 * 1000;

  function plClass(n) { return n > 0 ? 'pos' : n < 0 ? 'neg' : ''; }
  function pct1(n) { return (n > 0 ? '+' : '') + plain(n, Math.abs(n) < 10 ? 2 : 1) + '%'; }
  function assetKind(key) { var i = key.indexOf(':'); return i < 0 ? 'idx' : { US: 'us', C: 'crypto' }[key.slice(0, i)] || 'other'; }
  function assetSymbol(key) { return assetKind(key) === 'idx' ? key : key.slice(key.indexOf(':') + 1); }
  /** A price per unit: small prices keep their decimals ("Rp 0,1523"), large ones read like other amounts. */
  function unitMoney(n, ccy) {
    var a = Math.abs(n), cur = ccy || settings().currency;
    var d = a >= 1000 && cur === 'IDR' ? 0 : a >= 1 ? 2 : 8;
    try { return new Intl.NumberFormat(settings().locale, { style: 'currency', currency: cur, minimumFractionDigits: 0, maximumFractionDigits: d }).format(n); } catch (e) { return plain(n, d); }
  }
  function qtyText(kind, n, symbol) {
    if (kind === 'idx') { var lots = n / 100; return plain(lots, 2) + ' lot' + (lots === 1 ? '' : 's'); }
    if (kind === 'crypto') return plain(n, 8) + ' ' + symbol;
    return plain(n, 8) + ' ' + KINDS[kind].unit + (n === 1 ? '' : 's');
  }
  function tradeUnits(x) { return assetKind(x.ticker) === 'idx' ? x.lots * 100 : x.lots; }
  /** Rows saved on this device by an older version have no kind or symbol yet. */
  function holdingRows(d) {
    return d.holdings.map(function (r) { return Object.assign({ kind: assetKind(r.ticker), symbol: assetSymbol(r.ticker), name: '', dayChange: null, dayPct: null }, r); });
  }
  function holdingValue(r) { return r.marketValue == null ? r.cost : r.marketValue; }

  // ----- price updates -----
  function coinFetch(path) {
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, 15000);
    return fetch(COIN_API + path, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: ctrl ? ctrl.signal : undefined }).then(function (r) {
      clearTimeout(timer);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }, function (e) { clearTimeout(timer); throw e; });
  }
  /** CoinGecko id -> {price, change}. Empty when it can't be reached (the last prices stay). */
  function coinPrices(ids) {
    if (!ids.length) return Promise.resolve({});
    var cur = settings().currency.toLowerCase();
    return coinFetch('simple/price?ids=' + encodeURIComponent(ids.join(',')) + '&vs_currencies=' + cur + '&include_24hr_change=true').then(function (res) {
      var out = {};
      ids.forEach(function (id) { var c = res[id]; if (c && c[cur] > 0) out[id] = { price: c[cur], change: c[cur + '_24h_change'] }; });
      return out;
    }).catch(function () { return {}; });
  }
  function priceAge(r) {
    var t = r.priceAt ? Date.parse(r.priceAt + '+08:00') : NaN; // server times are WITA
    return isNaN(t) ? Infinity : Date.now() - t;
  }
  function livePriced(d) { return holdingRows(d).filter(function (r) { return r.open && r.kind !== 'other'; }); }
  /** Update the prices in the background when they are older than 15 minutes (tries at most once per 15 minutes). */
  function autoPrices(d) {
    if (!d || !S.boot) return;
    var tried = S.priceTry && S.priceTry.id === S.boot.profile.id ? S.priceTry.t : 0;
    if (Date.now() - tried < PRICE_MAX_AGE) return;
    if (livePriced(d).some(function (r) { return priceAge(r) > PRICE_MAX_AGE; })) updatePrices(true);
  }
  /** Fetch new prices, save them and redraw the screen in place. quiet: no message. */
  function updatePrices(quiet) {
    if (S.pricing) return S.pricing;
    if (!S.boot) return Promise.resolve();
    var who = S.boot.profile.id;
    var same = function () { return S.boot && S.boot.profile.id === who; };
    S.priceTry = { id: who, t: Date.now() };
    var hit = Cache.data.invSummary;
    var job = (hit && !hit.stale ? Promise.resolve(hit.d) : LOADERS.invSummary()).then(function (d) {
      return coinPrices(livePriced(d).filter(function (r) { return r.kind === 'crypto' && r.ref; }).map(function (r) { return r.ref; }));
    }).then(function (crypto) {
      if (!same()) return null;
      return call('priceRefresh', { crypto: crypto });
    }).then(function (res) {
      if (!res || !same()) return;
      var after = S.lastAfter;
      S.lastAfter = null;
      S.priceFailed = res.failed;
      invalidateCache();
      if (after && after.boot) {
        S.boot = after.boot;
        cachePut('bootstrap', after.boot);
        if (after.key && after.view) cachePut(after.key, after.view);
      }
      if (!quiet) {
        toast(!res.failed.length ? 'Prices updated' : (res.updated ? 'Updated, but no' : 'No') + ' price found for ' + res.failed.map(assetSymbol).join(', '));
      }
      setTimeout(prefetch, 300);
    }).catch(function (e) { if (!quiet && e.code !== 'AUTH') toast(e.message); }).then(function () {
      S.pricing = null;
      if (same()) redrawPriced();
    });
    S.pricing = job;
    Array.prototype.forEach.call(document.querySelectorAll('.inv-upd'), function (b) { b.classList.add('on'); b.disabled = true; });
    return job;
  }
  /** Redraw the current screen where it is (no scroll jump), if it shows investment values. */
  function redrawPriced() {
    if (['invest', 'accounts', 'account', 'more'].indexOf(S.view) < 0) return;
    var el = $('#view'), token = S.navToken;
    if (!el || typingIn(el)) return;
    Promise.resolve(VIEWS[S.view].render(el, function () { return S.navToken === token && !!S.boot; })).catch(function () { /* the next visit refreshes */ });
  }
  function updatedText(rows) {
    var times = rows.filter(function (r) { return r.priceAt; }).map(function (r) { return r.priceAt; }).sort();
    if (!times.length) return 'No prices yet';
    var t = times[0]; // the oldest one, so this never sounds fresher than it is
    return 'Updated ' + (t.slice(0, 10) === S.boot.today ? '' : shortDate(t.slice(0, 10)) + ' ') + t.slice(11, 16);
  }

  // ----- screen -----
  function assetAvatar(r) {
    return h('span', { 'class': 'acc-ava as-' + r.kind, 'aria-hidden': 'true' }, r.kind === 'other' ? initials(r.symbol) : r.symbol.slice(0, 4));
  }
  function holdingRow(r, d) {
    var sub = qtyText(r.kind, r.shares, r.symbol);
    return h('button', { 'class': 'acc-row', type: 'button', onclick: function () { openHolding(r, d); } },
      assetAvatar(r),
      h('span', { 'class': 'acc-main' }, h('span', { 'class': 'acc-name' }, r.name || r.symbol), h('span', { 'class': 'acc-meta' }, r.name && r.kind !== 'crypto' ? r.symbol + ' · ' + sub : sub)),
      h('span', { 'class': 'acc-right' }, h('span', { 'class': 'acc-bal' }, money(holdingValue(r))),
        r.unrealized == null ? h('span', { 'class': 'acc-delta' }, r.kind === 'other' ? 'Tap to set a price' : 'No price yet')
          : h('span', { 'class': 'acc-delta ' + (r.unrealized > 0 ? 'up' : r.unrealized < 0 ? 'down' : '') }, r.unrealizedPct == null ? signedShort(r.unrealized) : signedShort(r.unrealized) + ' · ' + pct1(r.unrealizedPct))));
  }
  function tradeRow(x, d) {
    var kind = assetKind(x.ticker), sym = assetSymbol(x.ticker), gross = tradeUnits(x) * x.price;
    return h('div', { 'class': 'list-item' },
      h('div', null, h('div', { 'class': 'title' }, (x.side === 'buy' ? 'Buy ' : 'Sell ') + (kind === 'crypto' ? '' : sym + ' · ') + qtyText(kind, tradeUnits(x), sym)),
        h('div', { 'class': 'meta' }, fmtDate(x.date) + ' · at ' + (x.usd_price > 0 ? unitMoney(x.usd_price, 'USD') : unitMoney(x.price)) + (x.fees ? ' · fees ' + money(x.fees) : '') + ' · ' + (x.no_cash ? 'already owned' : accName(x.account_id)))),
      h('div', { 'class': 'row', style: 'flex-wrap:nowrap' }, h('span', { 'class': 'num' }, x.no_cash ? money(gross + x.fees) : (x.side === 'buy' ? '−' : '+') + money(x.side === 'buy' ? gross + x.fees : gross - x.fees)),
        h('button', { 'class': 'btn btn-sm btn-ghost', type: 'button', onclick: function () { openTradeForm(x, d); } }, 'Edit')));
  }
  /** First five rows, the rest behind a button. */
  function shortList(items, draw, none) {
    var box = h('div', { 'class': 'list' });
    if (!items.length) { box.appendChild(empty(none)); return box; }
    items.slice(0, 5).forEach(function (x) { box.appendChild(draw(x)); });
    if (items.length > 5) {
      var more = h('button', { 'class': 'link-btn att-more', type: 'button', onclick: function () {
        box.removeChild(more);
        items.slice(5).forEach(function (x) { box.appendChild(draw(x)); });
      } }, 'Show ' + (items.length - 5) + ' more');
      box.appendChild(more);
    }
    return box;
  }

  function renderInvest(el, alive) {
    return withCache('invSummary', LOADERS.invSummary, el, alive, function (d) {
      if (!alive()) return;
      clear(el);
      var t = d.totals, rows = holdingRows(d);
      var open = rows.filter(function (r) { return r.open; }), closed = rows.filter(function (r) { return !r.open; });
      var hasBroker = d.brokerageAccounts.some(function (a) { return !a.archived; });
      var page = h('div', { 'class': 'acc-b' });
      var value = open.reduce(function (s, r) { return s + holdingValue(r); }, 0);

      var hero = h('div', { 'class': 'hero nw' });
      hero.appendChild(h('div', { 'class': 'h-top' }, h('span', { 'class': 'h-label' }, 'Portfolio value'),
        t.dayBase > 0 ? h('span', { 'class': 'nw-chip' }, (t.dayChange >= 0 ? '▲ ' : '▼ ') + signedShort(t.dayChange) + ' · ' + pct1(t.dayChange / t.dayBase * 100) + ' last day') : null));
      hero.appendChild(h('div', { 'class': 'h-value' }, money(value)));
      hero.appendChild(h('div', { 'class': 'h-split' },
        h('div', { 'class': 'h-cell' }, h('span', null, 'Profit / loss'), h('span', null, t.pricedCost > 0 ? signed(t.unrealized) + ' (' + pct1(t.unrealized / t.pricedCost * 100) + ')' : '-')),
        h('div', { 'class': 'h-cell' }, h('span', null, 'Money put in'), h('span', null, money(t.cost)))));
      var groups = KIND_ORDER.map(function (k) {
        var items = open.filter(function (r) { return r.kind === k; }).sort(function (a, b) { return holdingValue(b) - holdingValue(a); });
        return { k: KINDS[k], items: items, total: items.reduce(function (s, r) { return s + holdingValue(r); }, 0) };
      }).filter(function (g) { return g.items.length; });
      if (groups.length > 1 && value > 0) {
        var bar = h('div', { 'class': 'stackbar', 'aria-hidden': 'true' }), legend = h('div', { 'class': 'nw-legend' });
        groups.forEach(function (g) {
          bar.appendChild(h('span', { style: 'width:' + (g.total / value * 100).toFixed(2) + '%;background:' + g.k.color }));
          legend.appendChild(h('span', null, h('i', { style: 'background:' + g.k.color }), g.k.short + ' ' + Math.round(g.total / value * 100) + '%'));
        });
        hero.appendChild(bar);
        hero.appendChild(legend);
      }
      var live = livePriced(d);
      if (live.length) {
        hero.appendChild(h('div', { 'class': 'inv-foot' }, h('span', { 'class': 'h-foot' }, updatedText(live)),
          h('button', { 'class': 'inv-upd' + (S.pricing ? ' on' : ''), type: 'button', disabled: !!S.pricing, onclick: function () { updatePrices(false); } }, icon('repeat'), 'Update prices')));
      }
      page.appendChild(hero);

      if (!hasBroker) {
        page.appendChild(h('div', { 'class': 'banner' }, h('span', null, 'First add the account you invest with, for example Stockbit, Pluang or Indodax.'),
          h('button', { 'class': 'btn btn-sm btn-primary', type: 'button', onclick: function () { openAccountForm({ type: 'brokerage' }); } }, 'Add account')));
      } else {
        var act = function (label, ic, off, fn) { return h('button', { 'class': 'qa-tile', type: 'button', disabled: off, onclick: fn }, h('span', { 'class': 'qa-ico' }, icon(ic)), label); };
        page.appendChild(h('div', { 'class': 'qa-tiles three' },
          act('Buy', 'plus', false, function () { openTradeForm(null, d); }),
          act('Sell', 'out', !open.length, function () { openTradeForm({ side: 'sell' }, d); }),
          act('Dividend', 'in', !rows.length, function () { openDivForm(null, d); })));
      }

      if (!open.length) page.appendChild(empty('No investments yet. Tap Buy to add a stock, ETF, coin or anything else you own.'));
      groups.forEach(function (g) {
        page.appendChild(h('section', { 'class': 'acc-group' },
          h('div', { 'class': 'acc-ghead inv-ghead' }, h('span', null, g.k.name), h('span', { 'class': 'num' }, money(g.total))),
          h('div', { 'class': 'acc-list' }, g.items.map(function (r) { return holdingRow(r, d); }))));
      });

      if (rows.length) {
        var line = function (k, v, cls) { return h('div', { 'class': 'list-item' }, h('span', { 'class': 'muted' }, k), h('span', { 'class': 'num ' + (cls || '') }, v)); };
        page.appendChild(h('div', { 'class': 'wcard' }, h('h2', null, 'Totals'), h('div', { 'class': 'list' },
          line('Profit from sales', signed(t.realized), plClass(t.realized)),
          line('Dividends received', money(t.dividends), t.dividends ? 'pos' : ''),
          line('Fees paid', money(t.fees)),
          line('Cash in investment accounts', money(d.split.cash), d.split.cash < 0 ? 'neg' : ''))));
      }
      if (closed.length) {
        var det = h('details', { 'class': 'acc-archived' }, h('summary', null, 'Sold completely (' + closed.length + ')'));
        closed.forEach(function (r) {
          det.appendChild(h('div', { 'class': 'list-item' }, h('strong', null, r.name || r.symbol), h('span', { 'class': 'num ' + plClass(r.realized + r.dividends) }, signed(r.realized + r.dividends))));
        });
        page.appendChild(det);
      }
      if (d.trades.length) page.appendChild(h('section', null, h('div', { 'class': 'sect-head' }, h('h2', null, 'Buys and sells')), shortList(d.trades, function (x) { return tradeRow(x, d); })));
      if (d.dividends.length) {
        page.appendChild(h('section', null, h('div', { 'class': 'sect-head' }, h('h2', null, 'Dividends')), shortList(d.dividends, function (x) {
          return h('div', { 'class': 'list-item' }, h('div', null, h('div', { 'class': 'title' }, assetSymbol(x.ticker)), h('div', { 'class': 'meta' }, fmtDate(x.date) + ' · ' + accName(x.account_id))),
            h('div', { 'class': 'row' }, h('span', { 'class': 'num pos' }, '+' + money(x.net_amount)),
              h('button', { 'class': 'btn btn-sm btn-ghost', type: 'button', onclick: function () { openDivForm(x, d); } }, 'Edit')));
        })));
      }
      if (rows.length) {
        page.appendChild(h('p', { 'class': 'hint' }, 'Stock, ETF and dollar prices come from Google Finance and can be up to 20 minutes late. ',
          h('a', { href: 'https://www.coingecko.com', target: '_blank', rel: 'noopener noreferrer' }, 'Crypto data by CoinGecko'),
          '. Average price ' + (d.includeFees ? 'includes' : 'leaves out') + ' buying fees (change in Settings).'));
      }
      el.appendChild(page);
      autoPrices(d);
    });
  }

  /** One holding: figures, its trades, and what you can do with it. */
  function openHolding(r, d) {
    var line = function (k, v, cls) { return h('div', { 'class': 'list-item' }, h('span', { 'class': 'muted' }, k), h('span', { 'class': 'num ' + (cls || '') }, v)); };
    var then = function (fn) { return function () { m.close(); fn(); }; };
    var mine = d.trades.filter(function (x) { return x.ticker === r.ticker; });
    var per = r.kind === 'idx' || r.kind === 'us' ? 'share' : KINDS[r.kind].unit;
    var when = r.priceAt ? shortDate(r.priceAt.slice(0, 10)) + ' ' + r.priceAt.slice(11, 16) : '';
    var failed = (S.priceFailed || []).indexOf(r.ticker) >= 0;
    var m = openModal(r.name ? r.name + ' (' + r.symbol + ')' : r.symbol, h('div', { 'class': 'stack' },
      h('div', { 'class': 'inv-big' }, h('span', { 'class': 'v num' }, money(holdingValue(r))),
        r.unrealized == null ? h('span', { 'class': 'muted small' }, 'Shown at what you paid: no price yet')
          : h('span', { 'class': 'num ' + plClass(r.unrealized) }, signed(r.unrealized) + (r.unrealizedPct == null ? '' : ' (' + pct1(r.unrealizedPct) + ')'))),
      failed ? h('div', { 'class': 'banner' }, h('span', null, 'The last update found no price for this. Check the ticker, or set the price yourself.')) : null,
      h('div', { 'class': 'list' },
        line('You own', qtyText(r.kind, r.shares, r.symbol) + (r.kind === 'idx' ? ' (' + plain(r.shares, 0) + ' shares)' : '')),
        line('Average price per ' + per, unitMoney(r.avgPrice)),
        r.price == null ? null : line('Price per ' + per, (r.ccy === 'USD' && settings().currency !== 'USD' ? unitMoney(r.quote, 'USD') + ' · ' : '') + unitMoney(r.price)),
        r.dayChange == null ? null : line(r.kind === 'crypto' ? 'Last 24 hours' : 'Last trading day', signed(r.dayChange) + ' (' + pct1(r.dayPct) + ')', plClass(r.dayChange)),
        r.realized ? line('Profit from sales', signed(r.realized), plClass(r.realized)) : null,
        r.dividends ? line('Dividends', money(r.dividends), 'pos') : null),
      when ? h('p', { 'class': 'hint' }, r.source === 'manual' ? 'Price you set on ' + when + (r.kind === 'other' ? '.' : '. The next update replaces it.') : 'Price from ' + (r.kind === 'crypto' ? 'CoinGecko' : 'Google Finance') + ', updated ' + when + '.') : null,
      h('div', { 'class': 'actions', style: 'justify-content:flex-start' },
        h('button', { 'class': 'btn btn-primary', type: 'button', onclick: then(function () { openTradeForm({ side: 'buy', ticker: r.ticker }, d); }) }, 'Buy more'),
        h('button', { 'class': 'btn', type: 'button', onclick: then(function () { openTradeForm({ side: 'sell', ticker: r.ticker }, d); }) }, 'Sell'),
        h('button', { 'class': 'btn', type: 'button', onclick: then(function () { openPriceForm(r); }) }, 'Set price')),
      h('h3', null, 'Buys and sells'),
      shortList(mine, function (x) { var el = tradeRow(x, d); el.querySelector('button').addEventListener('click', function () { m.close(); }); return el; }, 'None')));
  }
  function brokerOptions(d, current) {
    return d.brokerageAccounts.filter(function (a) { return !a.archived || a.id === current; }).map(function (a) { return [a.id, a.name]; });
  }

  /** Text box that finds a coin. get() returns {symbol, id, name} once one is picked. */
  function coinPicker(start, onPick) {
    var picked = start || null, seq = 0;
    var box = h('div', { 'class': 'chips inv-coins' });
    var inp = input({ value: picked ? picked.symbol : '', maxlength: 40, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: KINDS.crypto.ph });
    var msg = h('span', { 'class': 'hint' }, picked ? picked.name : '');
    function show(list) {
      clear(box);
      list.forEach(function (c) {
        box.appendChild(h('button', { 'class': 'chip', type: 'button', 'aria-pressed': String(!!picked && picked.id === c.id), onclick: function () {
          picked = c;
          seq++; // drop a search that is still running
          inp.value = c.symbol;
          msg.textContent = c.name;
          show([c]);
          onPick();
        } }, c.symbol, h('span', { 'class': 'muted small' }, c.name === c.symbol ? '' : c.name)));
      });
    }
    function known(q) {
      return COINS.filter(function (c) { return !q || c[0].toLowerCase().indexOf(q) === 0 || c[2].toLowerCase().indexOf(q) === 0; })
        .map(function (c) { return { symbol: c[0], id: c[1], name: c[2] }; });
    }
    var search = debounce(function (q, mine) {
      if (mine !== seq) return;
      coinFetch('search?query=' + encodeURIComponent(q)).then(function (res) {
        if (mine !== seq) return;
        var list = known(q);
        (res.coins || []).slice(0, 8).forEach(function (c) {
          if (!list.some(function (x) { return x.id === c.id; })) list.push({ symbol: String(c.symbol).toUpperCase(), id: c.id, name: String(c.name).slice(0, 60) });
        });
        msg.textContent = list.length ? 'Pick your coin' : 'No coin found with that name';
        show(list);
      }).catch(function () { if (mine === seq) msg.textContent = known(q).length ? 'Pick your coin' : 'Could not search for coins. Try again in a minute.'; });
    }, 450);
    inp.addEventListener('input', function () {
      var q = inp.value.trim().toLowerCase(), mine = ++seq;
      picked = null;
      msg.textContent = q ? 'Searching…' : '';
      show(known(q));
      if (q.length >= 2) search(q, mine); else if (q) msg.textContent = 'Pick your coin';
    });
    if (!picked) show(known(''));
    return { el: h('div', { 'class': 'stack' }, field('Coin', inp, msg), box), get: function () { return picked; }, input: inp };
  }

  /** Add or edit a buy or sell. x.ticker without x.id = a new trade in something already held. */
  function openTradeForm(x, d) {
    var editing = !!(x && x.id);
    var rows = holdingRows(d), held = rows.filter(function (r) { return r.open; });
    x = Object.assign({ side: 'buy', date: S.boot.today, ticker: '', lots: '', price: '', fees: '', account_id: '', note: '', usd_price: 0, fx: 0, no_cash: false }, x || {});
    var fixed = !editing && !!x.ticker;
    if (!x.account_id) { // the account last used for this asset, else the last one used at all
      var lastT = d.trades.filter(function (y) { return !x.ticker || y.ticker === x.ticker; })[0];
      var opts0 = brokerOptions(d);
      x.account_id = lastT && opts0.some(function (o) { return o[0] === lastT.account_id; }) ? lastT.account_id : (opts0[0] || [''])[0];
    }
    var base = settings().currency;
    var st = { side: x.side, kind: x.ticker ? assetKind(x.ticker) : Persist.get('fin.lastKind') || 'idx', mode: 'price', ccy: '' };
    if (!KINDS[st.kind]) st.kind = 'idx';
    function defCcy() { return base !== 'USD' && (editing && assetKind(x.ticker) === st.kind ? x.usd_price > 0 : st.kind === 'us') ? 'USD' : base; }
    st.ccy = defCcy();

    var account = select(brokerOptions(d, x.account_id), x.account_id);
    var date = input({ type: 'date', value: x.date });
    var ticker = input({ value: x.ticker ? assetSymbol(x.ticker) : '', maxlength: 40, autocomplete: 'off', spellcheck: 'false' });
    var heldPick = select(held.map(function (r) { return [r.ticker, (r.name || r.symbol) + ' · ' + qtyText(r.kind, r.shares, r.symbol)]; }), x.ticker || (held[0] || {}).ticker);
    var xr = rows.filter(function (r) { return r.ticker === x.ticker; })[0];
    var coin = coinPicker(st.kind === 'crypto' && xr ? { symbol: xr.symbol, id: xr.ref, name: xr.name } : null, function () { price.focus(); });
    var qty = numField(input({ inputmode: 'decimal', value: String(x.lots), placeholder: '0' }), { decimals: 8 });
    var price = numField(input({ inputmode: 'decimal', value: String(x.usd_price > 0 && st.ccy === 'USD' ? x.usd_price : x.price), placeholder: '0' }), { decimals: 8 });
    var fx = numField(input({ inputmode: 'decimal', value: x.fx > 0 ? String(x.fx) : d.fx > 0 ? String(d.fx) : '', placeholder: 'e.g. 17.500' }), { decimals: 4 });
    var fees = numField(input({ inputmode: 'decimal', value: String(x.fees), placeholder: '0' }));
    var note = input({ value: x.note, maxlength: 500 });
    var owned = h('input', { type: 'checkbox', checked: !!x.no_cash });
    var summary = h('div', { 'class': 'inv-sum' });
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-primary', type: 'submit' }, 'Save');
    var assetBox = h('div'), priceBox = h('div', { 'class': 'form-grid' }), ownedBox = h('label', { 'class': 'check' }, owned, 'I already owned this (don\'t take the money from the account)');
    var qtyLabel = h('span', { 'class': 'field-label' }), qtyHint = h('div', { 'class': 'row' });
    var askedFx = false, price0 = editing ? price.value : null, ccy0 = st.ccy;

    /** The asset being traded: {key, coin} or null while nothing valid is chosen. */
    function asset() {
      if (fixed) return { key: x.ticker, kind: assetKind(x.ticker) };
      if (st.side === 'sell' && !editing) return heldPick.value ? { key: heldPick.value, kind: assetKind(heldPick.value) } : null;
      if (st.kind === 'crypto') { var c = coin.get(); return c ? { key: 'C:' + c.symbol, kind: 'crypto', coin: c } : null; }
      var s = ticker.value.trim();
      return s ? { key: KINDS[st.kind].prefix + (st.kind === 'other' ? s : s.toUpperCase()), kind: st.kind } : null;
    }
    function kindNow() { var a = fixed || (st.side === 'sell' && !editing) ? asset() : null; return a ? a.kind : st.kind; }
    function numbers() {
      var k = kindNow(), units = numVal(qty.value) * (k === 'idx' ? 100 : 1), v = numVal(price.value);
      var usd = st.ccy === 'USD' && base !== 'USD', rate = usd ? numVal(fx.value) : 1;
      // Untouched while editing: keep the exact stored price (the box shows at most 8 decimals).
      if (price0 !== null && st.mode === 'price' && st.ccy === ccy0 && price.value === price0) v = x.usd_price > 0 && usd ? x.usd_price : x.price;
      var each = st.mode === 'total' ? (units > 0 ? v / units : 0) : v; // per unit, in the chosen currency
      return { units: units, each: each, usd: usd, rate: rate, gross: units * each * rate, fees: numVal(fees.value) };
    }
    function calc() {
      var n = numbers();
      summary.textContent = n.gross > 0 ? (st.side === 'buy' ? 'Total cost ' + money(n.gross + n.fees) : 'You receive ' + money(n.gross - n.fees)) +
        (st.mode === 'total' ? ' · ' + unitMoney(n.each, n.usd ? 'USD' : base) + ' each' : '') : '';
    }
    function needFx() {
      if (askedFx || numVal(fx.value) > 0) return;
      askedFx = true;
      call('fxRate').then(function (r) { if (r.rate > 0 && !numVal(fx.value)) { fx.value = numShow(r.rate, 4); calc(); } }).catch(function () { /* can be typed */ });
    }
    function draw() {
      var k = kindNow(), K = KINDS[k];
      clear(assetBox);
      if (fixed) assetBox.appendChild(h('div', { 'class': 'inv-fixed' }, assetAvatar(xr), h('strong', null, xr.name || xr.symbol)));
      else if (st.side === 'sell' && !editing) assetBox.appendChild(field('What did you sell?', heldPick));
      else {
        var types = h('div', { 'class': 'acc-types', role: 'radiogroup', 'aria-label': 'Kind of investment' });
        KIND_ORDER.forEach(function (key) {
          types.appendChild(h('button', { type: 'button', role: 'radio', 'aria-checked': String(st.kind === key), onclick: function () {
            if (st.kind === key) return;
            st.kind = key; st.ccy = defCcy(); st.mode = 'price'; draw();
          } }, h('span', { 'aria-hidden': 'true' }, KINDS[key].emoji), KINDS[key].short));
        });
        assetBox.appendChild(h('div', { 'class': 'stack' }, types, k === 'crypto' ? coin.el : field(k === 'other' ? 'Name' : 'Ticker', ticker)));
        ticker.placeholder = K.ph;
        ticker.setAttribute('autocapitalize', k === 'other' ? 'sentences' : 'characters');
      }
      qtyLabel.textContent = k === 'idx' ? 'Lots (1 lot = 100 shares)' : k === 'us' ? 'Number of shares' : k === 'crypto' ? 'Amount of coins' : 'Quantity (units, grams…)';
      clear(qtyHint);
      var a = asset(), own = st.side === 'sell' && !editing && a ? held.filter(function (r) { return r.ticker === a.key; })[0] : null;
      if (own) {
        qtyHint.appendChild(h('span', { 'class': 'hint' }, 'You own ' + qtyText(own.kind, own.shares, own.symbol)));
        qtyHint.appendChild(h('button', { 'class': 'link-btn', type: 'button', onclick: function () { qty.value = numShow(own.lots, 8); calc(); } }, 'Sell all'));
      }
      clear(priceBox);
      var usd = st.ccy === 'USD' && base !== 'USD';
      if (k !== 'idx') {
        var pills = h('div', { 'class': 'full row' });
        pills.appendChild(seg([['price', 'Price each'], ['total', 'Total amount']], st.mode, function (v) { st.mode = v; price.value = ''; draw(); price.focus(); }));
        if ((k === 'us' || k === 'crypto') && base !== 'USD') pills.appendChild(seg([[base, base], ['USD', 'USD']], usd ? 'USD' : base, function (v) { st.ccy = v; price.value = ''; draw(); price.focus(); }));
        priceBox.appendChild(pills);
      }
      priceBox.appendChild(field((st.mode === 'total' ? 'Total amount without fees' : 'Price per ' + (k === 'idx' ? 'share' : K.unit)) + (k === 'us' || k === 'crypto' ? ' in ' + (usd ? 'USD' : base) : ''), price));
      if (usd) { priceBox.appendChild(field(base + ' for 1 USD', fx)); needFx(); }
      ownedBox.classList.toggle('hidden', st.side !== 'buy');
      calc();
    }
    [qty, price, fx, fees].forEach(function (i) { i.addEventListener('input', calc); });
    heldPick.addEventListener('change', function () { st.mode = 'price'; st.ccy = base !== 'USD' && assetKind(heldPick.value) === 'us' ? 'USD' : base; draw(); });
    ticker.addEventListener('input', function () {
      if (st.kind === 'other') return;
      var p = ticker.selectionStart; ticker.value = ticker.value.toUpperCase(); try { ticker.setSelectionRange(p, p); } catch (e) { /* ignore */ }
    });

    function submit() {
      err.textContent = '';
      var a = asset(), n = numbers();
      if (!a) { err.textContent = st.kind === 'crypto' ? 'Pick the coin from the list.' : 'Fill in what you ' + (st.side === 'buy' ? 'bought' : 'sold') + '.'; return; }
      if (!(n.units > 0)) { err.textContent = 'Fill in how much you ' + (st.side === 'buy' ? 'bought' : 'sold') + '.'; return; }
      if (!(n.each > 0)) { err.textContent = 'Fill in the ' + (st.mode === 'total' ? 'total amount.' : 'price.'); return; }
      if (n.usd && !(n.rate > 0)) { err.textContent = 'Fill in how many ' + base + ' one dollar was.'; return; }
      var t = { id: x.id, side: st.side, account_id: account.value, date: date.value, ticker: a.key, lots: numRaw(qty.value), fees: numRaw(fees.value), note: note.value, no_cash: st.side === 'buy' && owned.checked };
      if (n.usd) { t.usd_price = n.each; t.fx = n.rate; } else t.price = n.each;
      if (a.coin) t.coin = { id: a.coin.id, name: a.coin.name };
      busy(btn, call('tradeSave', { trade: t })).then(function () {
        Persist.set('fin.lastKind', a.kind);
        m.close();
        toast(st.side === 'buy' ? 'Buy saved' : 'Sale saved');
        refreshAll();
        var was = rows.filter(function (r) { return r.ticker === a.key; })[0];
        if (st.side === 'buy' && a.kind !== 'other' && !(was && was.price != null)) (S.pricing || Promise.resolve()).then(function () { updatePrices(true); });
      }).catch(function (y) { err.textContent = y.message; });
    }
    var m = openModal(editing ? 'Edit ' + (x.side === 'buy' ? 'buy' : 'sale') : fixed ? (x.side === 'buy' ? 'Buy more' : 'Sell') : 'Buy or sell', h('form', { 'class': 'stack', onsubmit: function (e) { e.preventDefault(); submit(); } },
      editing || fixed || !held.length ? null : seg([['buy', 'Buy'], ['sell', 'Sell']], st.side, function (v) { st.side = v; st.mode = 'price'; price.value = ''; st.ccy = v === 'sell' && base !== 'USD' && kindNow() === 'us' ? 'USD' : defCcy(); draw(); }),
      assetBox,
      h('label', { 'class': 'field' }, qtyLabel, qty), qtyHint,
      priceBox,
      h('div', { 'class': 'form-grid' }, field('Fees in ' + base, fees), field('Date', date), field('Account', account), field('Note', note)),
      ownedBox, summary, err,
      h('div', { 'class': 'actions' },
        editing ? h('button', { 'class': 'btn btn-danger left', type: 'button', onclick: function () {
          confirmDialog('Delete this ' + (x.side === 'buy' ? 'buy' : 'sale') + '?', assetSymbol(x.ticker) + ', ' + fmtDate(x.date) + '. This can\'t be undone.', 'Delete').then(function (ok) {
            if (ok) call('tradeDelete', { id: x.id }).then(function () { m.close(); refreshAll(); }).catch(function (y) { err.textContent = y.message; });
          });
        } }, 'Delete') : null,
        h('button', { 'class': 'btn', type: 'button', onclick: function () { m.close(); } }, 'Cancel'), btn)));
    if (kindNow() === 'us' && !fixed && st.side === 'sell') st.ccy = base !== 'USD' ? 'USD' : base;
    draw();
  }
  function openDivForm(x, d) {
    var editing = !!(x && x.id);
    var rows = holdingRows(d);
    x = Object.assign({ date: S.boot.today, ticker: '', net_amount: '', account_id: (brokerOptions(d)[0] || [''])[0], note: '' }, x || {});
    var date = input({ type: 'date', value: x.date });
    var ticker = select(rows.slice().sort(function (a, b) { return b.open - a.open; }).map(function (r) { return [r.ticker, r.name ? r.name + ' (' + r.symbol + ')' : r.symbol]; }), x.ticker);
    var amount = numField(input({ inputmode: 'decimal', value: String(x.net_amount), placeholder: 'Amount received after tax', 'data-autofocus': true }));
    var account = select(brokerOptions(d, x.account_id), x.account_id);
    var note = input({ value: x.note, maxlength: 500 });
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-primary', type: 'submit' }, 'Save');
    var m = openModal(editing ? 'Edit dividend' : 'Add dividend', h('form', { 'class': 'stack', onsubmit: function (e) {
      e.preventDefault();
      busy(btn, call('divSave', { dividend: { id: x.id, date: date.value, ticker: ticker.value, net_amount: numRaw(amount.value), account_id: account.value, note: note.value } }))
        .then(function () { m.close(); toast('Dividend saved'); refreshAll(); }).catch(function (y) { err.textContent = y.message; });
    } },
      h('div', { 'class': 'form-grid' }, field('From', ticker), field('Date', date), field('Amount received', amount), field('Account', account), h('div', { 'class': 'full' }, field('Note', note))),
      err, h('div', { 'class': 'actions' },
        editing ? h('button', { 'class': 'btn btn-danger left', type: 'button', onclick: function () {
          call('divDelete', { id: x.id }).then(function () { m.close(); refreshAll(); }).catch(function (y) { err.textContent = y.message; });
        } }, 'Delete') : null,
        h('button', { 'class': 'btn', type: 'button', onclick: function () { m.close(); } }, 'Cancel'), btn)));
  }
  function openPriceForm(r) {
    var price = numField(input({ inputmode: 'decimal', value: r.price == null ? '' : String(r.price), 'data-autofocus': true }), { decimals: 8 });
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-primary', type: 'submit' }, 'Save');
    var m = openModal('Price of ' + (r.name || r.symbol), h('form', { 'class': 'stack', onsubmit: function (e) {
      e.preventDefault();
      busy(btn, call('priceSave', { ticker: r.ticker, price: numRaw(price.value) })).then(function () { m.close(); refreshAll(); }).catch(function (y) { err.textContent = y.message; });
    } }, h('p', { 'class': 'muted small' }, r.kind === 'other' ? 'This has no automatic price. Update it whenever you want a fresh value.' : 'The next automatic update replaces this price if it finds one.'),
      field('Price per ' + KINDS[r.kind].unit + ' in ' + settings().currency, price), err, h('div', { 'class': 'actions' }, h('button', { 'class': 'btn', type: 'button', onclick: function () { m.close(); } }, 'Cancel'), btn)));
  }

  // ---------- review queue ----------
  function renderReview(el, alive) {
    return withCache('review', LOADERS.review, el, alive, function (res) {
      var st = res[0], items = res[1];
      if (!st.isOwner) {
        clear(el).appendChild(h('div', { 'class': 'card' }, h('h2', null, 'Email import'), h('p', { 'class': 'muted', style: 'margin-top:8px' }, st.message)));
        return;
      }
      {
        clear(el);
        el.appendChild(h('p', { 'class': 'muted' }, 'Email import is ' + (st.enabled ? 'ON' : 'OFF') + '. Imported items wait here and are never added to your totals until you save them.' +
          (st.parsersReady ? '' : ' (Email parsers are not configured yet, so nothing is imported.)')));
        var c = card('Needs review', items.length + ' item' + (items.length === 1 ? '' : 's'), 'span-12');
        var list = h('div', { 'class': 'list' });
        items.forEach(function (r) {
          list.appendChild(h('div', { 'class': 'list-item' },
            h('div', null, h('div', { 'class': 'title' }, (r.parsed_merchant || 'Unknown merchant') + ' · ' + money(r.parsed_amount)),
              h('div', { 'class': 'meta' }, fmtDate(r.parsed_date) + ' · from ' + r.sender + (r.suggested_category ? ' · ' + r.suggested_category : ''))),
            h('div', { 'class': 'row' },
              h('button', { 'class': 'btn btn-sm btn-primary', type: 'button', onclick: function () {
                openTxForm({ type: r.parsed_type || 'expense', amount: r.parsed_amount, date: r.parsed_date, merchant: r.parsed_merchant, category: r.suggested_category, account_id: r.suggested_account },
                  { reviewId: r.id, title: 'Review imported item', source: 'manual' });
              } }, 'Review & save'),
              h('button', { 'class': 'btn btn-sm', type: 'button', onclick: function (e) {
                busy(e.target, call('reviewDismiss', { id: r.id })).then(function () { toast('Dismissed'); refreshAll(); }).catch(function (x) { toast(x.message); });
              } }, 'Dismiss'))));
        });
        if (!items.length) list.appendChild(empty('Nothing to review.'));
        c.appendChild(list);
        el.appendChild(c);
      }
    });
  }

  // ---------- settings ----------
  function renderSettings(el, alive) {
    return withCache('settings', LOADERS.settings, el, alive, function (res) {
      if (!alive()) return;
      var st = res[0], rules = res[1];
      clear(el);
      var grid = h('div', { 'class': 'grid' });
      grid.appendChild(prefsCard());
      grid.appendChild(securityCard());
      if (EMAIL_IMPORT) grid.appendChild(emailCard(st));
      grid.appendChild(exportCard());
      grid.appendChild(importCard());
      grid.appendChild(categoriesCard());
      grid.appendChild(h('div', { 'class': 'card span-12' }, h('h2', null, 'Privacy'),
        h('p', { 'class': 'muted small', style: 'margin-top:8px' }, 'Your data is stored in a Google Sheet that only this profile reads through the app. The PIN separates the two profiles inside the app, but the Google account that owns the app can open both spreadsheets directly.')));
      el.appendChild(grid);
      if (S.settingsFocus) {
        var want = S.settingsFocus;
        S.settingsFocus = null;
        var hit = Array.prototype.filter.call(grid.querySelectorAll('.card-head h2'), function (x) { return x.textContent.indexOf(want) === 0; })[0];
        if (hit) setTimeout(function () { hit.closest('.card').scrollIntoView({ block: 'start' }); }, 30);
      }
    });
  }
  function prefsCard() {
    var s = settings();
    var theme = select([['system', 'Match device'], ['light', 'Light'], ['dark', 'Dark']], s.theme);
    var currency = input({ value: s.currency, maxlength: 3, autocapitalize: 'characters' });
    var locale = input({ value: s.locale, maxlength: 10 });
    var decimals = select([['', 'Currency default'], ['0', '0'], ['1', '1'], ['2', '2']], s.decimals);
    var warn = input({ type: 'number', min: 1, max: 100, value: s.budget_warn_pct });
    var fees = h('input', { type: 'checkbox', checked: s.avg_includes_fees !== 'false' });
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-primary', type: 'submit' }, 'Save preferences');
    var c = card('Preferences', null, 'span-6');
    c.appendChild(h('form', { 'class': 'stack', onsubmit: function (e) {
      e.preventDefault();
      err.textContent = '';
      busy(btn, call('settingsSave', { settings: { theme: theme.value, currency: currency.value.toUpperCase(), locale: locale.value, decimals: decimals.value,
        budget_warn_pct: warn.value, avg_includes_fees: fees.checked ? 'true' : 'false' } })).then(function (ns) {
        S.boot.settings = ns; fmtCache = {}; applyTheme(ns.theme); toast('Preferences saved');
        invalidateCache(); cachePut('bootstrap', S.boot); setTimeout(prefetch, 600); // e.g. fee mode changes investment numbers
      }).catch(function (x) { err.textContent = x.message; });
    } },
      h('div', { 'class': 'form-grid' }, field('Theme', theme), field('Currency (ISO code)', currency), field('Number format locale', locale, h('span', { 'class': 'hint' }, 'id-ID shows Rp 1.234.567')),
        field('Decimals', decimals), field('Default budget warning %', warn)),
      h('label', { 'class': 'check' }, fees, 'Include buy fees in average price (Stockbit-style)'),
      err, h('div', { 'class': 'actions' }, btn)));
    return c;
  }
  function securityCard() {
    var cur = pinInput({ 'aria-label': 'Current PIN', autocomplete: 'current-password' });
    var p1 = pinInput({ 'aria-label': 'New PIN', autocomplete: 'new-password' });
    var p2 = pinInput({ 'aria-label': 'Confirm new PIN', autocomplete: 'new-password' });
    [cur, p1, p2].forEach(function (x) { x.classList.remove('pin-input'); });
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-primary', type: 'submit' }, 'Change PIN');
    var c = card('Security', S.boot.profile.name, 'span-6');
    c.appendChild(h('form', { 'class': 'stack', onsubmit: function (e) {
      e.preventDefault();
      err.textContent = '';
      if (!/^\d{6}$/.test(p1.value)) { err.textContent = 'New PIN must be exactly 6 digits.'; return; }
      if (p1.value !== p2.value) { err.textContent = 'The new PINs do not match.'; return; }
      busy(btn, call('changePin', { current: cur.value, next: p1.value })).then(function (res) {
        TokenStore.set(res.token);
        cur.value = p1.value = p2.value = '';
        Bio.forget(S.boot.profile.id);
        toast('PIN changed. Other devices were signed out.');
      }).catch(function (x) { err.textContent = x.message; cur.value = ''; });
    } },
      h('div', { 'class': 'form-grid' }, h('div', { 'class': 'full' }, field('Current PIN', cur)), field('New PIN', p1), field('Confirm new PIN', p2)),
      err, h('div', { 'class': 'actions' }, h('button', { 'class': 'btn left', type: 'button', onclick: function () { lock('Signed out.'); } }, 'Sign out'), btn)));
    c.appendChild(bioSection());
    c.appendChild(h('p', { 'class': 'hint', style: 'margin-top:10px' }, 'Sessions end after 30 minutes of inactivity or 6 hours in total. ' + (TokenStore.persistent ? 'Refreshing this tab keeps you signed in.' : 'This browser blocks session storage here, so a refresh signs you out.')));
    return c;
  }
  function bioSection() {
    var box = h('div', { 'class': 'bio-sec' });
    var prof = S.boot.profile;
    function draw() {
      clear(box);
      box.appendChild(h('h3', null, 'Face ID or fingerprint'));
      if (!Bio.supported()) {
        box.appendChild(h('p', { 'class': 'hint' }, 'Available in the installed phone app (the GitHub Pages link), not on this page.'));
        return;
      }
      if (Bio.has(prof.id)) {
        var off = h('button', { 'class': 'btn', type: 'button', onclick: function () {
          var dev = Bio.device(prof.id);
          busy(off, call('bioRemove', { device: dev }).catch(function () { /* still forget it here */ })).then(function () {
            Bio.forget(prof.id); toast('Face ID / fingerprint turned off on this phone'); draw();
          });
        } }, 'Turn off');
        box.appendChild(h('div', { 'class': 'spread' }, h('p', { 'class': 'small', style: 'margin:0' }, h('span', { 'class': 'chip-on' }, 'On'), ' for ' + prof.name + ' on this phone.'), off));
        return;
      }
      var pin = pinInput({ 'aria-label': 'Your PIN', autocomplete: 'current-password' });
      pin.classList.remove('pin-input');
      var err = errBox();
      var on = h('button', { 'class': 'btn btn-primary', type: 'submit' }, 'Turn on');
      box.appendChild(h('p', { 'class': 'hint' }, 'Unlock ' + prof.name + ' on this phone with Face ID or a fingerprint. Your PIN still works. Changing the PIN turns this off.'));
      box.appendChild(h('form', { 'class': 'bio-form', onsubmit: function (e) {
        e.preventDefault();
        err.textContent = '';
        if (!/^\d{6}$/.test(pin.value)) { err.textContent = 'Enter your 6-digit PIN first.'; return; }
        busy(on, Bio.enroll(prof, pin.value)).then(function () { toast('Face ID / fingerprint is on for this phone'); draw(); })
          .catch(function (x) { err.textContent = x.message; pin.value = ''; });
      } }, field('Confirm with your PIN', pin), on, err));
    }
    draw();
    return box;
  }
  function emailCard(st) {
    var c = card('Email import', 'Off by default', 'span-6');
    if (!st.isOwner) { c.appendChild(h('p', { 'class': 'muted' }, st.message)); return c; }
    var toggle = h('input', { type: 'checkbox', role: 'switch', checked: st.enabled });
    var status = h('p', { 'class': 'small muted' });
    function showStatus(s) {
      status.textContent = (s.enabled ? 'ON: a daily job runs around 06:00 WITA. ' : 'OFF: nothing reads Gmail. ') +
        'Trigger ' + (s.triggerInstalled ? 'installed' : 'not installed') + '. ' +
        (s.parsersReady ? '' : 'Email parsers are not written yet, so the daily job exits before reading any mail. ') +
        (s.lastRun ? 'Last run: ' + s.lastRun + '.' : '');
    }
    showStatus(st);
    toggle.addEventListener('change', function () {
      toggle.disabled = true;
      call('emailSetEnabled', { enabled: toggle.checked }).then(function (s) {
        delete Cache.data.settings; delete Cache.data.review; toggle.checked = s.enabled; showStatus(s); toast('Email import ' + (s.enabled ? 'enabled' : 'disabled')); })
        .catch(function (x) { toggle.checked = !toggle.checked; toast(x.message); })
        .then(function () { toggle.disabled = false; });
    });
    var allow = h('textarea', { 'class': 'input', style: 'min-height:90px', placeholder: 'One per line, e.g. alerts@yourbank.co.id or @stockbit.com' });
    allow.value = (st.allowlist || []).join('\n');
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-sm', type: 'button', onclick: function () {
      err.textContent = '';
      busy(btn, call('emailSetAllowlist', { list: allow.value.split(/\n+/) })).then(function (s) {
        delete Cache.data.settings; allow.value = s.allowlist.join('\n'); toast('Sender allowlist saved'); })
        .catch(function (x) { err.textContent = x.message; });
    } }, 'Save senders');
    c.appendChild(h('label', { 'class': 'switch' }, toggle, 'Import from my Gmail'));
    c.appendChild(status);
    c.appendChild(field('Allowed senders (only these are searched)', allow));
    c.appendChild(err);
    c.appendChild(h('div', { 'class': 'actions' }, btn));
    return c;
  }
  function exportCard() {
    var c = card('Export CSV', 'This profile only', 'span-6');
    var row = h('div', { 'class': 'row' });
    [['transactions', 'Transactions'], ['accounts', 'Accounts'], ['trades', 'Trades'], ['dividends', 'Dividends'], ['holdings', 'Holdings']].forEach(function (k) {
      var b = h('button', { 'class': 'btn btn-sm', type: 'button', onclick: function () { exportCsv(k[0], b); } }, k[1]);
      row.appendChild(b);
    });
    c.appendChild(row);
    return c;
  }
  function exportCsv(kind, btn) {
    busy(btn, call('exportCsv', { kind: kind })).then(function (res) {
      var url = null;
      try { url = URL.createObjectURL(new Blob([res.csv], { type: 'text/csv;charset=utf-8' })); } catch (e) { url = null; }
      var ta = h('textarea', { 'class': 'input', readonly: true });
      ta.value = res.csv.replace(/^﻿/, '');
      openModal('Export ready', h('div', { 'class': 'stack' },
        url ? h('a', { 'class': 'btn btn-primary', href: url, download: res.filename, target: '_self' }, 'Download ' + res.filename) : null,
        h('details', null, h('summary', { 'class': 'muted small' }, 'Download blocked? Copy the CSV text instead'), ta)),
        { onClose: function () { if (url) URL.revokeObjectURL(url); } });
    }).catch(function (e) { toast(e.message); });
  }
  // ---------- import past records from a Google Sheet ----------
  function importCard() {
    var c = card('Import from Google Sheet', 'One-time, for past records', 'span-6');
    c.appendChild(h('p', { 'class': 'hint' }, 'Upload a sheet where you tracked your money by hand (download it as CSV), or paste its rows. They are saved as past records without an account, so they show in your monthly totals, categories and budgets but do not change any balance.'));
    c.appendChild(h('div', { 'class': 'row', style: 'margin-top:10px' }, h('button', { 'class': 'btn btn-sm', type: 'button', onclick: openImport }, 'Import rows')));
    return c;
  }
  var IMPORT_ISSUES = { no_date: 'No date', bad_date: 'Date not understood', no_amount: 'No amount', bad_amount: 'Amount not understood',
    two_amounts: 'Has both money in and money out', no_category: 'No category' };
  var IMPORT_WARNINGS = { small_amount: 'Very small amount, check it is not a typo', date_order: 'Check the day and month' };
  function openImport() {
    var ta = h('textarea', { 'class': 'input', rows: 8, maxlength: 90000,
      placeholder: 'In Google Sheets, select the rows (include the header row with TANGGAL, DESKRIPSI, KATEGORI, UANG MASUK, UANG KELUAR), copy, and paste here. A whole tab works too.' });
    var err = errBox();
    var btn = h('button', { 'class': 'btn', type: 'submit' }, 'Read pasted rows');
    var file = h('input', { type: 'file', accept: '.csv,text/csv', 'class': 'hidden' });
    var fileBtn = h('button', { 'class': 'btn btn-primary', type: 'button', onclick: function () { file.click(); } }, 'Choose CSV file');
    file.addEventListener('change', function () {
      var f = file.files && file.files[0];
      file.value = '';
      if (!f) return;
      err.textContent = '';
      if (f.size > 2000000) { err.textContent = 'That file is too big. Download only the Monthly Budget tab as CSV.'; return; }
      var rd = new FileReader();
      rd.onload = function () {
        // drop empty rows (",,,,,") that Sheets adds below the data
        var csv = String(rd.result || '').split('\n').filter(function (l) { return /[^,\s]/.test(l); }).join('\n');
        busy(fileBtn, call('importPreview', { csv: csv })).then(function (p) { m.close(); openImportPreview(p); }).catch(function (x) { err.textContent = x.message; });
      };
      rd.onerror = function () { err.textContent = 'Could not read that file.'; };
      rd.readAsText(f);
    });
    var m = openModal('Import from Google Sheet', h('form', { 'class': 'stack', onsubmit: function (e) {
      e.preventDefault();
      if (!ta.value.trim()) { err.textContent = 'Paste the rows first.'; return; }
      busy(btn, call('importPreview', { text: ta.value })).then(function (p) { m.close(); openImportPreview(p); }).catch(function (x) { err.textContent = x.message; });
    } },
      h('p', { 'class': 'muted small' }, 'Nothing is saved yet. Next you will match the categories and check every row.'),
      h('div', { 'class': 'imp-sec' }, h('h3', null, 'Upload a CSV file (recommended)'),
        h('p', { 'class': 'hint' }, 'In Google Sheets, open the tab, then File → Download → Comma-separated values (.csv). Choose that file here.'),
        h('div', { 'class': 'row', style: 'margin-top:8px' }, fileBtn), file),
      h('details', null, h('summary', { 'class': 'muted small' }, 'Or paste the rows instead'), h('div', { 'class': 'stack', style: 'margin-top:8px' }, ta)),
      err, h('div', { 'class': 'actions' }, h('button', { 'class': 'btn', type: 'button', onclick: function () { m.close(); } }, 'Cancel'), btn)));
  }
  function openImportPreview(p) {
    var cats = S.boot.categories;
    var rows = p.rows.map(function (r) {
      return { src: r, on: !r.already, date: r.date, amount: r.amount == null ? '' : String(r.amount), type: r.type, cat: '' };
    });
    var map = {};
    p.categories.forEach(function (c) { map[c.sheet.toUpperCase()] = c.suggest; });
    var savingsRows = rows.filter(function (r) { return r.src.savings; });
    var err = errBox();
    var saveBtn = h('button', { 'class': 'btn btn-primary', type: 'button', onclick: save }, 'Import');
    var onlyCheck = false;
    var summary = h('p', { 'class': 'small' });

    function catOptions(kind, current) {
      var list = cats.filter(function (c) { return c.kind === kind && !c.archived; }).map(function (c) { return c.name; });
      p.categories.forEach(function (c) { var n = map[c.sheet.toUpperCase()]; if (c.kind === kind && n && list.indexOf(n) < 0) list.push(n); });
      if (current && list.indexOf(current) < 0) list.push(current);
      return [['', 'Choose a category']].concat(list.sort().map(function (n) { return [n, n]; }));
    }
    function rowCat(r) { return r.cat || map[(r.src.sheetCategory || '').toUpperCase()] || ''; }
    function amountOf(r) { var n = Number(String(r.amount).replace(/[^0-9.]/g, '')); return n > 0 ? n : 0; }
    function problems(r) {
      var out = [];
      if (!r.date) out.push(r.src.issues.indexOf('bad_date') >= 0 ? 'Date not understood (“' + r.src.dateRaw + '”)' : 'No date');
      if (!amountOf(r)) out.push(r.src.issues.indexOf('two_amounts') >= 0 ? IMPORT_ISSUES.two_amounts : 'No amount');
      if (!r.src.savings && !rowCat(r)) out.push('No category');
      return out;
    }

    // categories
    var mapBox = h('div', { 'class': 'imp-map' });
    p.categories.forEach(function (c) {
      var kind = c.kind;
      var opts = [[c.suggest, c.exists ? c.suggest : c.suggest + ' (new)']].concat(cats.filter(function (x) { return x.kind === kind && !x.archived && x.name !== c.suggest; }).map(function (x) { return [x.name, x.name]; }));
      var sel = select(opts, c.suggest);
      sel.addEventListener('change', function () { map[c.sheet.toUpperCase()] = sel.value; draw(); });
      mapBox.appendChild(h('div', null, h('div', { 'class': 'title' }, c.sheet), h('div', { 'class': 'hint' }, c.count + ' row' + (c.count === 1 ? '' : 's') + ' · ' + (kind === 'income' ? 'income' : 'expense'))));
      mapBox.appendChild(sel);
    });

    // savings
    var savAcc = null, savName = null;
    var savBox = null;
    if (savingsRows.length) {
      var total = savingsRows.reduce(function (s, r) { return s + amountOf(r); }, 0);
      savAcc = select([['', 'New account']].concat(p.accounts.map(function (a) { return [a.id, a.name]; })), '');
      savName = input({ value: 'Pocket', maxlength: 60, placeholder: 'Account name' });
      savAcc.addEventListener('change', function () { savName.classList.toggle('hidden', !!savAcc.value); });
      savBox = h('div', { 'class': 'imp-sec' }, h('h3', null, 'Savings'),
        h('p', { 'class': 'hint' }, savingsRows.length + ' row' + (savingsRows.length === 1 ? '' : 's') + ' (' + money(total) + ') put money aside in savings. They are not counted as spending: they are added to a savings account instead.'),
        h('div', { 'class': 'form-grid' }, field('Savings account', savAcc), field('Name', savName)));
    }

    var listBox = h('div', { 'class': 'imp-rows' });
    var filterBtn = h('button', { 'class': 'chip', type: 'button', 'aria-pressed': 'false', onclick: function () {
      onlyCheck = !onlyCheck; filterBtn.setAttribute('aria-pressed', String(onlyCheck)); draw();
    } }, 'Only rows to check');

    function rowEl(r) {
      var probs = problems(r), warns = r.src.warnings.map(function (w) { return IMPORT_WARNINGS[w]; });
      var box = h('div', { 'class': 'imp-row' + (r.on ? '' : ' off') });
      var cb = h('input', { type: 'checkbox', checked: r.on, 'aria-label': 'Include this row' });
      cb.addEventListener('change', function () { r.on = cb.checked; draw(); });
      var date = input({ type: 'date', value: r.date, 'aria-label': 'Date' });
      date.addEventListener('change', function () { r.date = date.value; draw(); });
      var amt = numField(input({ inputmode: 'numeric', value: r.amount, 'aria-label': 'Amount' }), { decimals: 0 });
      amt.addEventListener('change', function () { r.amount = amt.value.replace(/[^0-9]/g, ''); draw(); });
      var right;
      if (r.src.savings) right = h('span', { 'class': 'badge' }, 'Savings');
      else {
        var typeSel = select([['expense', 'Money out'], ['income', 'Money in']], r.type, { 'aria-label': 'In or out' });
        typeSel.addEventListener('change', function () { r.type = typeSel.value; draw(); });
        var catSel = select(catOptions(r.type, rowCat(r)), rowCat(r), { 'aria-label': 'Category' });
        catSel.addEventListener('change', function () { r.cat = catSel.value; draw(); });
        right = h('div', { 'class': 'stack', style: 'gap:4px' }, typeSel, catSel);
      }
      box.appendChild(cb);
      box.appendChild(date);
      box.appendChild(h('div', { 'class': 'imp-desc' }, h('div', { 'class': 't' }, r.src.merchant || '(no description)'),
        h('div', { 'class': 'hint' }, (r.src.sheetCategory || 'no category') + ' · sheet line ' + r.src.line)));
      box.appendChild(amt);
      box.appendChild(right);
      if (r.src.already) box.appendChild(h('div', { 'class': 'imp-msg' }, 'Already imported. It will be skipped.'));
      else if (r.on && probs.length) box.appendChild(h('div', { 'class': 'imp-msg bad' }, probs.join(' · ') + '. Fix it or untick the row.'));
      else if (r.on && warns.length) box.appendChild(h('div', { 'class': 'imp-msg warn' }, warns.join(' · ')));
      else if (r.on && r.src.maybeDup) box.appendChild(h('div', { 'class': 'imp-msg warn' }, 'Something with the same date and amount is already in the app.'));
      return box;
    }
    function draw() {
      clear(listBox);
      var nOn = 0, nBad = 0, nCheck = 0;
      rows.forEach(function (r) {
        var bad = r.on && !r.src.already && problems(r).length;
        var check = bad || (r.on && !r.src.already && (r.src.warnings.length || r.src.maybeDup));
        if (r.on && !r.src.already) nOn++;
        if (bad) nBad++;
        if (check) nCheck++;
        if (!onlyCheck || check) listBox.appendChild(rowEl(r));
      });
      if (!listBox.firstChild) listBox.appendChild(empty('Nothing to check.'));
      var already = rows.filter(function (r) { return r.src.already; }).length;
      summary.textContent = rows.length + ' rows found · ' + nOn + ' to import' + (nBad ? ' · ' + nBad + ' need fixing' : '') +
        (nCheck - nBad > 0 ? ' · ' + (nCheck - nBad) + ' to double-check' : '') + (already ? ' · ' + already + ' already imported' : '');
      saveBtn.textContent = nOn ? 'Import ' + nOn + ' row' + (nOn === 1 ? '' : 's') : 'Import';
      saveBtn.disabled = !nOn || nBad > 0;
    }
    function save() {
      err.textContent = '';
      var chosen = rows.filter(function (r) { return r.on && !r.src.already; });
      if (chosen.some(function (r) { return problems(r).length; })) { err.textContent = 'Fix or untick the rows marked in red first.'; return; }
      var used = {};
      var out = chosen.map(function (r) {
        var cat = r.src.savings ? '' : rowCat(r);
        if (cat) used[cat] = r.type;
        return { ref: r.src.ref, date: r.date, type: r.type, amount: amountOf(r), merchant: r.src.merchant, category: cat, savings: r.src.savings };
      });
      var have = {};
      cats.forEach(function (c) { have[c.name] = true; });
      var newCategories = Object.keys(used).filter(function (n) { return !have[n]; }).map(function (n) { return { name: n, kind: used[n] }; });
      var savings = savAcc ? (savAcc.value ? { accountId: savAcc.value } : { newName: savName.value }) : {};
      busy(saveBtn, call('importSave', { rows: out, newCategories: newCategories, savings: savings })).then(function (res) {
        m.close();
        toast('Imported ' + res.imported + ' past record' + (res.imported === 1 ? '' : 's') + (res.savings ? ' and ' + res.savings + ' savings' : '') + (res.skipped ? ' (' + res.skipped + ' skipped)' : ''));
        refreshAll();
      }).catch(function (x) { err.textContent = x.message; });
    }

    var m = openModal('Check and import', h('div', { 'class': 'stack' },
      h('p', { 'class': 'muted small' }, 'These rows will be saved as past records with no account: they count in monthly totals, categories and budgets, but do not change any account balance.'),
      p.categories.length ? h('div', { 'class': 'imp-sec' }, h('h3', null, 'Categories'),
        h('p', { 'class': 'hint' }, 'Each category from your sheet becomes this category in the app.'), mapBox) : null,
      savBox,
      h('div', { 'class': 'imp-sec' }, h('div', { 'class': 'row', style: 'justify-content:space-between' }, h('h3', null, 'Rows'), filterBtn), summary, listBox),
      err,
      h('div', { 'class': 'actions' }, h('button', { 'class': 'btn', type: 'button', onclick: function () { m.close(); } }, 'Cancel'), saveBtn)), { cls: 'wide' });
    draw();
  }
  function categoriesCard() {
    var c = card('Categories', null, 'span-6');
    var list = h('div', { 'class': 'list', style: 'max-height:340px;overflow:auto' });
    S.boot.categories.slice().sort(function (a, b) { return a.kind === b.kind ? (a.name < b.name ? -1 : 1) : (a.kind < b.kind ? -1 : 1); }).forEach(function (cat) {
      list.appendChild(h('div', { 'class': 'list-item' },
        h('div', null, h('span', { 'class': 'title' + (cat.archived ? ' muted' : '') }, cat.name), ' ', h('span', { 'class': 'badge' }, cat.kind), cat.archived ? h('span', { 'class': 'badge', style: 'margin-left:4px' }, 'archived') : null),
        h('button', { 'class': 'btn btn-sm btn-ghost', type: 'button', onclick: function (e) {
          busy(e.target, call('catSave', { category: { name: cat.name, kind: cat.kind, archived: !cat.archived } })).then(function () { refreshAll(); }).catch(function (x) { toast(x.message); });
        } }, cat.archived ? 'Restore' : 'Archive')));
    });
    var name = input({ maxlength: 40, placeholder: 'New category' });
    var kind = select([['expense', 'Expense'], ['income', 'Income']], 'expense');
    var err = errBox();
    var btn = h('button', { 'class': 'btn btn-sm', type: 'submit' }, 'Add');
    c.appendChild(list);
    c.appendChild(h('form', { 'class': 'row', style: 'margin-top:12px;flex-wrap:nowrap', onsubmit: function (e) {
      e.preventDefault();
      busy(btn, call('catSave', { isNew: true, category: { name: name.value, kind: kind.value } })).then(function () { toast('Category added'); refreshAll(); }).catch(function (x) { err.textContent = x.message; });
    } }, name, kind, btn));
    c.appendChild(err);
    return c;
  }
  function rulesCard(rules) {
    var c = card('Learned merchant rules', rules.length + ' rule' + (rules.length === 1 ? '' : 's'), 'span-6');
    c.appendChild(h('p', { 'class': 'hint' }, 'When you save a merchant with a category, it is remembered and suggested next time.'));
    var list = h('div', { 'class': 'list', style: 'max-height:340px;overflow:auto' });
    rules.forEach(function (r) {
      list.appendChild(h('div', { 'class': 'list-item' }, h('div', null, h('div', { 'class': 'title' }, r.merchant_key), h('div', { 'class': 'meta' }, '→ ' + r.category)),
        h('button', { 'class': 'btn btn-sm btn-ghost', type: 'button', onclick: function (e) {
          busy(e.target, call('ruleDelete', { key: r.merchant_key })).then(function () { refreshAll(); }).catch(function (x) { toast(x.message); });
        } }, 'Forget')));
    });
    if (!rules.length) list.appendChild(empty('No rules learned yet.'));
    c.appendChild(list);
    return c;
  }

  // ---------- more (phone) ----------
  function renderMore(el, alive) {
    return withCache('moreSummary', LOADERS.moreSummary, el, alive, function (d) {
      clear(el);
      var page = h('div', { 'class': 'more-b' });
      var name = S.boot.profile.name || '';
      page.appendChild(h('div', { 'class': 'hero more-profile' },
        h('span', { 'class': 'mp-ava', 'aria-hidden': 'true' }, (name.trim()[0] || '•').toUpperCase()),
        h('span', { 'class': 'mp-main' }, h('span', { 'class': 'mp-name' }, name), h('span', { 'class': 'mp-sub' }, 'Signed in · auto-locks after 30 min')),
        h('button', { 'class': 'mp-lock', type: 'button', onclick: function () { lock(); } }, icon('lock'), 'Lock')));

      var n = d.recurring.next;
      if (n) {
        var when = n.status === 'overdue' ? 'overdue by ' + (-n.days) + ' day' + (n.days === -1 ? '' : 's') : n.status === 'today' ? 'due today' : 'due in ' + n.days + ' day' + (n.days === 1 ? '' : 's');
        page.appendChild(h('div', { 'class': 'more-due ' + n.status },
          h('span', { 'class': 'md-ava', 'aria-hidden': 'true' }, initials(n.name)),
          h('span', { 'class': 'md-main' }, h('span', { 'class': 'md-title' }, n.name + ' · ' + money(n.amount)), h('span', { 'class': 'md-sub' }, 'Recurring · ' + when)),
          h('button', { type: 'button', onclick: function () { openRecPost(n); } }, 'Log it')));
      }

      var tile = function (title, sub, ic, cls, subCls, fn) {
        return h('button', { 'class': 'more-tile', type: 'button', onclick: fn },
          h('span', { 'class': 'mt-ico ' + cls }, icon(ic)),
          h('span', { 'class': 'mt-text' }, h('span', { 'class': 'mt-title' }, title), h('span', { 'class': 'mt-sub ' + (subCls || '') }, sub)));
      };
      var b = d.budgets, r = d.recurring, inv = d.invest;
      page.appendChild(h('div', { 'class': 'more-tiles' },
        tile('Budgets & goals', b.count ? (b.over ? b.over + ' over · ' : '') + moneyShort(b.left) + ' left this month' : 'Set a monthly limit', 'target', 'blue', b.over ? 'bad' : 'blue', function () { go('plan'); }),
        tile('Recurring', r.count ? r.count + ' active · ' + moneyShort(r.monthly) + ' / month' : 'Bills and salary', 'repeat', 'amber', 'amber', function () { go('recurring'); }),
        tile('Investments', inv.has && inv.pct != null ? (inv.pct > 0 ? '+' : '') + plain(inv.pct, 1) + '% profit/loss' : 'Stocks, ETFs, crypto', 'chart', 'green', inv.pct > 0 ? 'good' : inv.pct < 0 ? 'bad' : '', function () { go('invest'); }),
        tile('Insights', 'Charts and trends', 'pulse', 'blue', '', function () { S.month = null; go('insights'); }),
        tile('Categories', d.categories + ' categor' + (d.categories === 1 ? 'y' : 'ies'), 'grid', 'navy', '', function () { S.settingsFocus = 'Categories'; go('settings'); })));

      var row = function (title, value, ic, focus) {
        return h('button', { 'class': 'more-row', type: 'button', onclick: function () { S.settingsFocus = focus; go('settings'); } },
          icon(ic), h('span', { 'class': 'mr-title' }, title), value ? h('span', { 'class': 'mr-value' }, value) : null, h('span', { 'class': 'mr-chev', 'aria-hidden': 'true' }, '›'));
      };
      var st = settings();
      page.appendChild(h('div', { 'class': 'more-set' },
        h('h2', null, 'Settings'),
        h('div', { 'class': 'more-list' },
          row('Preferences', st.currency + ' · ' + ({ system: 'Auto', light: 'Light', dark: 'Dark' }[st.theme] || 'Auto'), 'gear', 'Preferences'),
          row('Security & PIN', '', 'lock', 'Security'),
          row('Export CSV', '', 'download', 'Export CSV'),
          h('button', { 'class': 'more-row', type: 'button', onclick: openImport },
            icon('download'), h('span', { 'class': 'mr-title' }, 'Import from Google Sheet'), h('span', { 'class': 'mr-chev', 'aria-hidden': 'true' }, '›')))));
      el.appendChild(page);
    });
  }

  // No pinch zoom (iPhone ignores user-scalable=no, so block the gesture itself).
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(function (ev) {
    document.addEventListener(ev, function (e) { e.preventDefault(); }, { passive: false });
  });
  document.addEventListener('touchmove', function (e) { if (e.touches && e.touches.length > 1) e.preventDefault(); }, { passive: false });

  // ---------- start ----------
  if (TokenStore.get()) loadApp(); else showLogin();
})();
