/**
 * Small dependency-free SVG/HTML charts. All text goes through textContent.
 * Colors come from CSS classes (.s1/.s2) so light/dark switch automatically.
 * Every chart has a hover tooltip and a "Show as table" view.
 */
var Charts = (function () {
  'use strict';
  var NS = 'http://www.w3.org/2000/svg';
  var tip = null;

  function s(tag, attrs, parent) {
    var el = document.createElementNS(NS, tag);
    Object.keys(attrs || {}).forEach(function (k) { if (attrs[k] != null) el.setAttribute(k, attrs[k]); });
    if (parent) parent.appendChild(el);
    return el;
  }
  function text(parent, x, y, str, attrs) {
    var t = s('text', Object.assign({ x: x, y: y }, attrs || {}), parent);
    t.textContent = str;
    return t;
  }
  function div(cls, txt) {
    var d = document.createElement('div');
    if (cls) d.className = cls;
    if (txt != null) d.textContent = txt;
    return d;
  }

  function tooltip() {
    if (!tip) { tip = div('tooltip hidden'); document.body.appendChild(tip); }
    return tip;
  }
  function showTip(cx, cy, title, rows) {
    var t = tooltip();
    t.textContent = '';
    t.appendChild(div('t-title', title));
    rows.forEach(function (r) {
      var row = div('t-row');
      row.appendChild(div('', r[0]));
      row.appendChild(div('num', r[1]));
      t.appendChild(row);
    });
    t.classList.remove('hidden');
    var w = t.offsetWidth, h = t.offsetHeight;
    var x = cx + 14, y = cy - h - 12;
    if (x + w > window.innerWidth - 8) x = cx - w - 14;
    if (y < 8) y = cy + 18;
    t.style.left = Math.max(8, x) + 'px';
    t.style.top = y + 'px';
  }
  function hideTip() { if (tip) tip.classList.add('hidden'); }

  function niceScale(max, ticks) {
    if (!(max > 0)) return { max: 1, step: 0.25 };
    var raw = max / ticks;
    var mag = Math.pow(10, Math.floor(Math.log10(raw)));
    var norm = raw / mag;
    var step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
    return { max: Math.ceil(max / step - 1e-9) * step, step: step };
  }

  function legend(series) {
    var el = div('legend');
    series.forEach(function (se) {
      var k = document.createElement('span');
      k.className = 'key';
      var sw = document.createElement('span');
      sw.className = 'sw ' + se.cls;
      k.appendChild(sw);
      k.appendChild(document.createTextNode(se.name));
      el.appendChild(k);
    });
    return el;
  }

  function tableView(headers, rows) {
    var d = document.createElement('details');
    d.className = 'table-view';
    var sm = document.createElement('summary');
    sm.textContent = 'Show as table';
    d.appendChild(sm);
    var wrap = div('table-wrap');
    var tbl = document.createElement('table');
    tbl.className = 'data';
    var tr = document.createElement('tr');
    headers.forEach(function (hd, i) {
      var th = document.createElement('th');
      th.textContent = hd;
      if (i > 0) th.className = 'num';
      tr.appendChild(th);
    });
    var thead = document.createElement('thead');
    thead.appendChild(tr);
    tbl.appendChild(thead);
    var tb = document.createElement('tbody');
    rows.forEach(function (r) {
      var row = document.createElement('tr');
      r.forEach(function (c, i) {
        var td = document.createElement('td');
        td.textContent = c;
        if (i > 0) td.className = 'num';
        row.appendChild(td);
      });
      tb.appendChild(row);
    });
    tbl.appendChild(tb);
    wrap.appendChild(tbl);
    d.appendChild(wrap);
    return d;
  }

  function yAxis(svg, sc, m, W, y, fmtTick) {
    for (var v = 0; v <= sc.max + sc.step / 1000; v += sc.step) {
      var yy = y(v);
      s('line', { x1: m.l, x2: W - m.r, y1: yy, y2: yy, 'class': v === 0 ? 'axis-line' : 'grid-line' }, svg);
      text(svg, m.l - 8, yy + 4, fmtTick(v), { 'class': 'tick', 'text-anchor': 'end' });
    }
  }

  /**
   * Line chart. o = { labels, series:[{name, cls, values}], fmt, fmtTick, xTicks:[idx], tipTitle(i), title, height, table }
   */
  function line(container, o) {
    container.textContent = '';
    container.classList.add('chart');
    if (o.series.length > 1) container.appendChild(legend(o.series));
    var W = Math.max(280, container.clientWidth || 600), H = o.height || 220;
    var m = { l: 56, r: 12, t: 10, b: 24 };
    var n = o.labels.length;
    var max = 0;
    o.series.forEach(function (se) { se.values.forEach(function (v) { if (v != null && v > max) max = v; }); });
    var sc = niceScale(max, 4);
    var plotW = W - m.l - m.r;
    var x = function (i) { return m.l + (n <= 1 ? 0 : i * plotW / (n - 1)); };
    var y = function (v) { return H - m.b - (v / sc.max) * (H - m.t - m.b); };
    var svg = s('svg', { viewBox: '0 0 ' + W + ' ' + H, height: H, role: 'img', 'aria-label': o.title || 'Line chart' }, container);
    yAxis(svg, sc, m, W, y, o.fmtTick);
    (o.xTicks || []).forEach(function (i) { text(svg, x(i), H - 6, o.labels[i], { 'class': 'tick', 'text-anchor': 'middle' }); });
    o.series.forEach(function (se) {
      var d = '', open = false;
      se.values.forEach(function (v, i) {
        if (v == null) { open = false; return; }
        d += (open ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(v).toFixed(1);
        open = true;
      });
      if (d) s('path', { d: d, 'class': 'line ' + se.cls }, svg);
    });
    var cross = s('line', { 'class': 'crosshair', y1: m.t, y2: H - m.b, visibility: 'hidden' }, svg);
    var dots = o.series.map(function (se) { return s('circle', { r: 4.5, 'class': 'dot ' + se.cls, visibility: 'hidden' }, svg); });
    var hit = s('rect', { x: m.l - 8, y: 0, width: plotW + 16, height: H, fill: 'transparent' }, svg);
    function move(ev) {
      var r = svg.getBoundingClientRect();
      var px = (ev.clientX - r.left) * (W / r.width);
      var i = Math.max(0, Math.min(n - 1, Math.round((px - m.l) / (plotW / Math.max(1, n - 1)))));
      cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
      var rows = [];
      o.series.forEach(function (se, k) {
        var v = se.values[i];
        if (v == null) { dots[k].setAttribute('visibility', 'hidden'); return; }
        dots[k].setAttribute('cx', x(i)); dots[k].setAttribute('cy', y(v)); dots[k].setAttribute('visibility', 'visible');
        rows.push([se.name, o.fmt(v)]);
      });
      showTip(ev.clientX, ev.clientY, o.tipTitle ? o.tipTitle(i) : o.labels[i], rows);
    }
    hit.addEventListener('pointermove', move);
    hit.addEventListener('pointerdown', move);
    hit.addEventListener('pointerleave', function () {
      cross.setAttribute('visibility', 'hidden');
      dots.forEach(function (d) { d.setAttribute('visibility', 'hidden'); });
      hideTip();
    });
    if (o.table) container.appendChild(tableView(o.table.headers, o.table.rows));
  }

  function roundedTop(x, y, w, h, r) {
    if (h <= 0) return '';
    r = Math.min(r, h, w / 2);
    return 'M' + x + ' ' + (y + h) + 'V' + (y + r) + 'Q' + x + ' ' + y + ' ' + (x + r) + ' ' + y +
      'H' + (x + w - r) + 'Q' + (x + w) + ' ' + y + ' ' + (x + w) + ' ' + (y + r) + 'V' + (y + h) + 'Z';
  }

  /**
   * Column chart (single or grouped). o = { labels, series:[{name, cls, values}], fmt, fmtTick, tipTitle(i), title, height, table }
   */
  function columns(container, o) {
    container.textContent = '';
    container.classList.add('chart');
    if (o.series.length > 1) container.appendChild(legend(o.series));
    var W = Math.max(280, container.clientWidth || 600), H = o.height || 200;
    var m = { l: 56, r: 4, t: 10, b: 24 };
    var n = o.labels.length, k = o.series.length;
    var max = 0;
    o.series.forEach(function (se) { se.values.forEach(function (v) { if (v > max) max = v; }); });
    var sc = niceScale(max, 4);
    var plotW = W - m.l - m.r, plotH = H - m.t - m.b;
    var y = function (v) { return H - m.b - (v / sc.max) * plotH; };
    var groupW = plotW / n;
    var gap = 2;
    var barW = Math.max(2, Math.min(36, (groupW * 0.72 - gap * (k - 1)) / k));
    var svg = s('svg', { viewBox: '0 0 ' + W + ' ' + H, height: H, role: 'img', 'aria-label': o.title || 'Column chart' }, container);
    yAxis(svg, sc, m, W, y, o.fmtTick);
    var every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 58))));
    var groups = [];
    o.labels.forEach(function (lab, i) {
      var g = s('g', {}, svg);
      var total = k * barW + (k - 1) * gap;
      var x0 = m.l + i * groupW + (groupW - total) / 2;
      o.series.forEach(function (se, j) {
        var v = se.values[i] || 0;
        var hgt = v > 0 ? Math.max(1, (v / sc.max) * plotH) : 0;
        if (hgt) s('path', { d: roundedTop(x0 + j * (barW + gap), H - m.b - hgt, barW, hgt, 4), 'class': 'bar ' + se.cls }, g);
      });
      if (i % every === 0) text(svg, m.l + i * groupW + groupW / 2, H - 6, lab, { 'class': 'tick', 'text-anchor': 'middle' });
      groups.push(g);
      var hit = s('rect', { x: m.l + i * groupW, y: m.t, width: groupW, height: plotH, fill: 'transparent' }, svg);
      var show = function (ev) {
        groups.forEach(function (gg, gi) { gg.style.opacity = gi === i ? '1' : '0.45'; });
        showTip(ev.clientX, ev.clientY, o.tipTitle ? o.tipTitle(i) : lab, o.series.map(function (se) { return [se.name, o.fmt(se.values[i] || 0)]; }));
      };
      hit.addEventListener('pointermove', show);
      hit.addEventListener('pointerdown', show);
      hit.addEventListener('pointerleave', function () { groups.forEach(function (gg) { gg.style.opacity = '1'; }); hideTip(); });
    });
    if (o.table) container.appendChild(tableView(o.table.headers, o.table.rows));
  }

  /** Horizontal bars (HTML). o = { items:[{label, value}], fmt, total, table } */
  function hbars(container, o) {
    container.textContent = '';
    container.classList.add('chart');
    var max = 0;
    o.items.forEach(function (it) { if (it.value > max) max = it.value; });
    var wrap = div('hbars');
    o.items.forEach(function (it) {
      var row = div('hbar');
      row.appendChild(div('lbl', it.label));
      var track = div('track');
      var fill = div('fill');
      fill.style.width = (max > 0 ? (it.value / max) * 100 : 0) + '%';
      track.appendChild(fill);
      row.appendChild(track);
      row.appendChild(div('val num', o.fmt(it.value)));
      var show = function (ev) {
        var pct = o.total > 0 ? Math.round((it.value / o.total) * 100) + '%' : '-';
        showTip(ev.clientX, ev.clientY, it.label, [['Amount', o.fmt(it.value)], ['Share of spending', pct]]);
      };
      row.addEventListener('pointermove', show);
      row.addEventListener('pointerleave', hideTip);
      wrap.appendChild(row);
    });
    container.appendChild(wrap);
    if (o.table) container.appendChild(tableView(o.table.headers, o.table.rows));
  }

  /** Two-part split bar with legend (e.g. cash vs invested). parts: [{name, cls, value}] */
  function split(container, parts, fmt) {
    container.textContent = '';
    var total = parts.reduce(function (a, p) { return a + Math.max(0, p.value); }, 0);
    container.appendChild(legend(parts));
    var bar = div('split');
    parts.forEach(function (p) {
      if (p.value <= 0 || total <= 0) return;
      var seg = document.createElement('span');
      seg.className = p.cls;
      seg.style.width = (p.value / total) * 100 + '%';
      seg.addEventListener('pointermove', function (ev) {
        showTip(ev.clientX, ev.clientY, p.name, [['Amount', fmt(p.value)], ['Share', Math.round((p.value / total) * 100) + '%']]);
      });
      seg.addEventListener('pointerleave', hideTip);
      bar.appendChild(seg);
    });
    container.appendChild(bar);
  }

  return { line: line, columns: columns, hbars: hbars, split: split, legend: legend, tableView: tableView, hideTip: hideTip };
})();
