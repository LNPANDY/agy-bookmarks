import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBookmarkStore, computeAnchorKey } from '../lib/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const injectSource = readFileSync(join(__dirname, '..', 'lib', 'inject-client.js'), 'utf8');

class MockEl {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName || 'DIV').toUpperCase();
    this.nodeType = 1;
    this.ownerDocument = ownerDocument;
    this.attrs = new Map();
    this.dataset = {};
    this.style = {};
    this.childNodes = [];
    this.parentElement = null;
    this.listeners = new Map();
    this._text = '';
    this.value = '';
    this.scrollTop = 0;
    this.scrollHeight = 1600;
    this.clientHeight = 600;
    this.focused = false;
    this.blurredCount = 0;
    this.selectedCount = 0;
    this.classList = {
      _set: new Set(),
      add: (...cls) => cls.forEach(c => this.classList._set.add(c)),
      remove: (...cls) => cls.forEach(c => this.classList._set.delete(c)),
      toggle: (c, f) => (f === undefined ? (this.classList._set.has(c) ? this.classList._set.delete(c) : this.classList._set.add(c)) : f ? this.classList._set.add(c) : this.classList._set.delete(c)),
      contains: c => this.classList._set.has(c),
    };
  }
  get offsetWidth() { return 292; }
  get isConnected() {
    for (let cur = this; cur; cur = cur.parentElement) {
      if (cur === this.ownerDocument.documentElement || cur === this.ownerDocument.body || cur === this.ownerDocument.head) return true;
    }
    return false;
  }
  get children() { return this.childNodes.filter(n => n.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  get firstElementChild() { return this.children[0] || null; }
  get textContent() {
    if (this.childNodes.length === 0) return this._text;
    return this.childNodes.map(n => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
  }
  set textContent(v) { this.childNodes = []; this._text = String(v ?? ''); }
  get className() { return [...this.classList._set].join(' '); }
  set className(v) { this.classList._set = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
  setAttribute(k, v) {
    const s = String(v);
    this.attrs.set(k, s);
    if (k === 'class') this.className = s;
  }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  appendChild(ch) {
    if (ch.parentElement) ch.parentElement.removeChild(ch);
    ch.parentElement = this;
    this.childNodes.push(ch);
    return ch;
  }
  insertBefore(ch, ref) {
    if (ch.parentElement) ch.parentElement.removeChild(ch);
    ch.parentElement = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, ch);
    else this.childNodes.push(ch);
    return ch;
  }
  removeChild(ch) {
    const idx = this.childNodes.indexOf(ch);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      ch.parentElement = null;
    }
    return ch;
  }
  remove() { if (this.parentElement) this.parentElement.removeChild(this); }
  contains(node) {
    for (let cur = node; cur; cur = cur.parentElement) if (cur === this) return true;
    return false;
  }
  focus() {
    this.focused = true;
    this.ownerDocument.activeElement = this;
  }
  blur() {
    this.focused = false;
    this.blurredCount += 1;
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
  select() { this.selectedCount += 1; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(ev) {
    const eventObj = Object.assign(
      {
        target: this,
        currentTarget: this,
        defaultPrevented: false,
        _stopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this._stopped = true; },
      },
      ev
    );
    let cur = this;
    while (cur && !eventObj._stopped) {
      eventObj.currentTarget = cur;
      const set = cur.listeners?.get(eventObj.type);
      if (set) for (const fn of [...set]) fn(eventObj);
      cur = cur.parentElement;
    }
    if (!eventObj._stopped && this.ownerDocument) {
      const docSet = this.ownerDocument._listeners.get(eventObj.type);
      if (docSet) for (const fn of [...docSet]) fn(eventObj);
    }
    return !eventObj.defaultPrevented;
  }
  getBoundingClientRect() {
    return { top: 200, left: 300, width: 160, height: 24, bottom: 224, right: 460 };
  }
  matches(selector) {
    return selector.split(',').some(raw => {
      const s = raw.trim();
      if (!s) return false;
      if (s === '*') return true;
      const attrParts = [...s.matchAll(/\[([^=\]^$]+)(?:(\^?=)"([^"]*)")?\]/g)];
      const tagPart = s.replace(/\[[^\]]+\]/g, '').replace(/\.[^.#\s]+/g, '').trim();
      if (tagPart && this.tagName !== tagPart.toUpperCase()) return false;
      for (const m of attrParts) {
        const [, k, op, val] = m;
        if (!op) { if (!this.hasAttribute(k)) return false; }
        else if (op === '=') { if (this.getAttribute(k) !== val) return false; }
        else if (op === '^=') { if (!String(this.getAttribute(k) || '').startsWith(val)) return false; }
      }
      const clsParts = [...s.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map(m => m[1]);
      for (const c of clsParts) if (!this.classList.contains(c)) return false;
      return true;
    });
  }
  closest(selector) {
    for (let cur = this; cur; cur = cur.parentElement) if (cur.matches(selector)) return cur;
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = node => {
      for (const ch of node.children) {
        if (ch.matches(selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function createV020Harness() {
  const rafQueue = [];
  let removedRangesCount = 0;
  let mockSelection = { isCollapsed: true, rangeCount: 0, toString: () => '', getRangeAt: () => null, removeAllRanges: () => { removedRangesCount += 1; } };

  const doc = {
    readyState: 'complete',
    title: 'UltraRemote Test - Antigravity',
    activeElement: null,
    documentElement: null,
    head: null,
    body: null,
    _listeners: new Map(),
    createElement(tag) { return new MockEl(tag, doc); },
    createElementNS(_ns, tag) { return new MockEl(tag, doc); },
    createTextNode(text) { return { nodeType: 3, nodeValue: String(text), parentElement: null }; },
    getElementById(id) { return doc.documentElement.querySelectorAll('*').find(n => n.getAttribute('id') === id) || null; },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
    addEventListener(type, fn) {
      if (!doc._listeners.has(type)) doc._listeners.set(type, new Set());
      doc._listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { doc._listeners.get(type)?.delete(fn); },
  };
  doc.documentElement = new MockEl('html', doc);
  doc.head = doc.documentElement.appendChild(new MockEl('head', doc));
  doc.body = doc.documentElement.appendChild(new MockEl('body', doc));
  doc.activeElement = doc.body;

  const hostSaved = [];
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame() {},
    Date, Math, JSON, Object, Array, Number, String, Boolean, RegExp, Promise, Set, Map, Error,
    encodeURIComponent, decodeURIComponent,
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    location: { pathname: '/c/conv-v020', href: 'https://127.0.0.1:56321/c/conv-v020' },
    navigator: { language: 'zh-CN' },
    history: { pushState() {} },
    getSelection: () => mockSelection,
    addEventListener() {},
    removeEventListener() {},
    MutationObserver: class { observe() {} disconnect() {} },
    __AGY_BOOKMARKS_BOOTSTRAP__: { version: '0.2.0' },
    __agyBookmarksHost(raw) {
      const req = JSON.parse(raw);
      queueMicrotask(() => {
        if (req.method === 'init') {
          sandbox.__agyBookmarksOnReply(req.id, true, { version: '0.2.0', bookmarks: hostSaved.slice(), settings: { language: 'zh-CN' } });
        } else if (req.method === 'bookmarks.upsert') {
          const item = Object.assign({ id: 'bm_' + (hostSaved.length + 1), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, req.params);
          hostSaved.push(item);
          sandbox.__agyBookmarksOnReply(req.id, true, { bookmark: item, bookmarks: hostSaved.slice() });
        } else if (req.method === 'bookmarks.update') {
          const idx = hostSaved.findIndex(b => b.id === req.params.id);
          if (idx >= 0) hostSaved[idx] = Object.assign({}, hostSaved[idx], req.params.patch);
          sandbox.__agyBookmarksOnReply(req.id, true, { bookmark: hostSaved[idx], bookmarks: hostSaved.slice() });
        }
      });
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(injectSource, sandbox);
  return {
    doc,
    sandbox,
    api: sandbox.__agyBookmarks,
    hostSaved,
    flushRaf() {
      while (rafQueue.length) {
        const fn = rafQueue.shift();
        fn();
      }
    },
    getRemovedRangesCount: () => removedRangesCount,
    setSelection(sel) { mockSelection = sel; },
  };
}

test('store.mjs 支持 artifact 与 selection 模型，URI 归一化去重且兼容 v0.1.0 旧书签', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bm-v020-'));
  try {
    const store = createBookmarkStore(dir);
    const uri = 'file:///Users/hejie/.gemini/antigravity/brain/conv-1/checklist.md';

    // 三处入口（侧边栏 / artifact-card / artifact-row）收藏同一 URI 应归一化去重为 1 条
    const a1 = store.upsert({
      conversationId: 'conv-1',
      kind: 'artifact',
      role: 'artifact',
      uri,
      scrollTop: 320,
      title: 'Remote Streaming Checklist',
      excerpt: 'Checklist body',
      color: 'green',
    });
    const a2 = store.upsert({
      conversationId: 'conv-1',
      kind: 'artifact',
      role: 'artifact',
      uri,
      scrollTop: 480,
      title: 'Remote Streaming Checklist Updated',
    });
    assert.equal(a1.id, a2.id);
    assert.equal(a2.kind, 'artifact');
    assert.equal(a2.scrollTop, 480);

    // 同一文档内划词两条不同金句，应生成两个独立书签互不覆盖
    const s1 = store.upsert({
      conversationId: 'conv-1',
      kind: 'selection',
      role: 'artifact',
      uri,
      quoteText: 'IPv6 原生公网直连通过',
      title: '方案 1B 通过',
    });
    const s2 = store.upsert({
      conversationId: 'conv-1',
      kind: 'selection',
      role: 'artifact',
      uri,
      quoteText: '关闭华为光猫 IPv6 防火墙',
      title: '光猫配置要点',
    });
    assert.notEqual(s1.id, s2.id);
    assert.notEqual(s1.anchorKey, s2.anchorKey);
    assert.equal(store.list({ query: 'IPv6 原生公网' }).length, 1);

    // Markdown 导出应包含 Document + URI 与 Snippet 标签
    const md = store.exportMarkdown({ conversationId: 'conv-1' });
    assert.match(md, /Document/);
    assert.match(md, /\(Snippet\)/);
    assert.match(md, /checklist\.md/);

    // computeAnchorKey 向后兼容旧 message
    const legacyKey = computeAnchorKey({ conversationId: 'c1', role: 'assistant', stepIndex: 10, fingerprint: 'hello' });
    assert.match(legacyKey, /^c1\|assistant\|step:10\|/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Bug 1 回归：openEditPopover 先 blur 底部输入框、双帧 rAF 延迟聚焦、隔离事件冒泡并保护中文 IME 拼字回车', async () => {
  const { doc, api, flushRaf, getRemovedRangesCount } = createV020Harness();
  try {
    // 模拟底部 Lexical 聊天输入框当前正持有焦点
    const composer = doc.body.appendChild(doc.createElement('div'));
    composer.setAttribute('aria-label', 'Message input');
    composer.setAttribute('contenteditable', 'true');
    composer.setAttribute('role', 'textbox');
    composer.focus();
    assert.equal(doc.activeElement, composer);

    let hostDocKeydownCount = 0;
    doc.addEventListener('keydown', () => { hostDocKeydownCount += 1; });

    const bm = { id: 'bm_1', conversationId: 'conv-v020', role: 'assistant', title: '原标题', note: '', color: 'amber', excerpt: '摘要' };
    api._helpers.openEditPopover(doc.body, bm);

    // 1. 打开瞬间：底部 composer 已被 blur，选区已清空，尚未在布局前抢跑 focus
    assert.equal(composer.blurredCount >= 1, true);
    assert.equal(getRemovedRangesCount() >= 1, true);
    const pop = doc.querySelector('.agy-bm-popover');
    const titleInput = pop && pop.querySelector('.agy-bm-input');
    assert.ok(titleInput, '应渲染标题输入框');
    assert.equal(titleInput.focused, false, '双帧 rAF 完成布局前不应抢跑聚焦');

    // 2. 双帧 rAF 执行后，标题输入框精准获得焦点并全选
    flushRaf();
    assert.equal(doc.activeElement, titleInput);
    assert.equal(titleInput.selectedCount, 1);

    // 3. 输入法组合期间按 Enter（isComposing: true / keyCode 229）绝不关闭弹窗，且不冒泡给宿主 document
    titleInput.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true });
    titleInput.dispatchEvent({ type: 'keydown', key: 'Enter', keyCode: 229 });
    assert.ok(doc.querySelector('.agy-bm-popover'), '中文拼字回车不得误提交关闭弹窗');
    assert.equal(hostDocKeydownCount, 0, '弹窗内键盘事件不得冒泡给宿主防止抢焦');
  } finally {
    api.dispose();
  }
});

test('需求 2 + 产物卡片 + 划词收藏：三处挂载（零 button 嵌套）、openFile 重开文档与划词精准块级高亮', async () => {
  const { doc, api, setSelection } = createV020Harness();
  try {
    const openedUris = [];
    const stepHandlerFiber = {
      memoizedProps: {
        value: {
          stepHandler: {
            openFile(uri) { openedUris.push(uri); },
          },
        },
      },
      return: null,
    };

    // 1. 构造右侧辅助栏 artifact-view + 标题栏 artifact-refresh，以及 artifact-card 与 button 型 artifact-row
    const docUri = 'file:///Users/hejie/.gemini/antigravity/brain/conv-v020/remote_checklist.md';
    const convView = doc.body.appendChild(doc.createElement('div'));
    convView.setAttribute('data-testid', 'conversation-view');
    convView.__reactFiber$test = { memoizedProps: {}, return: stepHandlerFiber };

    const card = convView.appendChild(doc.createElement('div'));
    card.setAttribute('data-testid', 'artifact-card');
    card.__reactFiber$test = { memoizedProps: { uri: docUri, subtitle: '测试表单摘要' }, return: stepHandlerFiber };
    const cardHdr = card.appendChild(doc.createElement('div'));
    cardHdr.setAttribute('data-testid', 'artifact-card-header');
    cardHdr.textContent = 'Remote Streaming Test Checklist';

    const rowBtn = convView.appendChild(doc.createElement('button'));
    rowBtn.setAttribute('data-testid', 'artifact-row');
    rowBtn.textContent = 'Remote Streaming Test Checklist';
    rowBtn.__reactFiber$test = {
      memoizedProps: { artifactSnapshot: { artifactName: 'Remote Streaming Test Checklist', artifactAbsoluteUri: docUri } },
      return: stepHandlerFiber,
    };

    const sideHeaderTools = convView.appendChild(doc.createElement('div'));
    const refreshBtn = sideHeaderTools.appendChild(doc.createElement('button'));
    refreshBtn.setAttribute('data-testid', 'artifact-refresh');

    const artView = convView.appendChild(doc.createElement('div'));
    artView.setAttribute('data-testid', 'artifact-view');
    artView.scrollTop = 240;
    artView.__reactFiber$test = { memoizedProps: { uri: docUri, title: 'Remote Streaming Test Checklist' }, return: stepHandlerFiber };
    const artContent = artView.appendChild(doc.createElement('div'));
    artContent.setAttribute('data-testid', 'commentable-content');
    const p1 = artContent.appendChild(doc.createElement('p'));
    p1.textContent = '方案 1B：关闭华为光猫 IPv6 防火墙即可直连串流。';

    // 同步按钮挂载
    api._helpers.syncMessageButtons();
    assert.ok(cardHdr.querySelector('[data-agy-bm-artifact-btn="1"][data-agy-bm-source="artifact-card"]'));
    assert.ok(sideHeaderTools.querySelector('[data-agy-bm-artifact-btn="1"][data-agy-bm-source="side-pane"]'));
    const rowStar = rowBtn.querySelector('[data-agy-bm-artifact-btn="1"][data-agy-bm-source="artifact-row"]');
    assert.ok(rowStar, 'artifact-row 应挂载书签按钮');
    assert.equal(rowStar.tagName, 'SPAN', 'button 型 artifact-row 内不得嵌套 button 元素');
    assert.equal(rowStar.getAttribute('role'), 'button');

    // 2. 点击文档内划词书签跳转：应调用 stepHandler.openFile 并高亮精准段落 p1
    const jumpRes = await api.jumpToBookmark({
      id: 'bm_doc_sel',
      conversationId: 'conv-v020',
      kind: 'selection',
      role: 'artifact',
      uri: docUri,
      quoteText: '关闭华为光猫 IPv6 防火墙',
      scrollTop: 240,
    });
    assert.equal(jumpRes.ok, true);
    assert.equal(jumpRes.jumped, true);
    assert.equal(jumpRes.strategy, 'artifact+quote');
    assert.deepEqual(openedUris, [docUri]);
    assert.equal(p1.classList.contains('agy-bm-highlight'), true);

    // 3. 划词浮条提取测试（在 AI 消息段落内选中文字）
    const agentEl = convView.appendChild(doc.createElement('div'));
    agentEl.setAttribute('data-testid', 'agent-response');
    const quoteP = agentEl.appendChild(doc.createElement('p'));
    quoteP.textContent = '这里是最关键的架构根因分析结论，请务必记住。';

    setSelection({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => '最关键的架构根因分析结论',
      getRangeAt: () => ({
        commonAncestorContainer: quoteP,
        getBoundingClientRect: () => ({ top: 180, left: 260, width: 140, height: 20, bottom: 200, right: 400 }),
      }),
      removeAllRanges() {},
    });

    const selCtx = api._helpers.extractSelectionContext();
    assert.ok(selCtx, '应识别到对话内划词上下文');
    assert.equal(selCtx.payload.kind, 'selection');
    assert.equal(selCtx.payload.role, 'assistant');
    assert.equal(selCtx.payload.quoteText, '最关键的架构根因分析结论');

    api._helpers.updateSelectionBar();
    const selBar = doc.querySelector('[data-agy-bm-selection-bar="1"]');
    assert.ok(selBar);
    assert.equal(selBar.style.display, 'inline-flex');
  } finally {
    api.dispose();
  }
});
