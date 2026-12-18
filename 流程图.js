/* 流程图编辑器（思维导图网页版的并行模式）
 * 与思维导图共用文件/同步/存储：文件内容是一段 {"mode":"flow",...} 的 JSON 文本。
 * 本文件只提供 FlowEditor 对象，不改动思维导图任何函数。
 */
(function () {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const GRID = 10;
  const SNAP = 10;

  let doc = null;
  let active = false;
  let sel = null;          // 单选：{type:'node'|'edge', id}
  let selNodes = [];       // 多选节点 id 列表（单选时也包含 1 个）
  let hist = [], hIdx = -1;
  let zoom = 1, px = 0, py = 0;
  let layer = null, svg = null, world = null, toolbar = null;
  let drag = null, connect = null, tempPath = null;
  let marquee = null;
  let spaceDown = false;
  let spacePanned = false;
  let clip = null;         // 剪贴板：{nodes,edges,n}
  let ctxMenu = null, ctxOutside = null;   // 右键菜单
  let bulkPanel = null;                    // 批量插入面板
  let colorRound = 0;                      // 分支配色的轮换起点
  let find = { on: false, q: '', hits: [], idx: -1 };   // 搜索态（不进文档、不进撤销栈）
  let editing = false;
  let closeEditor = null;
  let needFit = false;
  let bound = false;

  const COLORS = ['#ffffff', '#e8f0fe', '#e6f7ef', '#fff7e6', '#fdecea', '#f3e8fd', '#e8f7fb', '#f5f5f5'];
  // 分支配色沿用同一 8 色板（白色放到最后，避免整支看起来像没上色）
  const BRANCH_COLORS = ['#e8f0fe', '#e6f7ef', '#fff7e6', '#fdecea', '#f3e8fd', '#e8f7fb', '#f5f5f5', '#ffffff'];
  const WIDTHS = [110, 150, 220];
  const SHAPES = {
    process: { w: 150, h: 58, label: '▭ 处理' },
    decision: { w: 150, h: 86, label: '◇ 判断' },
    term: { w: 130, h: 48, label: '⬭ 起止' },
    circle: { w: 96, h: 96, label: '○ 节点' }
  };

  // ---------- 对外：内容判定 ----------
  function isFlowJSON(t) {
    if (typeof t !== 'string') return false;
    const s = t.trim();
    if (s.charAt(0) !== '{') return false;
    try { const o = JSON.parse(s); return !!(o && o.mode === 'flow' && Array.isArray(o.nodes)); }
    catch (e) { return false; }
  }

  function newDoc(name) {
    const d = {
      mode: 'flow', v: 1, name: name || '未命名流程图', nodes: [], edges: [],
      view: { zoom: 1, px: 0, py: 0 }
    };
    addNodeTo(d, 'start', '开始', 120, 120, 'term', '#e6f7ef');
    addNodeTo(d, 'p1', '第一步：具体做什么', 120, 260, 'process', '#e8f0fe');
    addNodeTo(d, 'end', '结束', 120, 400, 'term', '#fdecea');
    d.edges.push({ id: uid(), from: 'start', to: 'p1', fs: 'b', ts: 't' });
    d.edges.push({ id: uid(), from: 'p1', to: 'end', fs: 'b', ts: 't' });
    return d;
  }

  function addNodeTo(d, id, text, x, y, shape, fill) {
    const s = SHAPES[shape] || SHAPES.process;
    d.nodes.push({ id: id, text: text, x: x, y: y, w: s.w, h: s.h, shape: shape, fill: fill || '#ffffff' });
  }

  function uid() { return 'n' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3); }

  // ---------- 载入 / 退出 ----------
  function num(v, dv) { v = typeof v === 'number' ? v : parseFloat(v); return isFinite(v) ? v : dv; }

  // 补齐旧文件可能缺失的字段，避免坐标/尺寸为 NaN
  function normDoc(d) {
    d.nodes = (Array.isArray(d.nodes) ? d.nodes : []).filter(function (n) { return n && typeof n === 'object'; });
    d.edges = (Array.isArray(d.edges) ? d.edges : []).filter(function (e) { return e && typeof e === 'object'; });
    d.nodes.forEach(function (n) {
      const s = SHAPES[n.shape] ? n.shape : 'process';
      n.shape = s;
      if (!n.id) n.id = uid();
      if (typeof n.text !== 'string') n.text = n.text == null ? '' : String(n.text);
      n.x = num(n.x, 0); n.y = num(n.y, 0);
      const w = num(n.w, 0), h = num(n.h, 0);
      n.w = w > 0 ? w : SHAPES[s].w;
      n.h = h > 0 ? h : SHAPES[s].h;
      if (typeof n.fill !== 'string' || !n.fill) n.fill = '#ffffff';
      n.collapsed = !!n.collapsed;
    });
    d.edges.forEach(function (e) {
      if (!e.id) e.id = uid();
      if (!e.fs) e.fs = 'b';
      if (!e.ts) e.ts = 't';
    });
    return d;
  }

  function load(text) {
    let o = null;
    try { o = JSON.parse(text); } catch (e) { o = null; }
    if (!o || o.mode !== 'flow') return false;
    doc = normDoc(o);
    if (nudgeTimer) { clearTimeout(nudgeTimer); nudgeTimer = null; }
    const v = doc.view || {};
    zoom = Math.min(3, Math.max(0.25, num(v.zoom, 1)));
    px = num(v.px, 0); py = num(v.py, 0);
    active = true; sel = null; selNodes = []; hist = []; hIdx = -1; needFit = true;
    ensureLayer();
    clearFindUI();
    layer.style.display = 'block';
    const c = document.getElementById('canvas');
    if (c) c.style.display = 'none';
    snap(true);
    return true;
  }

  function reset() {
    active = false; doc = null; sel = null; selNodes = []; drag = null; connect = null;
    spaceDown = false; spacePanned = false;
    clearFindUI();
    closeCtxMenu();
    closeBulkPanel();
    if (nudgeTimer) { clearTimeout(nudgeTimer); nudgeTimer = null; }
    closeExportMenu();
    if (marquee) { marquee.remove(); marquee = null; }
    if (closeEditor) closeEditor(false);
    if (tempPath) { tempPath.remove(); tempPath = null; }
    editing = false;
    if (layer) layer.style.display = 'none';
    if (svg) svg.style.cursor = '';
    const c = document.getElementById('canvas');
    if (c) c.style.display = '';
    const ed = document.getElementById('flow-inline');
    if (ed) ed.remove();
  }

  function serialize() {
    if (!doc) return '';
    doc.view = { zoom: zoom, px: px, py: py };
    return JSON.stringify(doc);
  }

  function placeholderRoot() {
    return { id: '__flow_root__', text: '', children: [], parent: null, x: 0, y: 0, width: 0, height: 0, subtreeH: 0, collapsed: false, _branchColor: null };
  }

  // ---------- 构建界面 ----------
  const CSS = '#flow-layer{position:absolute;top:0;left:0;right:0;bottom:0;display:none;background:#fbfcfe;z-index:6;overflow:hidden}' +
    '#flow-canvas{width:100%;height:100%;display:block}' +
    '#flow-toolbar{position:absolute;top:8px;left:10px;right:10px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;' +
    'background:rgba(255,255,255,.96);border:1px solid #dde3ec;border-radius:8px;padding:5px 8px;box-shadow:0 2px 8px rgba(0,0,0,.06);font-size:12px;z-index:10}' +
    '.ft-group{display:flex;gap:4px;align-items:center;padding-right:8px;border-right:1px solid #e6eaf1}' +
    '.ft-hint{color:#98a2b3;font-size:11px}' +
    '#flow-toolbar button{font:inherit;padding:3px 8px;border:1px solid #d5dbe5;background:#fff;border-radius:5px;cursor:pointer;color:#333}' +
    '#flow-toolbar button:hover{background:#eef4fd;border-color:#4a90d9}' +
    '#flow-colors i{display:inline-block;width:16px;height:16px;border-radius:4px;border:1px solid #c9d2e0;cursor:pointer}' +
    '.flow-node{cursor:move}.flow-shape{stroke:#93a1b5;stroke-width:1.4}' +
    '.flow-node.sel .flow-shape{stroke:#4a90d9;stroke-width:2.2}' +
    '.flow-node.multi .flow-shape{stroke:#f59e0b;stroke-width:2.4}' +
    '.flow-marquee{fill:rgba(74,144,217,.10);stroke:#4a90d9;stroke-width:1;stroke-dasharray:5 4;pointer-events:none}' +
    '#flow-selinfo{color:#4a90d9;font-size:11px;font-weight:600}' +
    '.flow-text{font-size:13px;fill:#2b3445;font-family:"Microsoft YaHei","PingFang SC",sans-serif;pointer-events:none;user-select:none}' +
    '.flow-port{fill:#fff;stroke:#4a90d9;stroke-width:1.5;opacity:0;transition:opacity .12s;cursor:crosshair}' +
    '.flow-node:hover .flow-port,.flow-node.sel .flow-port{opacity:1}' +
    '.flow-edge{cursor:pointer}.flow-edge-line{fill:none;stroke:#7a8699;stroke-width:1.8}' +
    '.flow-edge-line.temp{stroke:#4a90d9;stroke-dasharray:4 3}' +
    '.flow-edge.sel .flow-edge-line{stroke:#4a90d9;stroke-width:2.4}' +
    '.flow-edge-label{font-size:11px;fill:#6b7789;text-anchor:middle;paint-order:stroke;stroke:#fbfcfe;stroke-width:3px;stroke-linejoin:round}' +
    '.flow-node.collapsed .flow-shape{stroke-dasharray:7 4}' +
    '.flow-node.hit .flow-shape{stroke:#f59e0b;stroke-width:3.2;filter:drop-shadow(0 0 5px rgba(245,158,11,.9))}' +
    '.flow-node.hit.cur .flow-shape{stroke:#e11d48;stroke-width:3.8}' +
    '.flow-badge circle{fill:#fff;stroke:#9aa7ba;stroke-width:1.2}' +
    '.flow-badge text{font-size:9.5px;fill:#5b6472;text-anchor:middle;font-family:"Microsoft YaHei","PingFang SC",sans-serif;pointer-events:none;user-select:none}' +
    '#flow-search{display:none;width:120px;padding:3px 6px;font:inherit;font-size:12px;border:1px solid #d5dbe5;border-radius:5px;outline:none}' +
    '#flow-search:focus{border-color:#4a90d9}' +
    '#flow-search-count{color:#98a2b3;font-size:11px;white-space:nowrap}' +
    '#flow-findwrap .fnav{display:none;padding:3px 5px}' +
    '.flow-menu{position:fixed;z-index:40;background:#fff;border:1px solid #d5dbe5;border-radius:8px;' +
    'box-shadow:0 8px 24px rgba(0,0,0,.16);padding:4px;min-width:152px;font-size:12px;color:#333}' +
    '.flow-menu .mi{padding:6px 10px;border-radius:5px;cursor:pointer;white-space:nowrap}' +
    '.flow-menu .mi:hover{background:#eef4fd}' +
    '.flow-menu .sep{height:1px;background:#e6eaf1;margin:4px 2px}' +
    '.flow-menu .swatches{display:flex;gap:4px;padding:3px 10px 5px}' +
    '.flow-menu .swatches i{display:block;width:16px;height:16px;border-radius:4px;border:1px solid #c9d2e0;cursor:pointer}' +
    '#flow-bulk-mask{position:fixed;left:0;top:0;right:0;bottom:0;background:rgba(15,23,42,.28);z-index:35;' +
    'display:flex;align-items:center;justify-content:center}' +
    '#flow-bulk-mask .bx{width:460px;max-width:92vw;background:#fff;border-radius:10px;box-shadow:0 12px 40px rgba(0,0,0,.22);' +
    'padding:14px 16px;font-size:13px;color:#2b3445;font-family:"Microsoft YaHei","PingFang SC",sans-serif}' +
    '#flow-bulk-mask .bx h4{margin:0 0 6px;font-size:13px;font-weight:600}' +
    '#flow-bulk-mask .tip{color:#98a2b3;font-size:11px;line-height:1.6;margin-bottom:8px}' +
    '#flow-bulk-mask textarea{width:100%;height:180px;box-sizing:border-box;border:1px solid #d5dbe5;border-radius:6px;' +
    'padding:8px;font:13px/1.6 Consolas,"Microsoft YaHei",monospace;resize:vertical;outline:none;color:#2b3445}' +
    '#flow-bulk-mask textarea:focus{border-color:#4a90d9}' +
    '#flow-bulk-mask .row{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}' +
    '#flow-bulk-mask button{font:inherit;padding:4px 12px;border:1px solid #d5dbe5;background:#fff;border-radius:5px;cursor:pointer;color:#333}' +
    '#flow-bulk-mask button.pri{background:#4a90d9;border-color:#4a90d9;color:#fff}';

  function injectCSS() {
    if (document.getElementById('flow-style')) return;
    const st = document.createElement('style');
    st.id = 'flow-style';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  function ensureLayer() {
    if (layer) return;
    const vp = document.getElementById('viewport');
    if (!vp) return;
    injectCSS();
    layer = document.createElement('div');
    layer.id = 'flow-layer';
    layer.innerHTML =
      '<div id="flow-toolbar">' +
      '<span class="ft-group">' + Object.keys(SHAPES).map(function (k) {
        return '<button data-add="' + k + '" title="新增' + SHAPES[k].label.replace(/^[^\s]+\s/, '') + '节点">' + SHAPES[k].label + '</button>';
      }).join('') + '</span>' +
      '<span class="ft-group"><button data-act="child" title="给选中节点加子节点（Tab）">＋子节点</button>' +
      '<button data-act="sib" title="在选中节点下方加同级节点（Enter）">＋同级</button></span>' +
      '<span class="ft-group"><button data-act="fold" title="折叠/展开选中节点的整棵子树（空格）">⊟ 折叠/展开</button>' +
      '<button data-act="up" title="与上一个同级节点交换位置（Alt+↑）">↑同级</button>' +
      '<button data-act="down" title="与下一个同级节点交换位置（Alt+↓）">↓同级</button></span>' +
      '<span class="ft-group"><button data-act="copy" title="复制选中节点及其整棵子树（Ctrl+C）">⧉ 复制</button>' +
      '<button data-act="cut" title="剪切选中节点及其整棵子树（Ctrl+X）">✂ 剪切</button>' +
      '<button data-act="paste" title="粘贴到画布（Ctrl+V）">📋 粘贴</button></span>' +
      '<span class="ft-group" id="flow-findwrap"><button data-act="find" title="搜索节点文字（Ctrl+F）">🔍 搜索</button>' +
      '<input id="flow-search" type="text" placeholder="搜索节点…" autocomplete="off">' +
      '<button data-act="fprev" class="fnav" title="上一个（Shift+Enter）">▲</button>' +
      '<button data-act="fnext" class="fnav" title="下一个（Enter）">▼</button>' +
      '<span id="flow-search-count"></span></span>' +
      '<span class="ft-group" id="flow-colors">' + COLORS.map(function (c) {
        return '<i data-color="' + c + '" style="background:' + c + '"></i>';
      }).join('') + '</span>' +
      '<span class="ft-group"><button data-act="bulk" title="批量插入：粘贴多行结构文本，按行首 Tab / — 自动生成节点树">⌸ 批量插入</button>' +
      '<button data-act="branchcolor" title="按根节点分支自动配色（再次点击轮换起始色）">🎨 配色</button>' +
      '<button data-act="width" id="flow-width-btn" title="节点宽度在 窄 110 / 标准 150 / 宽 220 之间循环（多选批量）">⇔ 宽150</button></span>' +
      '<span class="ft-group"><button data-act="layout" title="自动整理成上下分层">⇅ 整理</button>' +
      '<button data-act="tree" title="按父子关系整理成向右生长的树">⇉ 树状</button>' +
      '<button data-act="fit" title="适应窗口">⤢ 适应</button>' +
      '<button data-act="reset" title="回到 100%">1:1</button></span>' +
      '<span class="ft-group"><button data-act="undo" title="撤销">↶</button><button data-act="redo" title="重做">↷</button>' +
      '<button data-act="del" title="删除选中（Delete）">🗑</button></span>' +
      '<span class="ft-group"><button data-act="demo" title="载入示例流程图">📚 示例</button>' +
      '<button data-act="export" title="导出为 PNG 图片 / SVG 矢量图（不含网格与选中效果）">⬇ 导出</button></span>' +
      '<span id="flow-selinfo"></span>' +
      '<span class="ft-hint">双击改名 · 右键单击 = 菜单 · 拖圆点连线 · 中键 / 右键拖 / 空格+左键 = 平移 · 空白左键拖 = 框选 · Shift+点 = 多选 · Tab 加子节点 · Enter 加同级 · 空格 = 折叠/展开 · Ctrl+C/X/V = 复制剪切粘贴 · Alt+↑↓ = 同级换位 · Ctrl+F = 搜索 · 方向键微调(Shift 1px) · 导出 PNG/SVG</span>' +
      '</div>' +
      '<svg id="flow-canvas"><defs>' +
      '<pattern id="flowGrid" width="20" height="20" patternUnits="userSpaceOnUse">' +
      '<circle cx="1" cy="1" r="1" fill="#d8dee9"></circle></pattern>' +
      '<marker id="flowArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">' +
      '<path d="M0,0 L10,5 L0,10 z" fill="#7a8699"></path></marker>' +
      '</defs><g id="flow-world"></g></svg>';
    vp.appendChild(layer);
    svg = layer.querySelector('#flow-canvas');
    world = layer.querySelector('#flow-world');
    toolbar = layer.querySelector('#flow-toolbar');
    bindEvents();
  }

  function bindEvents() {
    if (bound) return; bound = true;
    toolbar.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    toolbar.addEventListener('click', function (e) {
      const c = e.target.closest('[data-color]');
      if (c) { applyColor(c.getAttribute('data-color')); return; }
      const b = e.target.closest('button'); if (!b) return;
      const add = b.getAttribute('data-add');
      if (add) { addNodeAtCenter(add); return; }
      const act = b.getAttribute('data-act');
      if (act === 'fit') fit();
      else if (act === 'reset') { zoom = 1; px = 0; py = 0; draw(); commitView(); }
      else if (act === 'undo') undo();
      else if (act === 'redo') redo();
      else if (act === 'del') delSel();
      else if (act === 'layout') autoLayout();
      else if (act === 'tree') treeLayout();
      else if (act === 'child') addChild();
      else if (act === 'sib') addSibling();
      else if (act === 'fold') toggleCollapse();
      else if (act === 'up') moveSibling(-1);
      else if (act === 'down') moveSibling(1);
      else if (act === 'copy') copySel(false);
      else if (act === 'cut') copySel(true);
      else if (act === 'paste') pasteSel();
      else if (act === 'find') { if (find.on) closeFind(); else openFind(); }
      else if (act === 'fnext') goFind(1);
      else if (act === 'fprev') goFind(-1);
      else if (act === 'demo') showDemoMenu(b);
      else if (act === 'export') showExportMenu(b);
      else if (act === 'bulk') openBulkPanel();
      else if (act === 'branchcolor') colorBranches();
      else if (act === 'width') cycleWidth();
    });

    const fin = layer.querySelector('#flow-search');
    if (fin) {
      fin.addEventListener('input', function () { find.q = fin.value; runFind(true); });
      fin.addEventListener('keydown', function (e) {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); goFind(e.shiftKey ? -1 : 1); }
        else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
      });
    }

    svg.addEventListener('wheel', function (e) {
      if (!active) return;
      e.preventDefault();
      const r = svg.getBoundingClientRect();
      const mx = e.clientX - r.left, my = e.clientY - r.top;
      const k = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      const nz = Math.min(3, Math.max(0.25, zoom * k));
      px = mx - (mx - px) * (nz / zoom);
      py = my - (my - py) * (nz / zoom);
      zoom = nz;
      draw();
      commitView();
      closeCtxMenu();
    }, { passive: false });

    svg.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    svg.addEventListener('dblclick', onDbl);
    svg.addEventListener('contextmenu', function (e) { if (active) e.preventDefault(); });

    document.addEventListener('keyup', function (e) {
      if (e.code === 'Space' || e.key === ' ') {
        const tap = spaceDown && !spacePanned;
        spaceDown = false; spacePanned = false; updateCursor();
        if (!tap || !active || editing) return;
        const tag = (e.target && e.target.tagName) || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;
        if (selNodes.length) { e.preventDefault(); toggleCollapse(); }
      }
    }, true);
    window.addEventListener('blur', function () { spaceDown = false; spacePanned = false; updateCursor(); });

    document.addEventListener('keydown', function (e) {
      if (!active || editing) return;
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target.isContentEditable) return;
      if (e.code === 'Space' || e.key === ' ') {
        if (!spaceDown) { spaceDown = true; spacePanned = false; }
        updateCursor(); e.preventDefault(); return;
      }
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); e.stopImmediatePropagation(); undo(); return; }
      if (ctrl && (e.key === 'y' || e.key === 'Y')) { e.preventDefault(); e.stopImmediatePropagation(); redo(); return; }
      if (ctrl) {
        const k = e.key.toLowerCase();
        if (k === 'c') { e.preventDefault(); e.stopImmediatePropagation(); copySel(false); return; }
        if (k === 'x') { e.preventDefault(); e.stopImmediatePropagation(); copySel(true); return; }
        if (k === 'v') { e.preventDefault(); e.stopImmediatePropagation(); pasteSel(); return; }
        if (k === 'f') { e.preventDefault(); e.stopImmediatePropagation(); openFind(); return; }
      }
      if (e.key.indexOf('Arrow') === 0 && selNodes.length) {
        if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
          e.preventDefault(); e.stopImmediatePropagation();
          moveSibling(e.key === 'ArrowUp' ? -1 : 1);
          return;
        }
        const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
        if (dir) {
          e.preventDefault(); e.stopImmediatePropagation();
          const step = e.shiftKey ? 1 : 10;
          nudge(dir[0] * step, dir[1] * step);
          return;
        }
      }
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); e.stopImmediatePropagation(); delSel(); return; }
      if (e.key === 'Tab' && selNodes.length && tag !== 'BUTTON' && tag !== 'SELECT') {
        e.preventDefault(); e.stopImmediatePropagation(); addChild(); return;
      }
      if (e.key === 'Enter' && selNodes.length && tag !== 'BUTTON' && tag !== 'SELECT') {
        e.preventDefault(); e.stopImmediatePropagation(); addSibling(); return;
      }
      if (e.key === 'Escape') {
        if (ctxMenu) { closeCtxMenu(); e.stopImmediatePropagation(); return; }
        if (exportMenu) { closeExportMenu(); e.stopImmediatePropagation(); return; }
        if (find.on) { closeFind(); e.stopImmediatePropagation(); return; }
        sel = null; selNodes = []; draw(); e.stopImmediatePropagation(); return;
      }
      if (e.key === '=' || e.key === '+') { e.preventDefault(); e.stopImmediatePropagation(); zoomBy(1.2); return; }
      if (e.key === '-') { e.preventDefault(); e.stopImmediatePropagation(); zoomBy(1 / 1.2); return; }
      if (e.key === '0') { e.preventDefault(); e.stopImmediatePropagation(); fit(); return; }
    }, true);
  }

  function updateCursor() {
    if (!svg) return;
    svg.style.cursor = spaceDown ? 'grab' : '';
  }

  // ---------- 坐标 ----------
  function toWorld(clientX, clientY) {
    const r = svg.getBoundingClientRect();
    return { x: (clientX - r.left - px) / zoom, y: (clientY - r.top - py) / zoom };
  }
  function centerWorld() {
    const r = svg.getBoundingClientRect();
    return { x: (r.width / 2 - px) / zoom, y: (r.height / 2 - py) / zoom };
  }

  // ---------- 绘制 ----------
  function draw() {
    if (!active || !doc) return;
    world.setAttribute('transform', 'translate(' + px + ',' + py + ') scale(' + zoom + ')');
    world.innerHTML = '';
    const grid = document.createElementNS(NS, 'rect');
    grid.setAttribute('x', '-20000'); grid.setAttribute('y', '-20000');
    grid.setAttribute('width', '40000'); grid.setAttribute('height', '40000');
    grid.setAttribute('fill', 'url(#flowGrid)');
    grid.setAttribute('data-bg', '1');
    world.appendChild(grid);

    const hid = hiddenSet();
    doc.edges.forEach(function (ed) {
      if (hid[ed.from] || hid[ed.to]) return;
      const g = edgeEl(ed);
      if (g) world.appendChild(g);
    });

    doc.nodes.forEach(function (n) { if (hid[n.id]) return; world.appendChild(nodeEl(n)); });
    updateSelInfo();
    updateFindCount();
  }

  // plain=true 时用于导出：不带选中样式
  function edgeEl(ed, plain) {
    const a = byId(ed.from), b = byId(ed.to);
    if (!a || !b) return null;
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('data-edge', ed.id);
    g.setAttribute('class', 'flow-edge' + (!plain && sel && sel.type === 'edge' && sel.id === ed.id ? ' sel' : ''));
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', edgePath(a, b, ed.fs || 'r', ed.ts || 'l'));
    p.setAttribute('class', 'flow-edge-line');
    p.setAttribute('marker-end', 'url(#flowArrow)');
    g.appendChild(p);
    if (ed.label) {
      const t = document.createElementNS(NS, 'text');
      const mid = edgeMid(a, b, ed.fs || 'r', ed.ts || 'l');
      t.setAttribute('x', mid.x); t.setAttribute('y', mid.y - 4);
      t.setAttribute('class', 'flow-edge-label');
      t.textContent = ed.label;
      g.appendChild(t);
    }
    return g;
  }

  function updateSelInfo() {
    const el = document.getElementById('flow-selinfo');
    if (el) el.textContent = selNodes.length ? '已选 ' + selNodes.length + ' 个' : '';
    updateWidthBtn();
  }

  function byId(id) { return doc.nodes.find(function (n) { return n.id === id; }); }

  function nodeEl(n) {
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('data-node', n.id);
    g.setAttribute('transform', 'translate(' + n.x + ',' + n.y + ')');
    g.setAttribute('class', nodeClass(n.id));

    const sh = document.createElementNS(NS, 'path');
    sh.setAttribute('d', shapePath(n));
    sh.setAttribute('fill', n.fill || '#fff');
    sh.setAttribute('class', 'flow-shape');
    g.appendChild(sh);

    const tb = textArea(n);
    if (wrapLines(n.text || '', tb.maxW).length > tb.maxLines) {
      const ti = document.createElementNS(NS, 'title');
      ti.textContent = n.text || '';
      g.appendChild(ti);
    }
    const lines = wrap(n.text || '', tb.maxW, tb.maxLines);
    const lh = 16;
    const startY = n.h / 2 - (lines.length - 1) * lh / 2 + 4;
    lines.forEach(function (ln, i) {
      const t = document.createElementNS(NS, 'text');
      t.setAttribute('x', n.w / 2); t.setAttribute('y', startY + i * lh);
      t.setAttribute('text-anchor', 'middle');
      t.setAttribute('class', 'flow-text');
      t.textContent = ln;
      g.appendChild(t);
    });

    ['t', 'r', 'b', 'l'].forEach(function (side) {
      const a = anchor(n, side);
      const c = document.createElementNS(NS, 'circle');
      c.setAttribute('cx', a.x - n.x); c.setAttribute('cy', a.y - n.y); c.setAttribute('r', 4.5);
      c.setAttribute('class', 'flow-port'); c.setAttribute('data-port', side);
      g.appendChild(c);
    });

    // 折叠标记：右下角小圆；折叠时显示被隐藏的后代数量
    if (hasKids(n.id)) {
      const cnt = n.collapsed ? descendants(n.id).length : 0;
      const bg = document.createElementNS(NS, 'g');
      bg.setAttribute('class', 'flow-badge');
      const dc = document.createElementNS(NS, 'circle');
      dc.setAttribute('cx', n.w - 3); dc.setAttribute('cy', n.h - 3); dc.setAttribute('r', 9.5);
      bg.appendChild(dc);
      const dt = document.createElementNS(NS, 'text');
      dt.setAttribute('x', n.w - 3); dt.setAttribute('y', n.h + 0.5);
      dt.textContent = n.collapsed ? ('+' + (cnt > 99 ? '99' : cnt)) : '▾';
      bg.appendChild(dt);
      g.appendChild(bg);
    }
    return g;
  }

  function nodeClass(id) {
    const on = selNodes.indexOf(id) >= 0;
    let c = 'flow-node' + (on ? ' sel' : '') + (on && selNodes.length > 1 ? ' multi' : '');
    const n = byId(id);
    if (n && n.collapsed) c += ' collapsed';
    if (find.hits.indexOf(id) >= 0) {
      c += ' hit';
      if (find.idx >= 0 && find.hits[find.idx] === id) c += ' cur';
    }
    return c;
  }

  function shapePath(n) {
    const w = n.w, h = n.h, r = 10;
    if (n.shape === 'decision') return 'M' + (w / 2) + ',0 L' + w + ',' + (h / 2) + ' L' + (w / 2) + ',' + h + ' L0,' + (h / 2) + ' Z';
    if (n.shape === 'circle') return 'M' + (w / 2) + ',0 A' + (w / 2) + ',' + (h / 2) + ' 0 1,0 ' + (w / 2 + 0.01) + ',0 Z';
    if (n.shape === 'term') { const rr = h / 2; return roundRect(0, 0, w, h, rr); }
    return roundRect(0, 0, w, h, r);
  }
  function roundRect(x, y, w, h, r) {
    return 'M' + (x + r) + ',' + y + ' H' + (x + w - r) + ' Q' + (x + w) + ',' + y + ' ' + (x + w) + ',' + (y + r) +
      ' V' + (y + h - r) + ' Q' + (x + w) + ',' + (y + h) + ' ' + (x + w - r) + ',' + (y + h) +
      ' H' + (x + r) + ' Q' + x + ',' + (y + h) + ' ' + x + ',' + (y + h - r) +
      ' V' + (y + r) + ' Q' + x + ',' + y + ' ' + (x + r) + ',' + y + ' Z';
  }

  function anchor(n, side) {
    const cx = n.x + n.w / 2, cy = n.y + n.h / 2;
    if (side === 'r') return { x: n.x + n.w, y: cy };
    if (side === 'l') return { x: n.x, y: cy };
    if (side === 't') return { x: cx, y: n.y };
    return { x: cx, y: n.y + n.h };
  }

  function edgePath(a, b, fs, ts) {
    const A = anchor(a, fs), B = anchor(b, ts);
    const horiz = function (s) { return s === 'l' || s === 'r'; };
    if (horiz(fs) && horiz(ts)) {
      let mx;
      if (fs === 'r' && ts === 'l' && B.x < A.x) mx = Math.max(A.x, B.x) + 30;
      else mx = (A.x + B.x) / 2;
      return 'M' + A.x + ',' + A.y + ' L' + mx + ',' + A.y + ' L' + mx + ',' + B.y + ' L' + B.x + ',' + B.y;
    }
    if (!horiz(fs) && !horiz(ts)) {
      let my;
      if (fs === 'b' && ts === 't' && B.y < A.y) my = Math.max(A.y, B.y) + 30;
      else my = (A.y + B.y) / 2;
      return 'M' + A.x + ',' + A.y + ' L' + A.x + ',' + my + ' L' + B.x + ',' + my + ' L' + B.x + ',' + B.y;
    }
    if (horiz(fs)) return 'M' + A.x + ',' + A.y + ' L' + B.x + ',' + A.y + ' L' + B.x + ',' + B.y;
    return 'M' + A.x + ',' + A.y + ' L' + A.x + ',' + B.y + ' L' + B.x + ',' + B.y;
  }

  function edgeMid(a, b, fs, ts) {
    const A = anchor(a, fs), B = anchor(b, ts);
    const horiz = function (s) { return s === 'l' || s === 'r'; };
    if (horiz(fs) && horiz(ts)) {
      let mx;
      if (fs === 'r' && ts === 'l' && B.x < A.x) mx = Math.max(A.x, B.x) + 30; else mx = (A.x + B.x) / 2;
      return { x: mx, y: (A.y + B.y) / 2 };
    }
    if (!horiz(fs) && !horiz(ts)) {
      let my;
      if (fs === 'b' && ts === 't' && B.y < A.y) my = Math.max(A.y, B.y) + 30; else my = (A.y + B.y) / 2;
      return { x: (A.x + B.x) / 2, y: my };
    }
    if (horiz(fs)) return { x: (A.x + B.x) / 2, y: A.y };
    return { x: A.x, y: (A.y + B.y) / 2 };
  }

  function wrapLines(text, maxW) {
    const out = [];
    String(text || '').split('\n').forEach(function (para) {
      let line = '', w = 0;
      for (const ch of para) {
        const cw = /[\u4e00-\u9fa5]/.test(ch) ? 13 : 7.2;
        if (w + cw > maxW && line) { out.push(line); line = ch; w = cw; }
        else { line += ch; w += cw; }
      }
      out.push(line);
    });
    return out;
  }

  function wrap(text, maxW, maxLines) {
    const out = wrapLines(text, maxW);
    if (out.length <= maxLines) return out;
    const kept = out.slice(0, maxLines);
    kept[maxLines - 1] = kept[maxLines - 1].replace(/.$/, '…');
    return kept;
  }

  // 按形状内接区域估算可用文字区，避免文字画到形状外
  function textArea(n) {
    if (n.shape === 'decision') return { maxW: n.w * 0.55, maxLines: Math.max(1, Math.floor(n.h * 0.5 / 16)) };
    if (n.shape === 'circle') return { maxW: n.w * 0.7, maxLines: Math.max(1, Math.floor(n.h * 0.7 / 16)) };
    return { maxW: n.w - 18, maxLines: Math.max(1, Math.floor((n.h - 8) / 16)) };
  }

  // ---------- 交互 ----------
  function onDown(e) {
    if (!active) return;
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    if (editing) finishEditing();
    // 点画布后让工具栏按钮失焦，否则 Tab/Enter 会被按钮吃掉
    if (document.activeElement && document.activeElement.tagName === 'BUTTON' && document.activeElement.blur) {
      document.activeElement.blur();
    }
    // 平移：中键 / 右键 / 空格+左键（右键位移 <4px 视为单击，抬起后弹右键菜单）
    if (e.button === 1 || e.button === 2 || (e.button === 0 && spaceDown)) {
      if (e.button === 0) spacePanned = true;
      if (e.button === 2) {
        closeCtxMenu();
        const el0 = document.elementFromPoint(e.clientX, e.clientY) || e.target;
        const g0 = el0.closest ? el0.closest('[data-node]') : null;
        const id0 = g0 ? g0.getAttribute('data-node') : null;
        // 右键落在未选中的节点上时先选中它，菜单里的操作才有目标
        if (id0 && selNodes.indexOf(id0) < 0) { selNodes = [id0]; sel = { type: 'node', id: id0 }; paintSel(); }
      }
      drag = { kind: 'pan', button: e.button, sx: e.clientX, sy: e.clientY, ox: px, oy: py };
      svg.style.cursor = 'grabbing';
      e.preventDefault();
      return;
    }
    // 提交编辑可能触发重绘，这里重新取一次当前坐标下的真实元素
    const hit = document.elementFromPoint(e.clientX, e.clientY) || e.target;
    const port = hit.closest ? hit.closest('[data-port]') : null;
    const nodeG = hit.closest ? hit.closest('[data-node]') : null;
    const edgeG = hit.closest ? hit.closest('[data-edge]') : null;

    if (port && nodeG) {
      const id = nodeG.getAttribute('data-node');
      connect = { from: id, side: port.getAttribute('data-port') };
      tempPath = document.createElementNS(NS, 'path');
      tempPath.setAttribute('class', 'flow-edge-line temp');
      tempPath.setAttribute('marker-end', 'url(#flowArrow)');
      tempPath.setAttribute('pointer-events', 'none');
      world.appendChild(tempPath);
      if (selNodes.indexOf(id) < 0) { selNodes = [id]; sel = { type: 'node', id: id }; paintSel(); }
      try { svg.setPointerCapture(e.pointerId); } catch (err) { }
      e.preventDefault();
      return;
    }
    if (nodeG) {
      const id = nodeG.getAttribute('data-node');
      const n = byId(id);
      if (!n) return;
      // 右键点节点：选中它并走"平移"分支，抬起时若没移动就弹菜单（与空白处右键一致）
      if (e.button === 2) {
        if (selNodes.indexOf(id) < 0) { selNodes = [id]; sel = { type: 'node', id: id }; paintSel(); }
        drag = { kind: 'pan', sx: e.clientX, sy: e.clientY, ox: px, oy: py, button: 2 };
        e.preventDefault(); return;
      }
      if (e.shiftKey) {
        const i = selNodes.indexOf(id);
        if (i >= 0) {
          selNodes.splice(i, 1);
          if (sel && sel.type === 'node' && sel.id === id) {
            sel = selNodes.length ? { type: 'node', id: selNodes[selNodes.length - 1] } : null;
          }
        } else {
          selNodes.push(id); sel = { type: 'node', id: id };
        }
        paintSel();
        e.preventDefault();
        return;
      }
      if (selNodes.indexOf(id) < 0) {
        selNodes = [id]; sel = { type: 'node', id: id }; paintSel();
      } else {
        sel = { type: 'node', id: id };
      }
      const p0 = toWorld(e.clientX, e.clientY);
      const ids = selNodes.slice();
      drag = {
        kind: 'node', p0: p0, moved: false,
        orig: ids.map(function (x) { const q = byId(x); return { id: x, x: q.x, y: q.y }; })
      };
      e.preventDefault();
      return;
    }
    if (edgeG) {
      const id = edgeG.getAttribute('data-edge');
      sel = { type: 'edge', id: id }; selNodes = [];
      paintSel();
      e.preventDefault();
      return;
    }
    // 空白处左键拖动 = 框选（Shift 追加）
    if (!e.shiftKey) { sel = null; selNodes = []; paintSel(); }
    drag = { kind: 'box', sx: e.clientX, sy: e.clientY, add: !!e.shiftKey, moved: false };
    if (!marquee) {
      marquee = document.createElementNS(NS, 'rect');
      marquee.setAttribute('class', 'flow-marquee');
      svg.appendChild(marquee);
    }
    marquee.style.display = '';
    e.preventDefault();
  }

  // 只切换选中样式，不重建 DOM（否则双击的目标元素会被替换，dblclick 不会触发）
  function paintSel() {
    if (!world) return;
    for (let i = 0; i < world.children.length; i++) {
      const el = world.children[i];
      const nid = el.getAttribute ? el.getAttribute('data-node') : null;
      if (nid != null) { el.setAttribute('class', nodeClass(nid)); continue; }
      const eid = el.getAttribute ? el.getAttribute('data-edge') : null;
      if (eid != null) el.setAttribute('class', 'flow-edge' + (sel && sel.type === 'edge' && sel.id === eid ? ' sel' : ''));
    }
    updateSelInfo();
  }

  function onMove(e) {
    if (!active) return;
    if (connect && tempPath) {
      const n = byId(connect.from);
      const p = toWorld(e.clientX, e.clientY);
      const A = anchor(n, connect.side);
      tempPath.setAttribute('d', 'M' + A.x + ',' + A.y + ' L' + p.x + ',' + p.y);
      return;
    }
    if (!drag) return;
    if (drag.kind === 'pan') {
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      // 右键按下后的小幅抖动不算平移，避免单击菜单前画面漂移
      if (drag.button === 2 && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
      px = drag.ox + dx;
      py = drag.oy + dy;
      draw();
      return;
    }
    if (drag.kind === 'box') {
      const r = svg.getBoundingClientRect();
      const x = Math.min(drag.sx, e.clientX) - r.left;
      const y = Math.min(drag.sy, e.clientY) - r.top;
      marquee.setAttribute('x', x); marquee.setAttribute('y', y);
      marquee.setAttribute('width', Math.abs(e.clientX - drag.sx));
      marquee.setAttribute('height', Math.abs(e.clientY - drag.sy));
      if (Math.abs(e.clientX - drag.sx) > 3 || Math.abs(e.clientY - drag.sy) > 3) drag.moved = true;
      return;
    }
    if (drag.kind === 'node') {
      const p = toWorld(e.clientX, e.clientY);
      const dx = Math.round((p.x - drag.p0.x) / SNAP) * SNAP;
      const dy = Math.round((p.y - drag.p0.y) / SNAP) * SNAP;
      let changed = false;
      drag.orig.forEach(function (o) {
        const n = byId(o.id); if (!n) return;
        const nx = o.x + dx, ny = o.y + dy;
        if (nx !== n.x || ny !== n.y) { n.x = nx; n.y = ny; changed = true; }
      });
      if (changed) { drag.moved = true; draw(); }
    }
  }

  function onUp(e) {
    if (!active) return;
    if (connect) {
      const from = connect.from, side = connect.side;
      connect = null;
      if (tempPath) { tempPath.remove(); tempPath = null; }
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const tgt = el && el.closest ? el.closest('[data-node]') : null;
      if (tgt) {
        const to = tgt.getAttribute('data-node');
        if (to === from) { /* 自连忽略 */ }
        else if (hasEdge(from, to)) { toast('这两个节点之间已经有连线了'); }
        else {
          doc.edges.push({ id: uid(), from: from, to: to, fs: side, ts: opposite(side) });
          snap(); markDirty();
        }
      }
      draw();
      return;
    }
    if (drag && drag.kind === 'node' && drag.moved) { snap(); markDirty(); }
    if (drag && drag.kind === 'pan') {
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      const isClick = Math.abs(dx) < 4 && Math.abs(dy) < 4;
      svg.style.cursor = spaceDown ? 'grab' : '';
      if (drag.button === 2 && isClick) showCtxMenu(e.clientX, e.clientY);
      else commitView();
    }
    if (drag && drag.kind === 'box') {
      if (marquee) marquee.style.display = 'none';
      if (drag.moved) {
        const a = toWorld(Math.min(drag.sx, e.clientX), Math.min(drag.sy, e.clientY));
        const b = toWorld(Math.max(drag.sx, e.clientX), Math.max(drag.sy, e.clientY));
        const hitIds = visibleNodes().filter(function (n) {
          return n.x < b.x && n.x + n.w > a.x && n.y < b.y && n.y + n.h > a.y;
        }).map(function (n) { return n.id; });
        let ids = hitIds;
        if (drag.add) {
          ids = selNodes.slice();
          hitIds.forEach(function (id) { if (ids.indexOf(id) < 0) ids.push(id); });
        }
        selNodes = ids;
        sel = ids.length ? { type: 'node', id: ids[ids.length - 1] } : null;
        paintSel();
      }
    }
    drag = null;
  }

  function opposite(side) { return { t: 'b', b: 't', l: 'r', r: 'l' }[side] || 'l'; }

  function onDbl(e) {
    if (!active) return;
    const hit = document.elementFromPoint(e.clientX, e.clientY) || e.target;
    const nodeG = hit.closest ? hit.closest('[data-node]') : null;
    if (nodeG) { editNode(nodeG.getAttribute('data-node')); return; }
    const edgeG = hit.closest ? hit.closest('[data-edge]') : null;
    if (edgeG) { editEdge(edgeG.getAttribute('data-edge')); return; }
    const p = toWorld(e.clientX, e.clientY);
    const id = addNodeAt('process', p.x, p.y, '新节点');
    selNodes = [id]; sel = { type: 'node', id: id };
    snap(); markDirty(); draw();
    setTimeout(function () { editNode(id); }, 30);
  }

  function editNode(id) {
    const n = byId(id); if (!n) return;
    openInline(n, function (val) {
      n.text = val; snap(); markDirty(); draw();
    });
  }

  function editEdge(id) {
    const ed = doc.edges.find(function (x) { return x.id === id; }); if (!ed) return;
    const a = byId(ed.from), b = byId(ed.to); if (!a || !b) return;
    const mid = edgeMid(a, b, ed.fs || 'r', ed.ts || 'l');
    const r = svg.getBoundingClientRect();
    const box = { x: r.left + mid.x * zoom + px - 70, y: r.top + mid.y * zoom + py - 16, w: 140, h: 32 };
    openTextarea(box, ed.label || '', function (val) {
      ed.label = val; snap(); markDirty(); draw();
    });
  }

  function openInline(n, cb) {
    const r = svg.getBoundingClientRect();
    const box = { x: r.left + n.x * zoom + px, y: r.top + n.y * zoom + py, w: n.w * zoom, h: n.h * zoom };
    openTextarea(box, n.text || '', cb, true);
  }

  function openTextarea(box, value, cb, multiline) {
    if (closeEditor) closeEditor(false);
    const old = document.getElementById('flow-inline'); if (old) old.remove();
    const ta = document.createElement('textarea');
    ta.id = 'flow-inline';
    ta.value = value;
    ta.style.cssText = 'position:fixed;left:' + box.x + 'px;top:' + box.y + 'px;width:' + Math.max(90, box.w) + 'px;height:' + Math.max(34, box.h) + 'px;z-index:9999;border:2px solid #4a90d9;border-radius:6px;padding:4px 6px;font-size:13px;line-height:1.4;text-align:center;resize:none;outline:none;box-shadow:0 4px 16px rgba(0,0,0,.15);font-family:inherit';
    document.body.appendChild(ta);
    editing = true;
    ta.focus(); ta.select();
    let done = false;
    function finish(ok) {
      if (done) return; done = true; editing = false;
      if (closeEditor === finish) closeEditor = null;
      const v = ta.value;
      if (ta.parentNode) ta.remove();
      if (ok) cb(v.replace(/\s+$/, ''));
      else draw();
    }
    closeEditor = finish;
    ta.addEventListener('blur', function () { finish(true); });
    ta.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Enter' && !multiline) { e.preventDefault(); finish(true); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
  }

  // 点击画布时先把正在编辑的内容提交掉（否则 preventDefault 会阻止 blur，编辑框关不掉）
  function finishEditing() { if (closeEditor) closeEditor(true); }

  // ---------- 编辑操作 ----------
  function addNodeAtCenter(shape) {
    const c = centerWorld();
    const id = addNodeAt(shape, c.x - 75, c.y - 30, shape === 'decision' ? '判断？' : '新节点');
    selNodes = [id]; sel = { type: 'node', id: id };
    snap(); markDirty(); draw();
    setTimeout(function () { editNode(id); }, 20);
  }

  function addNodeAt(shape, x, y, text) {
    const s = SHAPES[shape] || SHAPES.process;
    const n = { id: uid(), text: text, x: Math.round(x / SNAP) * SNAP, y: Math.round(y / SNAP) * SNAP, w: s.w, h: s.h, shape: shape, fill: '#ffffff' };
    doc.nodes.push(n);
    return n.id;
  }

  // ---------- 树状生长 ----------
  function primaryId() { return sel && sel.type === 'node' ? sel.id : (selNodes[0] || null); }

  function kidsOf(id) {
    const out = [];
    doc.edges.forEach(function (e) {
      if (e.from !== id || e.from === e.to) return;
      const n = byId(e.to);
      if (n && out.indexOf(n) < 0) out.push(n);
    });
    return out.sort(function (a, b) { return a.y - b.y; });
  }

  function parentOf(id) {
    const e = doc.edges.find(function (x) { return x.to === id && x.from !== x.to; });
    return e ? byId(e.from) : null;
  }

  function hasEdge(a, b) {
    return doc.edges.some(function (e) {
      return (e.from === a && e.to === b) || (e.from === b && e.to === a);
    });
  }

  // 在 (x,y) 放一个 w*h 的框，向下避让已有节点
  function freeY(x, y, w, h, ignore) {
    let yy = y, guard = 0;
    while (guard++ < 300 && doc.nodes.some(function (n) {
      return n.id !== ignore && x < n.x + n.w + 10 && x + w > n.x - 10 && yy < n.y + n.h + 10 && yy + h > n.y - 10;
    })) yy += 70;
    return yy;
  }

  function addChild() {
    const pid = primaryId();
    if (!pid) { toast('请先选中一个节点'); return; }
    const p = byId(pid); if (!p) return;
    if (p.collapsed) p.collapsed = false;   // 折叠状态下新增子节点会自动展开，避免新节点被藏起来
    const kids = kidsOf(pid);
    let y = p.y;
    if (kids.length) {
      let mb = -1e9;
      kids.forEach(function (k) { mb = Math.max(mb, k.y + k.h); });
      y = mb + 40;
    }
    const s = SHAPES.process;
    const x = p.x + p.w + 90;
    y = freeY(x, y, s.w, s.h, null);
    const n = { id: uid(), text: '新节点', x: Math.round(x / SNAP) * SNAP, y: Math.round(y / SNAP) * SNAP, w: s.w, h: s.h, shape: 'process', fill: p.fill || '#ffffff' };
    doc.nodes.push(n);
    doc.edges.push({ id: uid(), from: pid, to: n.id, fs: 'r', ts: 'l' });
    selNodes = [n.id]; sel = { type: 'node', id: n.id };
    snap(); markDirty(); draw();
    setTimeout(function () { editNode(n.id); }, 20);
  }

  function addSibling() {
    const cid = primaryId();
    if (!cid) { toast('请先选中一个节点'); return; }
    const cur = byId(cid); if (!cur) return;
    const par = parentOf(cid);
    const s = SHAPES.process;
    const x = cur.x;
    const y = freeY(x, cur.y + cur.h + 70, s.w, s.h, cid);
    const inherit = (par ? par.fill : cur.fill) || '#ffffff';
    const n = { id: uid(), text: '新节点', x: Math.round(x / SNAP) * SNAP, y: Math.round(y / SNAP) * SNAP, w: s.w, h: s.h, shape: 'process', fill: inherit };
    doc.nodes.push(n);
    if (par && !hasEdge(par.id, n.id)) doc.edges.push({ id: uid(), from: par.id, to: n.id, fs: 'b', ts: 't' });
    selNodes = [n.id]; sel = { type: 'node', id: n.id };
    snap(); markDirty(); draw();
    setTimeout(function () { editNode(n.id); }, 20);
  }

  function applyColor(c) {
    if (!selNodes.length) { toast('请先选中节点'); return; }
    let changed = false;
    selNodes.forEach(function (id) {
      const n = byId(id);
      if (n && n.fill !== c) { n.fill = c; changed = true; }
    });
    if (!changed) return;
    snap(); markDirty(); draw();
  }

  // ---------- 批量插入：结构文本 -> 节点树 ----------
  // 每行一个节点，行首 Tab / 「—」的个数表示层级，空格缩进按最小缩进量折算层级（兼容 2/4 空格）
  function parseOutline(text) {
    const rows = [];
    let unit = 0;
    String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n').forEach(function (line) {
      if (!line.trim()) return;
      let s = line, tabs = 0, spaces = 0, dash = 0;
      const ind = s.match(/^[\t ]+/);
      if (ind) {
        tabs = (ind[0].match(/\t/g) || []).length;
        spaces = (ind[0].match(/ /g) || []).length;
        s = s.slice(ind[0].length);
      }
      const dm = s.match(/^[—–\-]+[ \t]*/);
      if (dm) { dash = (dm[0].match(/[—–\-]/g) || []).length; s = s.slice(dm[0].length); }
      const txt = s.replace(/\s+$/, '');
      if (!txt) return;
      if (spaces > 0 && (!unit || spaces < unit)) unit = spaces;
      rows.push({ tabs: tabs, spaces: spaces, dash: dash, text: txt });
    });
    return rows.map(function (r) {
      const sp = r.spaces ? Math.max(1, Math.round(r.spaces / (unit || r.spaces))) : 0;
      return { level: r.tabs + r.dash + sp, text: r.text };
    });
  }

  function buildOutlineTree(items) {
    const roots = [], stack = [];
    items.forEach(function (it) {
      const node = { text: it.text, kids: [] };
      while (stack.length && stack[stack.length - 1].level >= it.level) stack.pop();
      if (stack.length) stack[stack.length - 1].node.kids.push(node);
      else roots.push(node);
      stack.push({ level: it.level, node: node });
    });
    return roots;
  }

  function insertOutline(text) {
    if (!doc) return false;
    const items = parseOutline(text);
    if (!items.length) { toast('请输入要插入的结构文本'); return false; }
    const par = selNodes.length ? byId(primaryId()) : null;
    if (par && par.collapsed) par.collapsed = false;

    // 建节点（坐标稍后统一算），return 新节点
    const made = [];
    function mk(t, depth) {
      const shape = (depth === 0 && !par) ? 'term' : 'process';
      const s = SHAPES[shape];
      const n = {
        id: uid(), text: t.text, x: 0, y: 0, w: s.w, h: s.h, shape: shape,
        fill: depth === 0 ? '#e6f7ef' : '#e8f0fe', _d: depth, _kids: []
      };
      made.push(n);
      t.kids.forEach(function (k) { n._kids.push(mk(k, depth + 1)); });
      return n;
    }
    const tops = buildOutlineTree(items).map(function (r) { return mk(r, 0); });

    // 局部树状布局：深度决定 x（同列取最宽），叶子顺序决定 y，与 treeLayout 的间距一致
    const maxW = {};
    made.forEach(function (n) { maxW[n._d] = Math.max(maxW[n._d] || 0, n.w); });
    const cols = {};
    let acc = 0;
    Object.keys(maxW).map(Number).sort(function (a, b) { return a - b; }).forEach(function (d) {
      cols[d] = acc; acc += maxW[d] + 90;
    });
    let cursor = 0;
    let top = 1e9, bot = -1e9;
    function place(n) {
      if (!n._kids.length) {
        n._ry = cursor;
        cursor += n.h + 40;
        return { top: n._ry, bot: n._ry + n.h };
      }
      let t1 = 1e9, b1 = -1e9;
      n._kids.forEach(function (k) {
        const sp = place(k);
        t1 = Math.min(t1, sp.top); b1 = Math.max(b1, sp.bot);
      });
      n._ry = (t1 + b1) / 2 - n.h / 2;
      return { top: Math.min(t1, n._ry), bot: Math.max(b1, n._ry + n.h) };
    }
    tops.forEach(function (n) {
      if (tops.length > 1) cursor += 30;
      const sp = place(n);
      top = Math.min(top, sp.top); bot = Math.max(bot, sp.bot);
    });
    const bh = Math.max(1, bot - top);
    made.forEach(function (n) { n._ry -= top; });

    // 落位：有选中节点就挂到它右侧，否则放到已有内容的右边空白处
    let baseX, baseY;
    if (par) {
      baseX = par.x + par.w + 90;
      baseY = par.y + par.h / 2 - bh / 2;
    } else if (doc.nodes.length) {
      let maxX = -1e9, minY = 1e9;
      doc.nodes.forEach(function (n) {
        maxX = Math.max(maxX, n.x + n.w);
        minY = Math.min(minY, n.y);
      });
      baseX = maxX + 90; baseY = minY;
    } else {
      baseX = 120; baseY = 100;
    }
    function hits(bx, by) {
      return made.some(function (n) {
        const x1 = bx + cols[n._d], y1 = by + n._ry;
        return doc.nodes.some(function (o) {
          return x1 < o.x + o.w + 10 && x1 + n.w + 10 > o.x && y1 < o.y + o.h + 10 && y1 + n.h + 10 > o.y;
        });
      });
    }
    let guard = 0;
    while (hits(baseX, baseY) && guard++ < 200) baseY += 70;

    made.forEach(function (n) {
      n.x = Math.round((baseX + cols[n._d]) / SNAP) * SNAP;
      n.y = Math.round((baseY + n._ry) / SNAP) * SNAP;
      delete n._d; delete n._ry;
    });
    let edgeCnt = 0;
    made.forEach(function (n) {
      const kids = n._kids; delete n._kids;
      doc.nodes.push(n);
      kids.forEach(function (k) {
        doc.edges.push({ id: uid(), from: n.id, to: k.id, fs: 'r', ts: 'l' });
        edgeCnt++;
      });
    });
    if (par) {
      doc.edges.push({ id: uid(), from: par.id, to: tops[0].id, fs: 'r', ts: 'l' });
      edgeCnt++;
    }
    selNodes = tops.map(function (n) { return n.id; });
    sel = { type: 'node', id: selNodes[selNodes.length - 1] };
    snap(); markDirty(); draw(); fit();
    toast('已插入 ' + made.length + ' 个节点、' + edgeCnt + ' 条连线');
    return true;
  }

  function closeBulkPanel() {
    if (bulkPanel) { bulkPanel.remove(); bulkPanel = null; }
  }

  function openBulkPanel() {
    if (!doc) return;
    if (bulkPanel) { closeBulkPanel(); return; }
    closeCtxMenu();
    const mask = document.createElement('div');
    mask.id = 'flow-bulk-mask';
    const bx = document.createElement('div');
    bx.className = 'bx';
    const h = document.createElement('h4');
    h.textContent = '批量插入 · 结构文本转节点树';
    const tip = document.createElement('div');
    tip.className = 'tip';
    tip.textContent = '每行一个节点；行首用 Tab 或「—」的个数表示层级（也支持 2/4 空格缩进）。有选中节点时整棵树挂到该节点下。Ctrl+Enter 直接插入。';
    const ta = document.createElement('textarea');
    ta.id = 'flow-bulk-text';
    ta.placeholder = '根节点\n—主题一\n——子项1\n——子项2\n—主题二';
    const row = document.createElement('div');
    row.className = 'row';
    const bc = document.createElement('button');
    bc.textContent = '取消';
    const bo = document.createElement('button');
    bo.className = 'pri';
    bo.textContent = '插入';
    row.appendChild(bc); row.appendChild(bo);
    bx.appendChild(h); bx.appendChild(tip); bx.appendChild(ta); bx.appendChild(row);
    mask.appendChild(bx);
    document.body.appendChild(mask);
    bulkPanel = mask;
    bc.addEventListener('click', closeBulkPanel);
    bo.addEventListener('click', function () { if (insertOutline(ta.value)) closeBulkPanel(); });
    mask.addEventListener('pointerdown', function (e) { if (e.target === mask) closeBulkPanel(); });
    ta.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); closeBulkPanel(); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (insertOutline(ta.value)) closeBulkPanel(); }
    });
    setTimeout(function () { ta.focus(); }, 20);
  }

  // ---------- 右键上下文菜单 ----------
  function closeCtxMenu() {
    if (ctxMenu) { ctxMenu.remove(); ctxMenu = null; }
    if (ctxOutside) { document.removeEventListener('pointerdown', ctxOutside, true); ctxOutside = null; }
  }

  function showCtxMenu(cx, cy) {
    closeCtxMenu(); closeExportMenu();
    const m = document.createElement('div');
    m.id = 'flow-ctx-menu';
    m.className = 'flow-menu';
    function sep() { const d = document.createElement('div'); d.className = 'sep'; m.appendChild(d); }
    function item(label, fn) {
      const d = document.createElement('div');
      d.className = 'mi';
      d.textContent = label;
      d.addEventListener('click', function () { closeCtxMenu(); fn(); });
      m.appendChild(d);
    }
    item('✎ 编辑文字', function () {
      const id = primaryId();
      if (!id) { toast('请先选中节点'); return; }
      editNode(id);
    });
    item('⊟ 折叠/展开', function () { toggleCollapse(); });
    sep();
    item('⧉ 复制', function () { copySel(false); });
    item('✂ 剪切', function () { copySel(true); });
    item('📋 粘贴', function () { pasteSel(); });
    sep();
    const lab = document.createElement('div');
    lab.className = 'mi';
    lab.textContent = '改色';
    lab.style.cssText = 'cursor:default;color:#98a2b3;padding-bottom:0';
    m.appendChild(lab);
    const sw = document.createElement('div');
    sw.className = 'swatches';
    COLORS.forEach(function (c) {
      const i = document.createElement('i');
      i.setAttribute('data-ctxcolor', c);
      i.style.background = c;
      i.title = c;
      i.addEventListener('click', function () { closeCtxMenu(); applyColor(c); });
      sw.appendChild(i);
    });
    m.appendChild(sw);
    sep();
    item('🗑 删除', function () { delSel(); });
    document.body.appendChild(m);
    const w = m.offsetWidth, h = m.offsetHeight;
    let left = cx, top = cy;
    if (left + w > window.innerWidth - 6) left = window.innerWidth - w - 6;
    if (top + h > window.innerHeight - 6) top = window.innerHeight - h - 6;
    m.style.left = Math.round(Math.max(6, left)) + 'px';
    m.style.top = Math.round(Math.max(6, top)) + 'px';
    ctxMenu = m;
    ctxOutside = function (e) { if (!m.contains(e.target)) closeCtxMenu(); };
    setTimeout(function () { if (ctxOutside) document.addEventListener('pointerdown', ctxOutside, true); }, 0);
  }

  // ---------- 分支自动配色 ----------
  function colorBranches() {
    if (!doc || !doc.nodes.length) { toast('当前流程图没有节点'); return; }
    const hasIn = {};
    doc.edges.forEach(function (e) { if (e.from !== e.to) hasIn[e.to] = 1; });
    let roots = doc.nodes.filter(function (n) { return !hasIn[n.id]; });
    if (!roots.length) roots = doc.nodes.slice(0, 1);   // 全是环时退化处理
    roots = roots.slice().sort(function (a, b) { return (a.y - b.y) || (a.x - b.x); });
    colorRound = (colorRound + 1) % BRANCH_COLORS.length;
    const done = {};
    let i = 0;
    roots.forEach(function (r) {
      const c = BRANCH_COLORS[(colorRound + i) % BRANCH_COLORS.length];
      i++;
      const grp = [r.id].concat(descendants(r.id));
      grp.forEach(function (id) {
        if (done[id]) return;
        done[id] = 1;
        const n = byId(id);
        if (n) n.fill = c;
      });
    });
    doc.nodes.forEach(function (n, k) {
      if (done[n.id]) return;
      n.fill = BRANCH_COLORS[(colorRound + i + k) % BRANCH_COLORS.length];
    });
    snap(); markDirty(); draw();
    toast('已按 ' + roots.length + ' 个分支重新配色');
  }

  // ---------- 节点宽度三档 ----------
  function updateWidthBtn() {
    const b = layer ? layer.querySelector('#flow-width-btn') : null;
    if (!b) return;
    const id = primaryId();
    const n = id ? byId(id) : null;
    b.textContent = '⇔ 宽' + (n ? Math.round(n.w) : 150);
  }

  function cycleWidth() {
    if (!selNodes.length) { toast('请先选中节点'); return; }
    const id = primaryId();
    const cur = (id && byId(id)) ? byId(id).w : 150;
    let i = WIDTHS.indexOf(cur);
    if (i < 0) i = cur < 110 ? 0 : (cur < 150 ? 0 : (cur < 220 ? 1 : 2));
    const next = WIDTHS[(i + 1) % WIDTHS.length];
    let changed = false;
    selNodes.forEach(function (x) {
      const n = byId(x);
      if (n && n.w !== next) { n.w = next; changed = true; }
    });
    if (!changed) return;
    snap(); markDirty(); draw();
    toast('节点宽度 ' + next + 'px');
  }

  function delSel() {
    if (selNodes.length) {
      const ids = selNodes.slice();
      doc.nodes = doc.nodes.filter(function (n) { return ids.indexOf(n.id) < 0; });
      doc.edges = doc.edges.filter(function (e) { return ids.indexOf(e.from) < 0 && ids.indexOf(e.to) < 0; });
      sel = null; selNodes = [];
      snap(); markDirty(); draw();
      return;
    }
    if (!sel || sel.type !== 'edge') return;
    doc.edges = doc.edges.filter(function (e) { return e.id !== sel.id; });
    sel = null; snap(); markDirty(); draw();
  }

  function zoomBy(k) {
    const r = svg.getBoundingClientRect();
    const mx = r.width / 2, my = r.height / 2;
    const nz = Math.min(3, Math.max(0.25, zoom * k));
    px = mx - (mx - px) * (nz / zoom);
    py = my - (my - py) * (nz / zoom);
    zoom = nz; draw(); commitView();
  }

  // ---------- 折叠 / 展开子树 ----------
  function edgeKids(id) {
    const out = [];
    doc.edges.forEach(function (e) {
      if (e.from !== id || e.from === e.to) return;
      if (out.indexOf(e.to) < 0 && byId(e.to)) out.push(e.to);
    });
    return out;
  }

  function hasKids(id) { return edgeKids(id).length > 0; }

  // 沿边方向收集全部后代（自带环检测）
  function descendants(id) {
    const out = [], seen = {}, st = [id];
    seen[id] = 1;
    while (st.length) {
      const cur = st.shift();
      doc.edges.forEach(function (e) {
        if (e.from !== cur || e.from === e.to) return;
        if (seen[e.to] || !byId(e.to)) return;
        seen[e.to] = 1; out.push(e.to); st.push(e.to);
      });
    }
    return out;
  }

  // 因为某个祖先折叠而被隐藏的节点集合
  function hiddenSet() {
    const hid = {};
    doc.nodes.forEach(function (n) {
      if (!n.collapsed) return;
      descendants(n.id).forEach(function (d) { hid[d] = 1; });
    });
    return hid;
  }

  function visibleNodes() {
    if (!doc) return [];
    const hid = hiddenSet();
    return doc.nodes.filter(function (n) { return !hid[n.id]; });
  }

  function toggleCollapse() {
    const id = primaryId();
    if (!id) { toast('请先选中一个节点'); return; }
    const n = byId(id); if (!n) return;
    if (!hasKids(id)) { toast('该节点没有子节点，无需折叠'); return; }
    const cnt = descendants(id).length;
    n.collapsed = !n.collapsed;
    const hid = hiddenSet();
    if (sel && sel.type === 'node' && hid[sel.id]) {
      selNodes = selNodes.filter(function (x) { return !hid[x]; });
      sel = selNodes.length ? { type: 'node', id: selNodes[selNodes.length - 1] } : null;
    }
    snap(); markDirty(); draw();
    toast(n.collapsed ? ('已折叠，隐藏 ' + cnt + ' 个后代') : '已展开');
  }

  // ---------- 复制 / 剪切 / 粘贴 ----------
  function subtreeIds(roots) {
    const out = [], seen = {}, st = roots.slice();
    while (st.length) {
      const id = st.shift();
      if (seen[id]) continue;
      seen[id] = 1;
      if (!byId(id)) continue;
      out.push(id);
      descendants(id).forEach(function (d) { if (!seen[d]) st.push(d); });
    }
    return out;
  }

  function copySel(cut) {
    if (!selNodes.length) { toast('请先选中要' + (cut ? '剪切' : '复制') + '的节点'); return; }
    const ids = subtreeIds(selNodes);
    const set = {};
    ids.forEach(function (x) { set[x] = true; });
    const nodes = [], edges = [];
    ids.forEach(function (x) {
      const n = byId(x);
      if (!n) return;
      nodes.push({ id: n.id, text: n.text, x: n.x, y: n.y, w: n.w, h: n.h, shape: n.shape, fill: n.fill, collapsed: !!n.collapsed });
    });
    doc.edges.forEach(function (e) {
      if (set[e.from] && set[e.to]) edges.push({ id: e.id, from: e.from, to: e.to, fs: e.fs, ts: e.ts, label: e.label || '' });
    });
    if (!nodes.length) return;
    clip = { nodes: nodes, edges: edges, n: 0 };
    if (!cut) { toast('已复制 ' + nodes.length + ' 个节点'); return; }
    doc.nodes = doc.nodes.filter(function (n) { return !set[n.id]; });
    doc.edges = doc.edges.filter(function (e) { return !set[e.from] && !set[e.to]; });
    sel = null; selNodes = [];
    snap(); markDirty(); draw();
    toast('已剪切 ' + nodes.length + ' 个节点');
  }

  function pasteSel() {
    if (!clip || !clip.nodes.length) { toast('剪贴板为空，请先复制节点'); return; }
    clip.n = (clip.n || 0) + 1;
    const off = 40 * clip.n;
    const map = {}, pairs = [], hasIn = {};
    clip.edges.forEach(function (e) { hasIn[e.to] = 1; });
    clip.nodes.forEach(function (src) {
      const n = {
        id: uid(), text: src.text, x: src.x + off, y: src.y + off,
        w: src.w, h: src.h, shape: src.shape, fill: src.fill
      };
      if (src.collapsed) n.collapsed = true;
      map[src.id] = n.id;
      doc.nodes.push(n);
      pairs.push({ src: src, node: n });
    });
    clip.edges.forEach(function (e) {
      if (!map[e.from] || !map[e.to]) return;
      doc.edges.push({ id: uid(), from: map[e.from], to: map[e.to], fs: e.fs, ts: e.ts, label: e.label || '' });
    });
    const roots = pairs.filter(function (p) { return !hasIn[p.src.id]; }).map(function (p) { return p.node.id; });
    selNodes = roots.length ? roots : [pairs[pairs.length - 1].node.id];
    sel = { type: 'node', id: selNodes[selNodes.length - 1] };
    snap(); markDirty(); draw();
    toast('已粘贴 ' + pairs.length + ' 个节点');
  }

  // ---------- 同级上移 / 下移 ----------
  function shiftDesc(id, dy, skip) {
    descendants(id).forEach(function (x) {
      if (skip && skip[x]) return;
      const n = byId(x);
      if (n) n.y += dy;
    });
  }

  function moveSibling(dir) {
    const id = primaryId();
    if (!id) { toast('请先选中一个节点'); return; }
    const cur = byId(id); if (!cur) return;
    const par = parentOf(id);
    if (!par) { toast('当前节点没有父节点，无法同级移动'); return; }
    const sibs = kidsOf(par.id);
    if (sibs.length < 2) { toast('没有可交换的同级节点'); return; }
    const i = sibs.findIndex(function (n) { return n.id === id; });
    if (i < 0) return;
    const j = i + dir;
    if (j < 0 || j >= sibs.length) { toast(dir < 0 ? '已经是第一个同级节点' : '已经是最后一个同级节点'); return; }
    sibs.splice(i, 1);
    sibs.splice(j, 0, cur);
    const skip = {};
    sibs.forEach(function (n) { skip[n.id] = 1; });
    let top = 1e9;
    sibs.forEach(function (n) { top = Math.min(top, n.y); });
    let y = Math.round(top / SNAP) * SNAP;
    sibs.forEach(function (s) {
      const ny = Math.round(y / SNAP) * SNAP;
      const dy = ny - s.y;
      if (dy) { s.y = ny; shiftDesc(s.id, dy, skip); }
      y = ny + s.h + 70;
    });
    snap(); markDirty(); draw();
  }

  // ---------- 节点搜索 ----------
  function findNodes(q) {
    const kw = String(q == null ? '' : q).trim().toLowerCase();
    if (!kw || !doc) return [];
    const hid = hiddenSet();
    return doc.nodes.filter(function (n) {
      return !hid[n.id] && String(n.text || '').toLowerCase().indexOf(kw) >= 0;
    }).map(function (n) { return n.id; });
  }

  function updateFindCount() {
    const el = layer ? layer.querySelector('#flow-search-count') : null;
    if (!el) return;
    if (!find.on || !String(find.q || '').trim()) { el.textContent = ''; return; }
    if (!find.hits.length) { el.textContent = '无匹配'; return; }
    el.textContent = '第 ' + (find.idx + 1) + ' / 共 ' + find.hits.length;
  }

  function centerOn(id) {
    const n = byId(id); if (!n || !svg) return;
    const r = svg.getBoundingClientRect();
    px = r.width / 2 - (n.x + n.w / 2) * zoom;
    py = r.height / 2 - (n.y + n.h / 2) * zoom;
    draw();
  }

  function runFind(reset) {
    if (!doc) return;
    find.hits = findNodes(find.q);
    if (reset || find.idx >= find.hits.length) find.idx = find.hits.length ? 0 : -1;
    if (find.idx < 0 && find.hits.length) find.idx = 0;
    if (find.idx >= 0) centerOn(find.hits[find.idx]);
    else draw();
  }

  function goFind(delta) {
    const len = find.hits.length;
    if (!len) { updateFindCount(); return; }
    if (find.idx < 0) find.idx = delta > 0 ? 0 : len - 1;
    else find.idx = (find.idx + delta + len) % len;
    centerOn(find.hits[find.idx]);
  }

  function openFind() {
    ensureLayer();
    if (!layer) return;
    const inp = layer.querySelector('#flow-search');
    if (!inp) return;
    find.on = true;
    inp.style.display = 'inline-block';
    layer.querySelectorAll('.fnav').forEach(function (b) { b.style.display = 'inline-block'; });
    inp.focus();
    if (inp.value) inp.select();
    find.q = inp.value || '';
    if (String(find.q).trim()) runFind(true);
    else { find.hits = []; find.idx = -1; updateFindCount(); }
  }

  function clearFindUI() {
    find.on = false; find.q = ''; find.hits = []; find.idx = -1;
    if (!layer) return;
    const inp = layer.querySelector('#flow-search');
    if (inp) { inp.value = ''; inp.style.display = 'none'; }
    layer.querySelectorAll('.fnav').forEach(function (b) { b.style.display = 'none'; });
    const cnt = layer.querySelector('#flow-search-count');
    if (cnt) cnt.textContent = '';
  }

  function closeFind() {
    clearFindUI();
    if (active) draw();
  }

  function fit() {
    if (!doc || !doc.nodes.length) return;
    const r = svg.getBoundingClientRect();
    let x1 = 1e9, y1 = 1e9, x2 = -1e9, y2 = -1e9;
    const list = visibleNodes().length ? visibleNodes() : doc.nodes;
    list.forEach(function (n) {
      x1 = Math.min(x1, n.x); y1 = Math.min(y1, n.y);
      x2 = Math.max(x2, n.x + n.w); y2 = Math.max(y2, n.y + n.h);
    });
    const pad = 60;
    const z = Math.min((r.width - pad * 2) / (x2 - x1 || 1), (r.height - pad * 2) / (y2 - y1 || 1), 2);
    zoom = Math.max(0.25, z);
    px = (r.width - (x2 - x1) * zoom) / 2 - x1 * zoom;
    py = (r.height - (y2 - y1) * zoom) / 2 - y1 * zoom;
    draw(); commitView();
  }

  function autoLayout() {
    if (!doc || !doc.nodes.length) return;
    const indeg = {};
    doc.nodes.forEach(function (n) { indeg[n.id] = 0; });
    doc.edges.forEach(function (e) { if (indeg[e.to] !== undefined) indeg[e.to]++; });
    const level = {}, queue = [];
    doc.nodes.forEach(function (n) { if (!indeg[n.id]) { level[n.id] = 0; queue.push(n.id); } });
    if (!queue.length && doc.nodes.length) { level[doc.nodes[0].id] = 0; queue.push(doc.nodes[0].id); }
    let guard = 0;
    while (queue.length && guard++ < 5000) {
      const id = queue.shift();
      doc.edges.filter(function (e) { return e.from === id; }).forEach(function (e) {
        const L = (level[id] || 0) + 1;
        if (level[e.to] === undefined || level[e.to] < L) { level[e.to] = L; queue.push(e.to); }
      });
    }
    const rows = {};
    doc.nodes.forEach(function (n) {
      const L = level[n.id] === undefined ? 0 : level[n.id];
      (rows[L] = rows[L] || []).push(n);
    });
    const yGap = 110, xGap = 80;
    Object.keys(rows).forEach(function (k) {
      const L = parseInt(k, 10);
      let x = 120;
      rows[L].forEach(function (n) {
        n.x = x; n.y = 100 + L * yGap;
        x += n.w + xGap;
      });
    });
    snap(); markDirty(); draw(); fit();
  }

  // 水平树布局：深度决定 x，同级顺序决定 y，多根依次向下排列
  function treeLayout() {
    if (!doc || !doc.nodes.length) return;
    const kids = {}, hasPar = {};
    doc.nodes.forEach(function (n) { kids[n.id] = []; });
    doc.edges.forEach(function (e) {
      if (!kids[e.from] || e.from === e.to) return;
      if (kids[e.from].indexOf(e.to) < 0) kids[e.from].push(e.to);
      hasPar[e.to] = true;
    });
    Object.keys(kids).forEach(function (k) {
      kids[k].sort(function (a, b) {
        const na = byId(a), nb = byId(b);
        return (na.y - nb.y) || (na.x - nb.x);
      });
    });
    const depth = {}, placed = {}, posY = {};
    function dfs(id, d) {
      if (depth[id] !== undefined) return;
      depth[id] = d;
      kids[id].forEach(function (c) { dfs(c, d + 1); });
    }
    doc.nodes.forEach(function (n) { if (!hasPar[n.id]) dfs(n.id, 0); });
    doc.nodes.forEach(function (n) { if (depth[n.id] === undefined) dfs(n.id, 0); });

    const gapX = 90, gapY = 40;
    const maxW = {};
    doc.nodes.forEach(function (n) {
      const d = depth[n.id] || 0;
      maxW[d] = Math.max(maxW[d] || 0, n.w);
    });
    const colX = {};
    let acc = 120;
    Object.keys(maxW).map(Number).sort(function (a, b) { return a - b; }).forEach(function (d) {
      colX[d] = acc;
      acc += maxW[d] + gapX;
    });

    let cursor = 90;
    const span = {};
    function place(id) {
      if (placed[id]) return span[id];
      placed[id] = true;
      const n = byId(id), h = n ? n.h : 58;
      const cs = kids[id].filter(function (c) { return !placed[c]; });
      if (!cs.length) {
        posY[id] = cursor;
        span[id] = { top: cursor, bot: cursor + h };
        cursor += h + gapY;
      } else {
        let top = 1e9, bot = -1e9;
        cs.forEach(function (c) {
          const sp = place(c);
          if (sp) { top = Math.min(top, sp.top); bot = Math.max(bot, sp.bot); }
        });
        if (top === 1e9) {
          posY[id] = cursor;
          span[id] = { top: cursor, bot: cursor + h };
          cursor += h + gapY;
        } else {
          posY[id] = (top + bot) / 2 - h / 2;
          span[id] = { top: Math.min(top, posY[id]), bot: Math.max(bot, posY[id] + h) };
        }
      }
      return span[id];
    }
    doc.nodes.forEach(function (n) { if ((depth[n.id] || 0) === 0) place(n.id); });
    doc.nodes.forEach(function (n) { if (!placed[n.id]) place(n.id); });

    let minY = 1e9;
    doc.nodes.forEach(function (n) { if (posY[n.id] !== undefined) minY = Math.min(minY, posY[n.id]); });
    const shift = minY === 1e9 ? 0 : 90 - minY;
    doc.nodes.forEach(function (n) {
      if (posY[n.id] === undefined) return;
      n.x = Math.round(colX[depth[n.id] || 0] / SNAP) * SNAP;
      n.y = Math.round((posY[n.id] + shift) / SNAP) * SNAP;
    });
    doc.edges.forEach(function (e) {
      const df = depth[e.from], dt = depth[e.to];
      if (df === undefined || dt === undefined) return;
      if (dt > df) { e.fs = 'r'; e.ts = 'l'; }
      else if (dt < df) { e.fs = 'l'; e.ts = 'r'; }
    });
    snap(); markDirty(); draw(); fit();
  }

  // 方向键微调：连续按键 300ms 内只记一条历史
  let nudgeTimer = null;
  function nudge(dx, dy) {
    let moved = false;
    selNodes.forEach(function (id) {
      const n = byId(id);
      if (n) { n.x += dx; n.y += dy; moved = true; }
    });
    if (!moved) return;
    draw();
    if (nudgeTimer) clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(function () { nudgeTimer = null; snap(); markDirty(); }, 300);
  }
  function flushNudge() {
    if (!nudgeTimer) return;
    clearTimeout(nudgeTimer); nudgeTimer = null;
    snap(); markDirty();
  }

  // ---------- 历史 ----------
  // 每次变更“完成后”记录一次快照，保证最后一步也能被撤销/重做回终态
  function snap(force) {
    if (!doc) return;
    const cur = JSON.stringify(doc);
    if (!force && hist[hIdx] === cur) return;
    hist = hist.slice(0, hIdx + 1);
    hist.push(cur);
    if (hist.length > 60) hist.shift();
    hIdx = hist.length - 1;
  }
  function undo() {
    flushNudge();
    if (hIdx <= 0) return;
    hIdx--;
    applyHist();
  }
  function redo() {
    flushNudge();
    if (hIdx >= hist.length - 1) return;
    hIdx++;
    applyHist();
  }
  function applyHist() {
    const v = { zoom: zoom, px: px, py: py };
    try { doc = JSON.parse(hist[hIdx]); } catch (e) { return; }
    doc.view = v;
    sel = null; selNodes = []; markDirty(); draw();
  }

  function commitView() { markDirty(); }

  function markDirty() {
    if (typeof window.scheduleAutoSave === 'function') { try { window.scheduleAutoSave(); } catch (e) { } }
  }

  function toast(msg) {
    if (typeof window.toast === 'function') window.toast(msg);
  }

  // ---------- 示例图 ----------
  const DEMOS = {
    leave: function () {
      const d = { mode: 'flow', v: 1, name: '示例·请假审批', nodes: [], edges: [], view: { zoom: 1, px: 0, py: 0 } };
      addNodeTo(d, 'a', '开始：员工请假', 340, 60, 'term', '#e6f7ef');
      addNodeTo(d, 'b', '填写请假单\n（事由 / 天数）', 330, 170, 'process', '#e8f0fe');
      addNodeTo(d, 'c', '直属主管审批', 330, 290, 'decision', '#fff7e6');
      addNodeTo(d, 'd', '人事备案', 620, 295, 'process', '#e8f0fe');
      addNodeTo(d, 'e', '结束', 640, 410, 'term', '#fdecea');
      addNodeTo(d, 'f', '退回修改', 90, 300, 'process', '#fdecea');
      d.edges = [
        E('a', 'b', 'b', 't'), E('b', 'c', 'b', 't'),
        E('c', 'd', 'r', 'l', '通过'), E('c', 'f', 'l', 'r', '不通过'),
        E('f', 'b', 't', 'l'), E('d', 'e', 'b', 't')
      ];
      return d;
    },
    login: function () {
      const d = { mode: 'flow', v: 1, name: '示例·登录校验', nodes: [], edges: [], view: { zoom: 1, px: 0, py: 0 } };
      addNodeTo(d, 'a', '开始', 60, 200, 'term', '#e6f7ef');
      addNodeTo(d, 'b', '输入账号 / 密码', 220, 190, 'process', '#e8f0fe');
      addNodeTo(d, 'c', '校验账号密码', 430, 180, 'decision', '#fff7e6');
      addNodeTo(d, 'd', '提示错误\n允许重试 3 次', 200, 340, 'process', '#fdecea');
      addNodeTo(d, 'e', '加载用户数据', 660, 190, 'process', '#e8f0fe');
      addNodeTo(d, 'f', '进入主页', 860, 200, 'term', '#e6f7ef');
      d.edges = [
        E('a', 'b', 'r', 'l'), E('b', 'c', 'r', 'l'),
        E('c', 'e', 'r', 'l', '通过'), E('c', 'd', 'b', 't', '失败'),
        E('d', 'b', 't', 'b'), E('e', 'f', 'r', 'l')
      ];
      return d;
    },
    release: function () {
      const d = { mode: 'flow', v: 1, name: '示例·版本发布', nodes: [], edges: [], view: { zoom: 1, px: 0, py: 0 } };
      addNodeTo(d, 'a', '开始', 340, 50, 'term', '#e6f7ef');
      addNodeTo(d, 'b', '提交发布申请', 330, 150, 'process', '#e8f0fe');
      addNodeTo(d, 'c', '评审是否通过', 330, 265, 'decision', '#fff7e6');
      addNodeTo(d, 'd', '修改方案', 90, 275, 'process', '#fdecea');
      addNodeTo(d, 'e', '打包构建', 600, 165, 'process', '#e8f0fe');
      addNodeTo(d, 'f', '灰度上线', 600, 275, 'process', '#e8f0fe');
      addNodeTo(d, 'g', '监控指标', 600, 385, 'process', '#f3e8fd');
      addNodeTo(d, 'h', '全量发布', 820, 385, 'process', '#e8f0fe');
      addNodeTo(d, 'i', '结束', 830, 490, 'term', '#fdecea');
      d.edges = [
        E('a', 'b', 'b', 't'), E('b', 'c', 'b', 't'),
        E('c', 'd', 'l', 'r', '驳回'), E('d', 'b', 't', 'l'),
        E('c', 'e', 'r', 'l', '通过'), E('e', 'f', 'b', 't'),
        E('f', 'g', 'b', 't'), E('g', 'h', 'r', 'l'), E('h', 'i', 'b', 't')
      ];
      return d;
    }
  };
  function E(from, to, fs, ts, label) { return { id: uid(), from: from, to: to, fs: fs, ts: ts, label: label || '' }; }

  function showDemoMenu(btn) {
    const old = document.getElementById('flow-demo-menu'); if (old) { old.remove(); return; }
    const m = document.createElement('div');
    m.id = 'flow-demo-menu';
    m.style.cssText = 'position:absolute;top:34px;left:0;background:#fff;border:1px solid #d5dbe5;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.14);padding:4px;z-index:20;min-width:150px';
    [['leave', '请假审批流程'], ['login', '登录校验流程'], ['release', '版本发布流程']].forEach(function (it) {
      const b = document.createElement('div');
      b.textContent = it[1];
      b.style.cssText = 'padding:6px 10px;font-size:12px;border-radius:5px;cursor:pointer;color:#333';
      b.onmouseenter = function () { b.style.background = '#eef4fd'; };
      b.onmouseleave = function () { b.style.background = 'transparent'; };
      b.onclick = function () {
        doc = DEMOS[it[0]]();
        sel = null; selNodes = []; m.remove(); snap(); markDirty(); draw(); fit();
        toast('已载入示例：' + it[1]);
      };
      m.appendChild(b);
    });
    btn.parentNode.style.position = 'relative';
    btn.parentNode.appendChild(m);
  }

  // ---------- 导出 PNG / SVG ----------
  const EXPORT_CSS = '.flow-shape{stroke:#93a1b5;stroke-width:1.4}' +
    '.flow-text{font-size:13px;fill:#2b3445;font-family:"Microsoft YaHei","PingFang SC",sans-serif}' +
    '.flow-edge-line{fill:none;stroke:#7a8699;stroke-width:1.8}' +
    '.flow-edge-label{font-size:11px;fill:#6b7789;text-anchor:middle;paint-order:stroke;stroke:#fff;stroke-width:3px;stroke-linejoin:round}' +
    '.flow-badge circle{fill:#fff;stroke:#9aa7ba;stroke-width:1.2}' +
    '.flow-badge text{font-size:9.5px;fill:#5b6472;text-anchor:middle}' +
    '.flow-node.collapsed .flow-shape{stroke-dasharray:7 4}';

  let exportMenu = null, exportOutside = null;

  function closeExportMenu() {
    if (exportMenu) { exportMenu.remove(); exportMenu = null; }
    if (exportOutside) { document.removeEventListener('pointerdown', exportOutside, true); exportOutside = null; }
  }

  function showExportMenu(btn) {
    if (exportMenu) { closeExportMenu(); return; }
    const m = document.createElement('div');
    m.id = 'flow-export-menu';
    m.style.cssText = 'position:absolute;top:34px;left:0;background:#fff;border:1px solid #d5dbe5;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.14);padding:4px;z-index:20;min-width:130px';
    [['png', '导出 PNG'], ['svg', '导出 SVG']].forEach(function (it) {
      const b = document.createElement('div');
      b.textContent = it[1];
      b.setAttribute('data-export', it[0]);
      b.style.cssText = 'padding:6px 10px;font-size:12px;border-radius:5px;cursor:pointer;color:#333';
      b.onmouseenter = function () { b.style.background = '#eef4fd'; };
      b.onmouseleave = function () { b.style.background = 'transparent'; };
      b.onclick = function () {
        closeExportMenu();
        if (it[0] === 'png') exportPNGFile(); else exportSVGFile();
      };
      m.appendChild(b);
    });
    btn.parentNode.style.position = 'relative';
    btn.parentNode.appendChild(m);
    exportMenu = m;
    exportOutside = function (e) {
      if (m.contains(e.target) || btn.contains(e.target)) return;
      closeExportMenu();
    };
    setTimeout(function () { if (exportOutside) document.addEventListener('pointerdown', exportOutside, true); }, 0);
  }

  // 可见节点的包围盒 + 内边距
  function contentBounds(pad) {
    let x1 = 1e9, y1 = 1e9, x2 = -1e9, y2 = -1e9;
    const list = visibleNodes().length ? visibleNodes() : doc.nodes;
    list.forEach(function (n) {
      x1 = Math.min(x1, n.x); y1 = Math.min(y1, n.y);
      x2 = Math.max(x2, n.x + n.w); y2 = Math.max(y2, n.y + n.h);
    });
    if (x1 === 1e9) { x1 = 0; y1 = 0; x2 = 360; y2 = 240; }
    return {
      x: Math.round(x1 - pad), y: Math.round(y1 - pad),
      w: Math.max(1, Math.round(x2 - x1 + pad * 2)),
      h: Math.max(1, Math.round(y2 - y1 + pad * 2))
    };
  }

  // 导出用节点：去掉端口圆点与选中类
  function exportNodeEl(n) {
    const g = nodeEl(n);
    g.querySelectorAll('[data-port]').forEach(function (c) { c.remove(); });
    g.setAttribute('class', 'flow-node');
    g.removeAttribute('data-node');
    return g;
  }

  function buildExportSVG() {
    if (!doc || !doc.nodes.length) return null;
    const b = contentBounds(40);
    const out = document.createElementNS(NS, 'svg');
    out.setAttribute('xmlns', NS);
    out.setAttribute('version', '1.1');
    out.setAttribute('width', b.w);
    out.setAttribute('height', b.h);
    out.setAttribute('viewBox', b.x + ' ' + b.y + ' ' + b.w + ' ' + b.h);
    out.setAttribute('font-family', 'Microsoft YaHei');
    const defs = document.createElementNS(NS, 'defs');
    const mk = svg.querySelector('#flowArrow');
    if (mk) defs.appendChild(mk.cloneNode(true));
    out.appendChild(defs);
    const st = document.createElementNS(NS, 'style');
    st.textContent = EXPORT_CSS;
    out.appendChild(st);
    const bg = document.createElementNS(NS, 'rect');
    bg.setAttribute('x', b.x); bg.setAttribute('y', b.y);
    bg.setAttribute('width', b.w); bg.setAttribute('height', b.h);
    bg.setAttribute('fill', '#ffffff');
    out.appendChild(bg);
    const g = document.createElementNS(NS, 'g');
    const hid = hiddenSet();
    doc.edges.forEach(function (ed) {
      if (hid[ed.from] || hid[ed.to]) return;
      const el = edgeEl(ed, true); if (el) g.appendChild(el);
    });
    doc.nodes.forEach(function (n) { if (hid[n.id]) return; g.appendChild(exportNodeEl(n)); });
    out.appendChild(g);
    return { text: new XMLSerializer().serializeToString(out), w: b.w, h: b.h };
  }

  function fileBase() {
    const raw = (doc && doc.name ? String(doc.name) : '').replace(/\.(txt|json|svg|png)$/i, '').trim();
    return (raw || '流程图').replace(/[\\/:*?"<>|]/g, '_');
  }

  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  function dataURLToBlob(dataUrl) {
    const i = dataUrl.indexOf(',');
    const bin = atob(dataUrl.slice(i + 1));
    const arr = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k++) arr[k] = bin.charCodeAt(k);
    return new Blob([arr], { type: 'image/png' });
  }

  function exportSVGFile() {
    const r = buildExportSVG();
    if (!r) { toast('当前流程图没有内容可导出'); return; }
    downloadBlob(new Blob([r.text], { type: 'image/svg+xml;charset=utf-8' }), fileBase() + '.svg');
    toast('已导出 SVG');
  }

  function exportPNGFile() {
    const r = buildExportSVG();
    if (!r) { toast('当前流程图没有内容可导出'); return; }
    const src = URL.createObjectURL(new Blob([r.text], { type: 'image/svg+xml;charset=utf-8' }));
    const img = new Image();
    img.onload = function () {
      try {
        const scale = 2;
        const cv = document.createElement('canvas');
        cv.width = Math.max(1, Math.round(r.w * scale));
        cv.height = Math.max(1, Math.round(r.h * scale));
        const ctx = cv.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, cv.width, cv.height);
        ctx.drawImage(img, 0, 0, cv.width, cv.height);
        const dataUrl = cv.toDataURL('image/png');
        cv.width = 0; cv.height = 0;
        downloadBlob(dataURLToBlob(dataUrl), fileBase() + '.png');
        toast('已导出 PNG');
      } catch (err) {
        toast('导出失败：' + ((err && err.message) || err));
      }
      URL.revokeObjectURL(src);
    };
    img.onerror = function () {
      URL.revokeObjectURL(src);
      toast('导出失败：图片渲染出错');
    };
    img.src = src;
  }

  // ---------- 对外 ----------
  window.FlowEditor = {
    get active() { return active; },
    isFlowJSON: isFlowJSON,
    newDocJSON: function (name) { return JSON.stringify(newDoc(name)); },
    load: load,
    reset: reset,
    serialize: serialize,
    render: function () {
      ensureLayer();
      if (!layer) return;
      layer.style.display = 'block';
      const c = document.getElementById('canvas');
      if (c) c.style.display = 'none';
      if (needFit) { needFit = false; fit(); } else { draw(); }
      if (typeof window.scheduleAutoSave === 'function') { try { window.scheduleAutoSave(); } catch (e) { } }
    },
    placeholderRoot: placeholderRoot,
    demo: function (k) { if (!doc) return; doc = DEMOS[k](); snap(); draw(); fit(); markDirty(); }
  };
})();
