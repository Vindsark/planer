(function () {
  const P = window.P;
  const $ = function (s) { return document.querySelector(s); };
  const $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };
  const numeric = { cw: 1, ch: 1, margin: 1, bgAlpha: 1, cellOp: 1, noteScale: 1, weekStart: 1, dpi: 1 };

  let st = Object.assign({}, P.defaults);
  let notes = {};
  let image = null;
  let serverMode = false;
  let lastOver = {};
  let busy = false;
  const today = new Date();
  const view = { y: today.getFullYear(), m: today.getMonth(), d: today.getDate() };

  const sheet = $('#sheet');
  const stage = $('#stage');

  const STATE_VERSION = 2;
  const BACKUP_KEY = 'planer.backups';
  const pageId = Math.random().toString(36).slice(2) + Date.now().toString(36);

  function cleanNotes(src) {
    const out = {};
    if (!src || typeof src !== 'object') return out;
    Object.keys(src).forEach(function (k) {
      const nt = P.noteCompact(src[k]);
      if (nt != null) out[k] = nt;
    });
    return out;
  }

  function hasData(j) {
    return !!j && typeof j === 'object' && (Object.keys(j.notes || {}).length > 0 || Object.keys(j.settings || {}).length > 0);
  }

  function parseJson(text) {
    try {
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  function notesIn(text) {
    const j = parseJson(text);
    return j && j.notes ? Object.keys(j.notes).length : 0;
  }

  function setStatus(kind) {
    const el = $('#saveState');
    if (!el) return;
    const t = new Date().toLocaleTimeString();
    el.className = 'savestate ' + kind;
    if (kind === 'pending') el.textContent = 'Сохраняется…';
    else if (kind === 'failed') el.textContent = 'Не сохранено: нет связи с программой';
    else el.textContent = (serverMode ? 'Сохранено ' : 'Сохранено в браузере ') + t;
    el.title = serverMode && Store.dir ? 'Папка с данными: ' + Store.dir : '';
  }

  const Store = {
    timer: null,
    retry: null,
    dirty: false,
    sending: false,
    again: false,
    forceNext: false,
    failing: false,
    base: 0,
    last: 0,
    dir: '',
    onSaved: null,
    async load() {
      let remote = null;
      try {
        const r = await fetch('api/state', { cache: 'no-store' });
        if (r.ok) {
          remote = await r.json();
          serverMode = true;
        }
      } catch (e) {
        serverMode = false;
      }
      const mirror = parseJson(localStorage.getItem('planer.state') || 'null');
      if (!serverMode) {
        let state = mirror;
        try {
          const im = localStorage.getItem('planer.image');
          if (im) {
            state = state || {};
            state.image = im;
          }
        } catch (e) {}
        return { state: state, recovered: false };
      }
      this.base = +remote.savedAt || 0;
      let state = remote;
      let recovered = false;
      if (hasData(mirror) && (+mirror.savedAt || 0) > this.base && (!hasData(remote) || (+mirror.base || 0) === this.base)) {
        state = mirror;
        recovered = true;
      }
      try {
        const r = await fetch('api/image', { cache: 'no-store' });
        if (r.ok) {
          const t = await r.text();
          if (t) state.image = t;
        }
      } catch (e) {}
      try {
        const r = await fetch('api/hello', { cache: 'no-store' });
        if (r.ok) this.dir = (await r.json()).dir || '';
      } catch (e) {}
      return { state: state, recovered: recovered };
    },
    payload() {
      this.last = Math.max(Date.now(), this.last + 1);
      return JSON.stringify({ version: STATE_VERSION, savedAt: this.last, base: this.base, settings: st, notes: notes });
    },
    save() {
      this.dirty = true;
      setStatus('pending');
      clearTimeout(this.timer);
      this.timer = setTimeout(function () { Store.flush(); }, 60);
    },
    flush(opts) {
      opts = opts || {};
      if (!this.dirty && !opts.force && !opts.always) return Promise.resolve(true);
      clearTimeout(this.timer);
      clearTimeout(this.retry);
      this.dirty = false;
      const body = this.payload();
      this.mirror(body, opts.force);
      if (!serverMode) {
        setStatus('local');
        if (this.onSaved) this.onSaved();
        return Promise.resolve(true);
      }
      return this.send(body, opts);
    },
    mirror(body, force) {
      try {
        const prev = localStorage.getItem('planer.state');
        const prevJson = parseJson(prev);
        if (hasData(prevJson)) {
          const list = parseJson(localStorage.getItem(BACKUP_KEY) || '[]') || [];
          const last = list[list.length - 1];
          const stale = !last || Date.now() - last.t > 5 * 60 * 1000;
          const shrunk = notesIn(body) < notesIn(prev);
          if ((stale || shrunk || force) && (!last || last.data !== prev)) {
            list.push({ t: Date.now(), data: prev });
            while (list.length > 10) list.shift();
            localStorage.setItem(BACKUP_KEY, JSON.stringify(list));
          }
        }
        localStorage.setItem('planer.state', body);
      } catch (e) {
        if (!serverMode) toast('Не удалось сохранить данные в браузере');
      }
    },
    send(body, opts) {
      if (this.sending) {
        this.again = true;
        if (opts.force) this.forceNext = true;
        return Promise.resolve(false);
      }
      this.sending = true;
      const savedAtNow = JSON.parse(body).savedAt;
      const query = opts.force ? '?force=1' : (this.base ? '?base=' + this.base : '');
      return fetch('api/state' + query, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: body,
        keepalive: body.length < 60000
      }).then(function (r) {
        if (r.status === 204) {
          Store.base = savedAtNow;
          Store.failing = false;
          setStatus('saved');
          if (Store.onSaved) Store.onSaved();
          return true;
        }
        if (r.status === 409) {
          return r.json().then(function (remote) {
            Store.base = +remote.savedAt || 0;
            notes = Object.assign({}, cleanNotes(remote.notes), notes);
            render();
            toast('Изменения из другой вкладки объединены с вашими');
            Store.dirty = true;
            return false;
          });
        }
        Store.fail();
        return false;
      }).catch(function () {
        Store.fail();
        return false;
      }).then(function (ok) {
        Store.sending = false;
        if (Store.again || Store.dirty) {
          const force = Store.forceNext;
          Store.again = false;
          Store.forceNext = false;
          Store.dirty = true;
          Store.timer = setTimeout(function () { Store.flush({ force: force }); }, 60);
        }
        return ok;
      });
    },
    fail() {
      this.failing = true;
      this.dirty = true;
      setStatus('failed');
      clearTimeout(this.retry);
      this.retry = setTimeout(function () { Store.flush({ always: true }); }, 3000);
    },
    saveImage() {
      if (serverMode) {
        const req = image
          ? fetch('api/image', { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: image })
          : fetch('api/image', { method: 'DELETE' });
        req.catch(function () {});
        return;
      }
      try {
        if (image) localStorage.setItem('planer.image', image);
        else localStorage.removeItem('planer.image');
      } catch (e) {
        toast('Картинка слишком большая, чтобы запомнить её в браузере');
      }
    },
    async backups() {
      if (serverMode) {
        try {
          const r = await fetch('api/backups', { cache: 'no-store' });
          const list = await r.json();
          return list.map(function (b) {
            return { id: b.name, time: new Date(b.time), notes: b.notes };
          });
        } catch (e) {
          return [];
        }
      }
      const list = parseJson(localStorage.getItem(BACKUP_KEY) || '[]') || [];
      return list.map(function (b, i) {
        return { id: String(i), time: new Date(b.t), notes: notesIn(b.data) };
      }).reverse();
    },
    async readBackup(id) {
      if (serverMode) {
        const r = await fetch('api/backup?name=' + encodeURIComponent(id), { cache: 'no-store' });
        return r.json();
      }
      return JSON.parse(JSON.parse(localStorage.getItem(BACKUP_KEY) || '[]')[+id].data);
    },
    async resync() {
      if (!serverMode || this.dirty || this.sending || $('#noteDlg').open) return;
      try {
        const r = await fetch('api/state', { cache: 'no-store' });
        if (!r.ok) return;
        const remote = await r.json();
        if ((+remote.savedAt || 0) > this.base && hasData(remote)) {
          this.base = +remote.savedAt;
          st = Object.assign({}, P.defaults, remote.settings || {});
          notes = cleanNotes(remote.notes);
          buildMonthSelect();
          buildPalettes();
          change(false);
          toast('Данные обновлены из другой вкладки');
        }
      } catch (e) {}
    }
  };

  function toast(text, keep) {
    const t = $('#toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toast.timer);
    if (!keep) toast.timer = setTimeout(function () { t.classList.remove('show'); }, 2600);
  }

  function opt(value, label) {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    return o;
  }

  function fillSelect(sel, items, valueKey, labelKey) {
    sel.innerHTML = '';
    items.forEach(function (it) { sel.appendChild(opt(it[valueKey], it[labelKey])); });
  }

  function buildStaticControls() {
    fillSelect($('[data-key="layout"]'), P.layouts, 'id', 'name');
    fillSelect($('[data-key="paper"]'), P.papers, 'id', 'name');
    fillSelect($('[data-key="locale"]'), P.locales, 'id', 'name');
    fillSelect($('[data-key="weekStart"]'), P.weekStarts, 'id', 'name');
    fillSelect($('[data-key="holidays"]'), P.holidaySets, 'id', 'name');
    fillSelect($('[data-key="font"]'), P.fontNames, 'id', 'name');
    fillSelect($('[data-key="dpi"]'), [72, 150, 200, 300].map(function (v) { return { id: v, name: v + ' dpi' }; }), 'id', 'name');
    fillSelect($('[data-key="scope"]'), [{ id: 'page', name: 'Текущую страницу' }, { id: 'year', name: 'Весь год' }], 'id', 'name');
  }

  function buildMonthSelect() {
    const sel = $('#monthSel');
    sel.innerHTML = '';
    for (let i = 0; i < 12; i++) sel.appendChild(opt(i, P.monthName(st.locale, i)));
    sel.value = view.m;
  }

  function buildPalettes() {
    const box = $('#palettes');
    box.innerHTML = '';
    P.palettes.forEach(function (p) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sw' + (st.palette === p.id ? ' on' : '');
      b.title = p.name;
      b.setAttribute('aria-label', p.name);
      b.dataset.id = p.id;
      const stops = [p.bg[0], p.bg[1], p.bg[2], p.accent];
      b.style.background = 'conic-gradient(' + stops.map(function (c, i) { return c + ' ' + i * 25 + '% ' + (i + 1) * 25 + '%'; }).join(',') + ')';
      b.addEventListener('click', function () {
        st.palette = p.id;
        change();
      });
      box.appendChild(b);
    });
  }

  function buildBgs() {
    const box = $('#bgs');
    box.innerHTML = '';
    P.backgrounds.forEach(function (b) {
      if (b.hidden && !image) return;
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'th' + (st.bg === b.id ? ' on' : '');
      el.title = b.name;
      el.setAttribute('aria-label', b.name);
      if (b.id === 'image') el.innerHTML = '<img alt="" src="' + image + '">';
      else el.innerHTML = P.bgThumb(b.id, st);
      el.addEventListener('click', function () {
        st.bg = b.id;
        change();
      });
      box.appendChild(el);
    });
  }

  function syncControls() {
    $$('[data-key]').forEach(function (el) {
      const k = el.dataset.key;
      if (el.type === 'checkbox') el.checked = !!st[k];
      else if (el.type === 'radio') el.checked = String(st[k]) === el.value;
      else el.value = st[k];
    });
    $('#customRow').style.display = st.paper === 'custom' ? '' : 'none';
    $('#noteScaleVal').textContent = Math.round((+st.noteScale || 1) * 100) + '%';
    $('#accentIn').value = /^#[0-9a-f]{6}$/i.test(st.accent) ? st.accent : P.palette(st).accent;
    $('#monthSel').value = view.m;
    $('#monthSel').disabled = st.layout === 'year';
    $('#yearIn').value = view.y;
    $$('#palettes .sw').forEach(function (b) { b.classList.toggle('on', b.dataset.id === st.palette); });
    buildBgs();
  }

  function anchor() {
    return new Date(view.y, view.m, Math.min(view.d, P.daysIn(view.y, view.m)));
  }

  function setView(dt) {
    view.y = dt.getFullYear();
    view.m = dt.getMonth();
    view.d = dt.getDate();
  }

  function curSpec() {
    if (st.layout === 'year') return { kind: 'year', y: view.y };
    if (st.layout === 'week') return { kind: 'week', start: P.weekStartOf(anchor(), +st.weekStart) };
    return { kind: 'month', y: view.y, m: view.m };
  }

  function pageList(scope) {
    scope = scope || st.scope;
    if (scope !== 'year') return [curSpec()];
    if (st.layout === 'year') return [{ kind: 'year', y: view.y }];
    const out = [];
    if (st.layout === 'week') {
      let s = P.weekStartOf(new Date(view.y, 0, 1), +st.weekStart);
      const end = new Date(view.y, 11, 31);
      while (s <= end) {
        out.push({ kind: 'week', start: s });
        s = new Date(s.getFullYear(), s.getMonth(), s.getDate() + 7);
      }
      return out;
    }
    for (let m = 0; m < 12; m++) out.push({ kind: 'month', y: view.y, m: m });
    return out;
  }

  function renderSpec(spec) {
    return P.render(spec, st, { notes: notes, image: image });
  }

  function render() {
    const r = renderSpec(curSpec());
    sheet.innerHTML = r.svg;
    lastOver = r.over;
    sheet.dataset.w = r.W;
    sheet.dataset.h = r.H;
    fit();
  }

  function fit() {
    const w = +sheet.dataset.w, h = +sheet.dataset.h;
    if (!w) return;
    const cs = getComputedStyle(stage);
    const aw = stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const ah = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    const k = Math.max(0.05, Math.min(aw / w, ah / h));
    sheet.style.width = Math.floor(w * k) + 'px';
    sheet.style.height = Math.floor(h * k) + 'px';
  }

  function change(persist) {
    syncControls();
    render();
    if (persist !== false) Store.save();
  }

  function shift(dir) {
    if (st.layout === 'year') {
      view.y += dir;
    } else if (st.layout === 'week') {
      const a = anchor();
      setView(new Date(a.getFullYear(), a.getMonth(), a.getDate() + 7 * dir));
    } else {
      setView(new Date(view.y, view.m + dir, 1));
    }
    change();
  }

  function bindControls() {
    $$('[data-key]').forEach(function (el) {
      const k = el.dataset.key;
      const handler = function () {
        if (el.type === 'radio' && !el.checked) return;
        if (el.type === 'checkbox') st[k] = el.checked;
        else if (numeric[k]) st[k] = parseFloat(el.value) || 0;
        else st[k] = el.value;
        if (k === 'locale') buildMonthSelect();
        if (k === 'paper' && st.paper !== 'custom') {
          const d = P.paperDims(st);
          st.cw = Math.min(d.w, d.h);
          st.ch = Math.max(d.w, d.h);
        }
        change();
      };
      el.addEventListener(el.type === 'range' || el.type === 'number' ? 'input' : 'change', handler);
    });
    $('#monthSel').addEventListener('change', function (e) {
      view.m = +e.target.value;
      view.d = 1;
      change();
    });
    $('#yearIn').addEventListener('input', function (e) {
      const v = parseInt(e.target.value, 10);
      if (v >= 1583 && v <= 9999) {
        view.y = v;
        render();
        Store.save();
      }
    });
    $('#yearIn').addEventListener('change', syncControls);
    $('#prev').addEventListener('click', function () { shift(-1); });
    $('#next').addEventListener('click', function () { shift(1); });
    $('#today').addEventListener('click', function () {
      setView(new Date());
      change();
    });
    $('#accentIn').addEventListener('input', function (e) {
      st.accent = e.target.value;
      render();
      Store.save();
    });
    $('#accentReset').addEventListener('click', function () {
      st.accent = '';
      change();
    });
    $('#imgIn').addEventListener('change', function (e) {
      const f = e.target.files[0];
      e.target.value = '';
      if (f) loadImageFile(f);
    });
    $('#imgClear').addEventListener('click', function () {
      image = null;
      if (st.bg === 'image') st.bg = 'arcs';
      Store.saveImage();
      change();
    });
    $$('[data-export]').forEach(function (b) {
      b.addEventListener('click', function () { runExport(b.dataset.export); });
    });
    $('#printBtn').addEventListener('click', doPrint);
    window.addEventListener('keydown', function (e) {
      if (e.target.closest('input,select,textarea') || $('#noteDlg').open) return;
      if (e.key === 'ArrowLeft') shift(-1);
      if (e.key === 'ArrowRight') shift(1);
    });
    if (window.ResizeObserver) new ResizeObserver(fit).observe(stage);
    window.addEventListener('resize', fit);
  }

  function loadImageFile(file) {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = function () {
      const k = Math.min(1, 2600 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.width * k));
      c.height = Math.max(1, Math.round(img.height * k));
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      image = c.toDataURL('image/jpeg', 0.88);
      URL.revokeObjectURL(url);
      st.bg = 'image';
      Store.saveImage();
      change();
    };
    img.onerror = function () {
      URL.revokeObjectURL(url);
      toast('Не удалось открыть картинку');
    };
    img.src = url;
  }

  function download(blob, name) {
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  const tick = function () { return new Promise(function (r) { setTimeout(r, 0); }); };

  async function runExport(kind) {
    if (busy) return;
    busy = true;
    document.body.classList.add('busy');
    try {
      if (kind === 'xlsx' || kind === 'csv') await exportTable(kind);
      else if (kind === 'pdf') await exportPdf();
      else await exportImages(kind);
      toast('Готово');
    } catch (e) {
      toast('Не удалось сохранить файл');
    } finally {
      busy = false;
      document.body.classList.remove('busy');
    }
  }

  async function exportImages(kind) {
    const specs = pageList();
    const files = [];
    for (let i = 0; i < specs.length; i++) {
      if (specs.length > 1) toast('Страница ' + (i + 1) + ' из ' + specs.length, true);
      await tick();
      const r = renderSpec(specs[i]);
      let blob;
      if (kind === 'svg') {
        blob = new Blob([r.svg], { type: 'image/svg+xml' });
      } else {
        const cv = await P.exp.rasterize(r.svg, r.W, r.H, st.dpi);
        blob = await P.exp.canvasBlob(cv, kind === 'png' ? 'image/png' : 'image/jpeg', 0.93);
      }
      files.push({ name: 'planer-' + P.specName(specs[i]) + '.' + kind, blob: blob });
    }
    if (files.length === 1) {
      download(files[0].blob, files[0].name);
      return;
    }
    const entries = [];
    for (const f of files) entries.push({ name: f.name, data: new Uint8Array(await f.blob.arrayBuffer()) });
    download(P.exp.zip(entries), 'planer-' + view.y + '.zip');
  }

  async function exportPdf() {
    const specs = pageList();
    const pages = [];
    for (let i = 0; i < specs.length; i++) {
      if (specs.length > 1) toast('Страница ' + (i + 1) + ' из ' + specs.length, true);
      await tick();
      const r = renderSpec(specs[i]);
      const cv = await P.exp.rasterize(r.svg, r.W, r.H, st.dpi);
      const blob = await P.exp.canvasBlob(cv, 'image/jpeg', 0.92);
      pages.push({ wmm: r.W, hmm: r.H, pw: cv.width, ph: cv.height, jpeg: new Uint8Array(await blob.arrayBuffer()) });
    }
    const name = specs.length === 1 ? 'planer-' + P.specName(specs[0]) : 'planer-' + view.y;
    download(P.exp.pdf(pages), name + '.pdf');
  }

  function tableMonths() {
    if (st.scope === 'year' || st.layout === 'year') {
      const out = [];
      for (let m = 0; m < 12; m++) out.push({ y: view.y, m: m });
      return out;
    }
    const spec = curSpec();
    if (spec.kind === 'week') return [{ y: spec.start.getFullYear(), m: spec.start.getMonth() }];
    return [{ y: spec.y, m: spec.m }];
  }

  async function exportTable(kind) {
    const months = tableMonths();
    const name = months.length === 1 ? 'planer-' + months[0].y + '-' + String(months[0].m + 1).padStart(2, '0') : 'planer-' + view.y;
    if (kind === 'csv') download(P.exp.csv(st, months, notes), name + '.csv');
    else download(P.exp.xlsx(st, months, notes), name + '.xlsx');
  }

  function doPrint() {
    const specs = pageList();
    const d = P.paperDims(st);
    const root = $('#printRoot');
    root.innerHTML = specs.map(function (s) {
      const r = renderSpec(s);
      return '<div class="sheet" style="background:' + r.paper + '">' + r.svg + '</div>';
    }).join('');
    $('#pageStyle').textContent = '@page{size:' + d.w + 'mm ' + d.h + 'mm;margin:0}.sheet{width:' + d.w + 'mm;height:' + (d.h - 0.3) + 'mm}';
    setTimeout(function () { window.print(); }, 50);
  }

  function noteTitle(key) {
    const loc = st.locale;
    if (/^w/.test(key)) {
      const p = key.slice(1).split('-').map(Number);
      const lab = (P.labels[loc] || P.labels.en);
      return lab.week + ' · ' + new Intl.DateTimeFormat(loc, { day: 'numeric', month: 'long' }).format(new Date(p[0], p[1] - 1, p[2]));
    }
    const p = key.split('-').map(Number);
    if (p.length === 2) return (P.labels[loc] || P.labels.en).notes + ' · ' + P.monthName(loc, p[1] - 1) + ' ' + p[0];
    return new Intl.DateTimeFormat(loc, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(p[0], p[1] - 1, p[2]));
  }

  const noteSession = { key: null, backup: undefined, saved: false, color: '' };

  function noteDefaults() {
    return { t: '', s: 1, h: 'l', v: 'a', dx: 0, dy: 0, c: '', b: false, i: false };
  }

  function fillNoteForm(nt) {
    $('#noteText').value = nt.t;
    $('#noteSize').value = nt.s;
    $('#noteV').value = nt.v;
    $('#noteDx').value = nt.dx;
    $('#noteDy').value = nt.dy;
    $('#noteB').setAttribute('aria-pressed', String(nt.b));
    $('#noteI').setAttribute('aria-pressed', String(nt.i));
    $$('input[name=noteH]').forEach(function (r) { r.checked = r.value === nt.h; });
    noteSession.color = nt.c;
    $('#noteColor').value = nt.c || P.palette(st).ink;
  }

  function readNoteForm() {
    const h = $('input[name=noteH]:checked');
    return {
      t: $('#noteText').value,
      s: +$('#noteSize').value,
      h: h ? h.value : 'l',
      v: $('#noteV').value,
      dx: +$('#noteDx').value,
      dy: +$('#noteDy').value,
      c: noteSession.color,
      b: $('#noteB').getAttribute('aria-pressed') === 'true',
      i: $('#noteI').getAttribute('aria-pressed') === 'true'
    };
  }

  function updateNotePreview() {
    const box = $('#notePreview');
    const svg = sheet.querySelector('svg');
    const g = svg && svg.querySelector('[data-note="' + noteSession.key + '"]');
    const r = g && g.querySelector('rect');
    if (!r) {
      box.textContent = '';
      return;
    }
    const clone = svg.cloneNode(true);
    const x = +r.getAttribute('x'), y = +r.getAttribute('y'), w = +r.getAttribute('width'), h = +r.getAttribute('height');
    clone.setAttribute('viewBox', x + ' ' + y + ' ' + w + ' ' + h);
    clone.removeAttribute('width');
    clone.removeAttribute('height');
    box.replaceChildren(clone);
  }

  function applyNoteDraft() {
    const d = readNoteForm();
    const stored = P.noteCompact(d);
    if (stored == null) delete notes[noteSession.key];
    else notes[noteSession.key] = stored;
    $('#noteSizeVal').textContent = Math.round(d.s * 100) + '%';
    $('#noteDxVal').textContent = d.dx + '%';
    $('#noteDyVal').textContent = d.dy + '%';
    render();
    updateNotePreview();
    $('#noteWarn').style.display = lastOver[noteSession.key] ? '' : 'none';
  }

  function fitNoteSize() {
    let lo = 0.4;
    let hi = 4;
    for (let i = 0; i < 12; i++) {
      const mid = (lo + hi) / 2;
      $('#noteSize').value = mid;
      applyNoteDraft();
      if (lastOver[noteSession.key]) hi = mid;
      else lo = mid;
    }
    $('#noteSize').value = Math.round(lo * 20) / 20;
    applyNoteDraft();
  }

  function openNote(key) {
    const dlg = $('#noteDlg');
    const title = noteTitle(key);
    $('#noteTitle').textContent = title.charAt(0).toUpperCase() + title.slice(1);
    const p = key.split('-').map(Number);
    const hol = p.length === 3 && !/^w/.test(key) ? P.holidayFn(st.holidays)(p[0], p[1] - 1, p[2]) : '';
    $('#noteHol').textContent = hol;
    $('#noteHol').style.display = hol ? '' : 'none';
    $('#noteWarn').style.display = 'none';
    noteSession.key = key;
    noteSession.backup = notes[key];
    noteSession.saved = false;
    fillNoteForm(P.noteOf(notes[key]) || noteDefaults());
    $('#noteSizeVal').textContent = Math.round(+$('#noteSize').value * 100) + '%';
    $('#noteDxVal').textContent = $('#noteDx').value + '%';
    $('#noteDyVal').textContent = $('#noteDy').value + '%';
    dlg.showModal();
    updateNotePreview();
    $('#noteText').focus();
  }

  function finishNote() {
    if (!noteSession.saved) {
      if (noteSession.backup === undefined) delete notes[noteSession.key];
      else notes[noteSession.key] = noteSession.backup;
      render();
    }
    noteSession.key = null;
  }

  function bindNotes() {
    sheet.addEventListener('click', function (e) {
      const g = e.target.closest('[data-goto]');
      if (g) {
        const p = g.getAttribute('data-goto').split('-').map(Number);
        view.y = p[0];
        view.m = p[1];
        view.d = 1;
        st.layout = 'month';
        change();
        return;
      }
      const n = e.target.closest('[data-note]');
      if (n) openNote(n.getAttribute('data-note'));
    });
    $('#noteForm').addEventListener('submit', function () {
      noteSession.saved = true;
      Store.save();
      Store.flush();
    });
    $('#noteDlg').addEventListener('close', finishNote);
    $('#noteCancel').addEventListener('click', function () { $('#noteDlg').close(); });
    $('#noteDel').addEventListener('click', function () {
      delete notes[noteSession.key];
      noteSession.saved = true;
      render();
      Store.save();
      Store.flush();
      $('#noteDlg').close();
    });
    $('#noteFit').addEventListener('click', fitNoteSize);
    $('#noteReset').addEventListener('click', function () {
      const t = $('#noteText').value;
      fillNoteForm(Object.assign(noteDefaults(), { t: t }));
      applyNoteDraft();
    });
    ['#noteText', '#noteSize', '#noteV', '#noteDx', '#noteDy'].forEach(function (id) {
      $(id).addEventListener('input', applyNoteDraft);
    });
    $$('input[name=noteH]').forEach(function (r) { r.addEventListener('change', applyNoteDraft); });
    ['#noteB', '#noteI'].forEach(function (id) {
      $(id).addEventListener('click', function () {
        const el = $(id);
        el.setAttribute('aria-pressed', String(el.getAttribute('aria-pressed') !== 'true'));
        applyNoteDraft();
      });
    });
    $('#noteColor').addEventListener('input', function (e) {
      noteSession.color = e.target.value;
      applyNoteDraft();
    });
    $('#noteColorReset').addEventListener('click', function () {
      noteSession.color = '';
      $('#noteColor').value = P.palette(st).ink;
      applyNoteDraft();
    });
    $('#noteText').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        $('#noteOk').click();
      }
    });
    $('#backupSave').addEventListener('click', function () {
      const d = new Date();
      const stamp = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      const data = { version: STATE_VERSION, settings: st, notes: notes, image: image };
      download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'planer-backup-' + stamp + '.json');
    });
    $('#backupLoad').addEventListener('change', function (e) {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      f.text().then(function (t) {
        restoreData(JSON.parse(t));
      }).catch(function () { toast('Не удалось прочитать файл'); });
    });
    $('#backupRestore').addEventListener('click', function () {
      const id = $('#backupSel').value;
      if (!id) return;
      Store.readBackup(id).then(function (d) {
        restoreData(d);
      }).catch(function () { toast('Не удалось открыть копию'); });
    });
    $('#notesClear').addEventListener('click', function () {
      if (!Object.keys(notes).length) return;
      if (confirm('Удалить все заметки? Их можно будет вернуть из автокопий.')) {
        Store.flush();
        notes = {};
        render();
        Store.save();
        Store.flush();
        refreshBackups();
      }
    });
  }

  function restoreData(d) {
    if (!d || typeof d !== 'object') {
      toast('Файл не похож на копию планера');
      return;
    }
    const full = !!d.settings;
    const incoming = cleanNotes(d.notes && typeof d.notes === 'object' ? d.notes : (full ? {} : d));
    const text = full ? 'Заменить текущие заметки и настройки данными из копии? Текущее состояние сохранится в автокопиях.' : 'Добавить заметки из файла к текущим?';
    if (!confirm(text)) return;
    Store.flush();
    if (full) {
      st = Object.assign({}, P.defaults, d.settings);
      notes = incoming;
      if ('image' in d) {
        image = typeof d.image === 'string' && d.image.indexOf('data:image/') === 0 ? d.image : null;
        Store.saveImage();
      }
      if (st.bg === 'image' && !image) st.bg = 'arcs';
    } else {
      notes = Object.assign({}, notes, incoming);
    }
    buildMonthSelect();
    buildPalettes();
    change();
    Store.flush({ force: true });
    refreshBackups();
    toast('Данные восстановлены');
  }

  async function refreshBackups() {
    const sel = $('#backupSel');
    if (document.activeElement === sel) return;
    const list = await Store.backups();
    sel.innerHTML = '';
    sel.appendChild(opt('', list.length ? 'Выберите копию…' : 'Копий пока нет'));
    list.forEach(function (b) {
      sel.appendChild(opt(b.id, b.time.toLocaleString() + ' · заметок: ' + b.notes));
    });
    $('#backupRestore').disabled = !list.length;
  }

  function startHeartbeat() {
    if (!serverMode) return;
    const ping = function () {
      fetch('api/ping?id=' + pageId, { method: 'POST' }).then(function (r) {
        if (r.ok && Store.failing) Store.flush({ always: true });
      }).catch(function () {
        Store.fail();
      });
    };
    ping();
    setInterval(ping, 4000);
  }

  async function init() {
    const loaded = await Store.load();
    const saved = loaded.state;
    if (saved && saved.settings) st = Object.assign({}, P.defaults, saved.settings);
    if (saved && saved.notes) notes = cleanNotes(saved.notes);
    if (saved && typeof saved.image === 'string' && saved.image.indexOf('data:image/') === 0) image = saved.image;
    if (st.bg === 'image' && !image) st.bg = 'arcs';
    const migrate = !!saved && saved.version !== STATE_VERSION && (saved.settings || saved.notes);
    buildStaticControls();
    buildMonthSelect();
    buildPalettes();
    bindControls();
    bindNotes();
    window.addEventListener('afterprint', function () { $('#printRoot').innerHTML = ''; });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') Store.flush();
      else Store.resync();
    });
    window.addEventListener('beforeunload', function (e) {
      Store.flush();
      if (Store.failing) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
    window.addEventListener('pagehide', function () {
      Store.flush();
      if (serverMode) navigator.sendBeacon('api/bye?id=' + pageId);
    });
    $('#saveBtn').addEventListener('click', function () {
      Store.flush({ always: true }).then(function (ok) {
        toast(ok ? (serverMode ? 'Сохранено на диск' : 'Сохранено в браузере') : 'Не удалось сохранить: нет связи с программой');
      });
    });
    window.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        $('#saveBtn').click();
      }
    });
    let refreshTimer = null;
    Store.onSaved = function () {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(refreshBackups, 1500);
    };
    syncControls();
    render();
    if (migrate || loaded.recovered) {
      if (image && migrate) Store.saveImage();
      Store.save();
    }
    if (loaded.recovered) toast('Восстановлены правки, которые не успели записаться на диск');
    setStatus(serverMode ? 'saved' : 'local');
    refreshBackups();
    startHeartbeat();
  }

  init();
})();
