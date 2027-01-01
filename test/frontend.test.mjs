import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { renderBookmarksPaneHtml, startWebUi } from '../lib/web-ui.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const INJECT_CLIENT_PATH = path.join(ROOT_DIR, 'lib', 'inject-client.js');

/* =========================================================================
 * 轻量级模拟 DOM（零外部依赖，用于 vm 沙箱中真实执行 inject-client.js）
 * ========================================================================= */

class MockClassList {
  constructor(el) {
    this.el = el;
    this._set = new Set();
  }
  _syncFromAttr(val) {
    this._set = new Set(String(val || '').split(/\s+/).filter(Boolean));
  }
  _syncToAttr() {
    this.el._attrs.set('class', Array.from(this._set).join(' '));
  }
  add(...names) {
    names.forEach((n) => n && this._set.add(n));
    this._syncToAttr();
  }
  remove(...names) {
    names.forEach((n) => this._set.delete(n));
    this._syncToAttr();
  }
  toggle(name, force) {
    const shouldAdd = force === undefined ? !this._set.has(name) : Boolean(force);
    if (shouldAdd) this._set.add(name);
    else this._set.delete(name);
    this._syncToAttr();
    return shouldAdd;
  }
  contains(name) {
    return this._set.has(name);
  }
}

class MockTextNode {
  constructor(value) {
    this.nodeType = 3;
    this.nodeValue = String(value ?? '');
    this.parentElement = null;
    this.childNodes = [];
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(v) {
    this.nodeValue = String(v ?? '');
  }
  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
  }
}

function matchesSimpleSelector(el, selector) {
  if (!el || el.nodeType !== 1) return false;
  const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    if (matchesSingle(el, part)) return true;
  }
  return false;
}

function matchesSingle(el, sel) {
  let rest = sel.trim();
  if (!rest) return false;

  const attrChecks = [];
  rest = rest.replace(/\[([^\]=]+)(?:(\*?=)"([^"]*)"(?:\s+i)?)?\]/g, (_, name, op, val) => {
    attrChecks.push({ name: name.trim(), op, val, ci: /\s+i\]$/.test(_) });
    return '';
  });

  const idMatch = rest.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    rest = rest.replace(idMatch[0], '');
  }

  const classMatches = rest.match(/\.([a-zA-Z0-9_-]+)/g) || [];
  for (const cm of classMatches) {
    if (!el.classList.contains(cm.slice(1))) return false;
    rest = rest.replace(cm, '');
  }

  const tag = rest.trim().toUpperCase();
  if (tag && tag !== '*' && el.tagName !== tag) return false;

  for (const chk of attrChecks) {
    const actual = el.getAttribute(chk.name);
    if (!chk.op) {
      if (actual === null) return false;
    } else if (chk.op === '=') {
      if (actual !== chk.val) return false;
    } else if (chk.op === '*=') {
      if (actual === null) return false;
      const a = chk.ci ? actual.toLowerCase() : actual;
      const b = chk.ci ? chk.val.toLowerCase() : chk.val;
      if (!a.includes(b)) return false;
    }
  }
  return true;
}

class MockElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1;
    this.tagName = String(tagName || 'DIV').toUpperCase();
    this.ownerDocument = ownerDocument;
    this._attrs = new Map();
    this.style = {};
    this.dataset = {};
    this.childNodes = [];
    this.parentElement = null;
    this.classList = new MockClassList(this);
    this._listeners = new Map();
    this.value = '';
    this.offsetWidth = 100;
    this.scrolledIntoViewCount = 0;
    this.focused = false;
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument?.documentElement) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  get id() {
    return this._attrs.get('id') || '';
  }
  set id(v) {
    this._attrs.set('id', String(v));
  }

  get className() {
    return this._attrs.get('class') || '';
  }
  set className(v) {
    this._attrs.set('class', String(v));
    this.classList._syncFromAttr(v);
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get firstElementChild() {
    return this.children[0] || null;
  }

  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this.childNodes = [];
    if (v !== '' && v != null) {
      this.appendChild(new MockTextNode(String(v)));
    }
  }

  setAttribute(name, val) {
    const key = String(name);
    const strVal = String(val);
    this._attrs.set(key, strVal);
    if (key === 'class') this.classList._syncFromAttr(strVal);
  }
  getAttribute(name) {
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }
  hasAttribute(name) {
    return this._attrs.has(name);
  }
  removeAttribute(name) {
    this._attrs.delete(name);
    if (name === 'class') this.classList._syncFromAttr('');
  }

  appendChild(child) {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }
  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSimpleSelector(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (matchesSimpleSelector(child, selector)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    if (this._listeners.has(type)) this._listeners.get(type).delete(fn);
  }
  dispatchEvent(ev) {
    const set = this._listeners.get(ev.type);
    if (set) {
      for (const fn of set) fn(ev);
    }
    return !ev.defaultPrevented;
  }
  click() {
    this.dispatchEvent({
      type: 'click',
      currentTarget: this,
      target: this,
      preventDefault() {},
      stopPropagation() {},
    });
  }
  focus() {
    this.focused = true;
  }
  select() {}
  getBoundingClientRect() {
    return { left: 200, top: 120, right: 226, bottom: 146, width: 26, height: 26 };
  }
  scrollIntoView() {
    this.scrolledIntoViewCount += 1;
  }
}

function createMockBrowserEnv({
  pathname = '/c/conv-alpha',
  title = '架构设计讨论 - Antigravity',
  readyState = 'complete',
  withHeadBody = true,
  navigatorLanguage = 'zh-CN',
  execCommandResult = true,
} = {}) {
  const doc = {
    title,
    readyState,
    _listeners: new Map(),
    createElement(tag) {
      return new MockElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new MockElement(tag, doc);
    },
    createTextNode(txt) {
      return new MockTextNode(txt);
    },
    createRange() {
      return {
        selected: null,
        collapsedToEnd: false,
        selectNodeContents(node) {
          this.selected = node;
        },
        collapse(toStart) {
          this.collapsedToEnd = toStart === false;
        },
      };
    },
    getElementById(id) {
      return doc.documentElement.querySelector('#' + id);
    },
    querySelector(sel) {
      return doc.documentElement.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.documentElement.querySelectorAll(sel);
    },
    addEventListener(type, fn) {
      if (!doc._listeners.has(type)) doc._listeners.set(type, new Set());
      doc._listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (doc._listeners.has(type)) doc._listeners.get(type).delete(fn);
    },
    dispatchEvent(ev) {
      const set = doc._listeners.get(ev.type);
      if (set) {
        for (const fn of Array.from(set)) fn(ev);
      }
      return !ev.defaultPrevented;
    },
    execCommandCalls: [],
    execCommand(cmd, showUi, val) {
      doc.execCommandCalls.push({ cmd, showUi, val });
      return cmd === 'insertText' ? execCommandResult : false;
    },
  };

  doc.documentElement = new MockElement('HTML', doc);
  if (withHeadBody) {
    doc.head = new MockElement('HEAD', doc);
    doc.body = new MockElement('BODY', doc);
    doc.documentElement.appendChild(doc.head);
    doc.documentElement.appendChild(doc.body);
  } else {
    doc.head = null;
    doc.body = null;
  }

  const copiedTexts = [];
  const winListeners = new Map();
  const selectionRanges = [];

  class MockDataTransfer {
    constructor() {
      this._data = new Map();
    }
    setData(type, val) {
      this._data.set(type, String(val));
    }
    getData(type) {
      return this._data.get(type) || '';
    }
  }

  class MockClipboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.clipboardData = init.clipboardData || null;
      this.defaultPrevented = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
  }

  const sandbox = {
    document: doc,
    location: { pathname, href: 'https://antigravity.local' + pathname },
    innerWidth: 1280,
    innerHeight: 800,
    navigator: {
      language: navigatorLanguage,
      clipboard: {
        writeText: async (text) => {
          copiedTexts.push(text);
        },
      },
    },
    getSelection() {
      return {
        removeAllRanges() {
          selectionRanges.length = 0;
        },
        addRange(r) {
          selectionRanges.push(r);
        },
      };
    },
    history: {
      pushState(_state, _title, nextUrl) {
        sandbox.location.pathname = nextUrl;
        sandbox.location.href = 'https://antigravity.local' + nextUrl;
      },
    },
    DataTransfer: MockDataTransfer,
    ClipboardEvent: MockClipboardEvent,
    PopStateEvent: class PopStateEvent {
      constructor(type) {
        this.type = type;
      }
    },
    Event: class Event {
      constructor(type) {
        this.type = type;
      }
    },
    MutationObserver: class MutationObserver {
      constructor(cb) {
        this.cb = cb;
        this.disconnected = false;
      }
      observe() {}
      disconnect() {
        this.disconnected = true;
      }
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (winListeners.has(type)) winListeners.get(type).delete(fn);
    },
    dispatchEvent(ev) {
      const set = winListeners.get(ev.type);
      if (set) {
        for (const fn of set) fn(ev);
      }
    },
    setTimeout,
    clearTimeout,
    console,
    Math,
    Date,
    Map,
    Set,
    Promise,
    Error,
    Object,
    Array,
    String,
    Number,
    Boolean,
    JSON,
    RegExp,
    encodeURIComponent,
    decodeURIComponent,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  return { sandbox, doc, copiedTexts, winListeners, selectionRanges };
}

/* =========================================================================
 * 测试一：lib/inject-client.js 静态安全、DOM 锚点提取、跳转、引用与清理
 * ========================================================================= */

test('inject-client.js 语法合法且零 XSS 拼接风险', () => {
  const code = fs.readFileSync(INJECT_CLIENT_PATH, 'utf8');
  assert.doesNotThrow(() => new vm.Script(code, { filename: 'inject-client.js' }));
  assert.equal(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b|\bdocument\.write\b|\beval\s*\(/.test(code), false);
});

test('inject-client.js P0-2/P0-5/P1-1/P1-4/P1-7：动态版本、status 契约、init 拉取、设置项、防双按钮与严格指纹匹配', async () => {
  const { sandbox, doc } = createMockBrowserEnv({
    pathname: '/c/conv-alpha',
    title: '性能优化方案 - Antigravity',
    navigatorLanguage: 'en-US',
  });
  sandbox.__AGY_BOOKMARKS_BOOTSTRAP__ = { version: '1.9.0' };

  const main = doc.createElement('main');
  doc.body.appendChild(main);

  // 1) 用户消息
  const userMsg = doc.createElement('div');
  userMsg.setAttribute('data-testid', 'user-input-step');
  const userPara = doc.createElement('p');
  userPara.textContent = '请帮我排查   WebUI 的鉴权边界   并给出改进建议';
  const userActions = doc.createElement('div');
  userActions.setAttribute('data-testid', 'user-message-actions');
  const nativeEditBtn = doc.createElement('button');
  nativeEditBtn.textContent = 'Edit';
  userActions.appendChild(nativeEditBtn);
  userMsg.appendChild(userPara);
  userMsg.appendChild(userActions);
  userMsg['__reactFiber$mock'] = { memoizedProps: { stepIndex: 10, turnIndex: 0 }, return: null };
  main.appendChild(userMsg);

  // 2) AI 回答 A（初始流式阶段无原生操作栏，先落 fallback 容器）
  const turnWrapA = doc.createElement('div');
  turnWrapA.setAttribute('data-turn-content', '1');
  const agentMsgA = doc.createElement('div');
  agentMsgA.setAttribute('data-testid', 'agent-response');
  agentMsgA.textContent = '通用模板前缀：请检查配置项 A 的参数取值';
  turnWrapA.appendChild(agentMsgA);
  main.appendChild(turnWrapA);

  // 3) AI 回答 B（与 A 共享 10+ 字短模板前缀但内容不同，测试 P1-4 严格指纹防串台）
  const turnWrapB = doc.createElement('div');
  turnWrapB.setAttribute('data-turn-content', '1');
  const agentMsgB = doc.createElement('div');
  agentMsgB.setAttribute('data-testid', 'agent-response');
  agentMsgB.textContent = '通用模板前缀：请检查配置项 B 的超时时间';
  turnWrapB.appendChild(agentMsgB);
  main.appendChild(turnWrapB);

  // 4) agy-powertools 隔离节点
  const ptRoot = doc.createElement('div');
  ptRoot.setAttribute('data-agy-powertools-root', '1');
  const ptFakeMsg = doc.createElement('div');
  ptFakeMsg.setAttribute('data-testid', 'agent-response');
  ptFakeMsg.textContent = 'powertools internal';
  ptRoot.appendChild(ptFakeMsg);
  doc.body.appendChild(ptRoot);

  const hostCalls = [];
  sandbox.__agyBookmarksHost = (raw) => {
    const req = JSON.parse(raw);
    hostCalls.push(req);
    if (req.method === 'init') {
      sandbox.__agyBookmarksOnReply(req.id, true, {
        version: '1.9.0',
        bookmarks: [
          {
            id: 'bm_a',
            conversationId: 'conv-alpha',
            role: 'assistant',
            stepIndex: null,
            domIndex: 0,
            title: '模板 A',
            excerpt: '通用模板前缀：请检查配置项 A 的参数取值',
            fingerprint: '通用模板前缀：请检查配置项 A 的参数取值',
            color: 'blue',
          },
        ],
        settings: {
          enabled: true,
          language: 'auto',
          showOnUser: true,
          showOnAssistant: true,
          showFloatingButton: true,
          shortcut: 'Alt+B',
        },
      });
    }
  };

  const code = fs.readFileSync(INJECT_CLIENT_PATH, 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'inject-client.js' });
  await new Promise((r) => setTimeout(r, 15));

  const api = sandbox.__agyBookmarks;
  assert.equal(api.version, '1.9.0');
  assert.equal(api.status.healthy, true);
  assert.equal(api.status.conversationId, 'conv-alpha');
  assert.equal(api.status.conversationTitle, '性能优化方案');
  assert.equal(hostCalls[0].method, 'init');

  // language='auto' + navigator.language='en-US' => isZh() === false
  assert.equal(api._helpers.isZh(), false);

  // P1-4：仅 agentMsgA 命中书签 bm_a，agentMsgB 不应被短前缀误匹配
  const btnA = turnWrapA.querySelector('[data-agy-bm-btn="1"]');
  const btnB = turnWrapB.querySelector('[data-agy-bm-btn="1"]');
  assert.equal(btnA.getAttribute('data-agy-bm-saved'), 'true');
  assert.equal(btnB.getAttribute('data-agy-bm-saved'), 'false');
  assert.equal(ptRoot.querySelectorAll('[data-agy-bm-btn="1"]').length, 0);

  // P1-1：流式完成后原生操作栏出现，再次 sync 不产生双按钮且移除 fallback 容器
  assert.equal(agentMsgA.querySelectorAll('[data-agy-bm-inline-actions="1"]').length, 1);
  const nativeRowA = doc.createElement('div');
  const goodBtn = doc.createElement('button');
  goodBtn.setAttribute('aria-label', 'Good response');
  nativeRowA.appendChild(goodBtn);
  turnWrapA.appendChild(nativeRowA);

  api._helpers.syncMessageButtons();
  assert.equal(agentMsgA.querySelectorAll('[data-agy-bm-inline-actions="1"]').length, 0);
  assert.equal(turnWrapA.querySelectorAll('[data-agy-bm-btn="1"]').length, 1);

  // P1-1 防高频 SVG 重建：状态未变化时保留原 SVG 引用
  const migratedBtnA = nativeRowA.querySelector('[data-agy-bm-btn="1"]');
  const firstSvgRef = migratedBtnA.firstElementChild;
  api._helpers.syncMessageButtons();
  assert.strictEqual(migratedBtnA.firstElementChild, firstSvgRef);

  // P1-7：macOS Option+B（key='∫', code='KeyB'）能打开抽屉，打开后按 '/' 聚焦搜索框
  let prevented = false;
  doc.dispatchEvent({
    type: 'keydown',
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    key: '∫',
    code: 'KeyB',
    target: doc.body,
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(api.getState().drawerOpen, true);

  const searchInput = doc.querySelector('.agy-bm-drawer').querySelector('input[type="search"]');
  assert.equal(searchInput.focused, false);
  doc.dispatchEvent({
    type: 'keydown',
    key: '/',
    target: doc.body,
    preventDefault() {},
  });
  assert.equal(searchInput.focused, true);

  // P0-5：完整接通设置项 showOnUser / showFloatingButton / enabled / language 切换
  sandbox.__agyBookmarksOnEvent('bookmarks.changed', {
    bookmarks: api.getState().bookmarks,
    settings: { showOnUser: false, showFloatingButton: false, language: 'zh-CN' },
  });
  assert.equal(api._helpers.isZh(), true);
  assert.equal(userActions.querySelectorAll('[data-agy-bm-btn="1"]').length, 0);
  assert.equal(doc.querySelector('.agy-bm-fab').style.display, 'none');
  assert.equal(doc.querySelector('.agy-bm-drawer-title').querySelector('span').textContent, '对话书签');

  sandbox.__agyBookmarksOnEvent('bookmarks.changed', {
    bookmarks: api.getState().bookmarks,
    settings: { enabled: false },
  });
  assert.equal(doc.querySelectorAll('[data-agy-bm-btn="1"]').length, 0);
  assert.equal(api.getState().drawerOpen, false);

  api.dispose();
  assert.equal(api.status.healthy, false);
});

test('inject-client.js P0-3：document_start 等待 DOMContentLoaded 延迟装配，提前 dispose 取消监听', () => {
  const code = fs.readFileSync(INJECT_CLIENT_PATH, 'utf8');

  // 场景 A：loading 阶段注入，随后 DOMContentLoaded 触发正常挂载
  const envA = createMockBrowserEnv({ readyState: 'loading', withHeadBody: false });
  vm.runInNewContext(code, envA.sandbox, { filename: 'inject-client.js' });
  assert.equal(envA.sandbox.__agyBookmarks.status.healthy, false);

  envA.doc.head = envA.doc.createElement('HEAD');
  envA.doc.body = envA.doc.createElement('BODY');
  envA.doc.documentElement.appendChild(envA.doc.head);
  envA.doc.documentElement.appendChild(envA.doc.body);
  envA.doc.readyState = 'interactive';
  envA.doc.dispatchEvent({ type: 'DOMContentLoaded' });

  assert.equal(envA.sandbox.__agyBookmarks.status.healthy, true);
  assert.ok(envA.doc.getElementById('agy-bm-style'));
  assert.ok(envA.doc.getElementById('agy-bm-root'));
  envA.sandbox.__agyBookmarks.dispose();

  // 场景 B：loading 阶段注入后，在 DOMContentLoaded 前 dispose，不应再挂载
  const envB = createMockBrowserEnv({ readyState: 'loading', withHeadBody: false });
  vm.runInNewContext(code, envB.sandbox, { filename: 'inject-client.js' });
  envB.sandbox.__agyBookmarks.dispose();

  envB.doc.head = envB.doc.createElement('HEAD');
  envB.doc.body = envB.doc.createElement('BODY');
  envB.doc.documentElement.appendChild(envB.doc.head);
  envB.doc.documentElement.appendChild(envB.doc.body);
  envB.doc.dispatchEvent({ type: 'DOMContentLoaded' });

  assert.equal(envB.doc.getElementById('agy-bm-root'), null);
  assert.equal(envB.sandbox.__agyBookmarks.status.healthy, false);
});

test('inject-client.js P1-2 & P1-3 & P2-5：Lexical 安全插入、首页跨会话跳转、顶层 Fiber BFS 与 pendingJump 重试', async () => {
  const { sandbox, doc, copiedTexts, selectionRanges } = createMockBrowserEnv({
    pathname: '/',
    title: 'Antigravity',
    execCommandResult: false,
  });

  // 构造深层 Fiber 树：main 挂在子节点，Router Context 挂在顶层根的另一分支，验证先溯源 topFiber 再 BFS
  const navigateCalls = [];
  const routerBranchFiber = {
    memoizedProps: { value: { navigate: (to) => { navigateCalls.push(to); sandbox.location.pathname = to; } } },
    child: null,
    sibling: null,
  };
  const topFiber = { memoizedProps: {}, return: null, child: null, sibling: null };
  const mainFiber = { memoizedProps: {}, return: topFiber, child: null, sibling: routerBranchFiber };
  topFiber.child = mainFiber;

  const main = doc.createElement('main');
  main['__reactFiber$mock'] = mainFiber;
  doc.body.appendChild(main);

  // Lexical contenteditable 输入框（测试 paste 失败 + execCommand 返回 false 时绝不 appendChild）
  const msgInput = doc.createElement('div');
  msgInput.setAttribute('aria-label', 'Message input');
  msgInput.setAttribute('contenteditable', 'true');
  doc.body.appendChild(msgInput);

  const code = fs.readFileSync(INJECT_CLIENT_PATH, 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'inject-client.js' });
  const api = sandbox.__agyBookmarks;

  // 1) Lexical 插入失败：折叠选区到末尾，绝不直接向 DOM appendChild 破坏 Lexical，降级剪贴板
  const fallbackRes = await api.insertQuote('> safe quote');
  assert.equal(selectionRanges.length, 1);
  assert.equal(selectionRanges[0].collapsedToEnd, true);
  assert.equal(msgInput.childNodes.length, 0);
  assert.equal(fallbackRes.method, 'clipboard');
  assert.equal(copiedTexts[0], '> safe quote');

  // 2) 当 Lexical 监听 paste 并调用 preventDefault() 时走 paste 成功路径
  let pastedData = '';
  msgInput.addEventListener('paste', (ev) => {
    pastedData = ev.clipboardData.getData('text/plain');
    ev.preventDefault();
  });
  const pasteRes = await api.insertQuote('> pasted quote');
  assert.equal(pasteRes.ok, true);
  assert.equal(pasteRes.inserted, true);
  assert.equal(pasteRes.method, 'paste');
  assert.equal(pastedData, '> pasted quote');

  // 3) P1-3：在首页 '/'（conversationId === ''）也能触发跨会话跳转，并找到兄弟子树中的 Router
  const crossRes = await api.jumpToBookmark({
    conversationId: 'conv-beta',
    role: 'assistant',
    stepIndex: 9,
  });
  assert.equal(crossRes.ok, true);
  assert.equal(crossRes.pending, true);
  assert.equal(navigateCalls[0], '/c/conv-beta');

  // 4) P2-5：先渲染一条不匹配的消息，pendingJump 不应提前清空；稍后目标 stepIndex=9 出现后应自动重试并高亮
  const otherMsg = doc.createElement('div');
  otherMsg.setAttribute('data-testid', 'agent-response');
  otherMsg.textContent = '无关旧消息';
  otherMsg['__reactFiber$mock'] = { memoizedProps: { stepIndex: 1 }, return: mainFiber };
  main.appendChild(otherMsg);

  await new Promise((r) => setTimeout(r, 320));
  assert.equal(otherMsg.scrolledIntoViewCount, 0);

  const targetMsg = doc.createElement('div');
  targetMsg.setAttribute('data-testid', 'agent-response');
  targetMsg.textContent = '目标消息内容';
  targetMsg['__reactFiber$mock'] = { memoizedProps: { stepIndex: 9 }, return: mainFiber };
  main.appendChild(targetMsg);

  await new Promise((r) => setTimeout(r, 350));
  assert.equal(targetMsg.scrolledIntoViewCount, 1);
  assert.equal(targetMsg.classList.contains('agy-bm-highlight'), true);

  api.dispose();
});

/* =========================================================================
 * 测试二：lib/web-ui.mjs Aux Pane HTML 渲染与全量 HTTP API + Fail-Closed 鉴权
 * ========================================================================= */

function createInMemoryMockStore() {
  let seq = 1;
  let bookmarks = [];
  let settings = { language: 'auto', showFloatingButton: true };

  return {
    list() {
      return bookmarks.map((b) => ({ ...b }));
    },
    get(id) {
      const found = bookmarks.find((b) => b.id === id);
      return found ? { ...found } : null;
    },
    upsert(input) {
      if (input.role && input.role !== 'user' && input.role !== 'assistant') {
        throw new Error('Invalid role: must be user or assistant');
      }
      const now = new Date().toISOString();
      const id = input.id || `bm_${seq++}`;
      const existingIdx = bookmarks.findIndex((b) => b.id === id);
      const record = {
        id,
        conversationId: input.conversationId || 'conv-1',
        conversationTitle: input.conversationTitle || '测试会话',
        role: input.role || 'assistant',
        stepIndex: input.stepIndex ?? null,
        domIndex: input.domIndex ?? 0,
        title: input.title || '未命名书签',
        note: input.note || '',
        excerpt: input.excerpt || '',
        fingerprint: input.fingerprint || '',
        color: input.color || 'amber',
        createdAt: existingIdx >= 0 ? bookmarks[existingIdx].createdAt : now,
        updatedAt: now,
      };
      if (existingIdx >= 0) bookmarks[existingIdx] = record;
      else bookmarks.unshift(record);
      return { ...record };
    },
    update(id, patch) {
      const idx = bookmarks.findIndex((b) => b.id === id);
      if (idx < 0) return null;
      bookmarks[idx] = {
        ...bookmarks[idx],
        ...patch,
        id,
        updatedAt: new Date().toISOString(),
      };
      return { ...bookmarks[idx] };
    },
    remove(id) {
      const before = bookmarks.length;
      bookmarks = bookmarks.filter((b) => b.id !== id);
      return bookmarks.length < before;
    },
    getSettings() {
      return { ...settings };
    },
    setSettings(patch) {
      settings = { ...settings, ...patch };
      return { ...settings };
    },
    importJson(payload, { merge = true } = {}) {
      const incoming = payload?.bookmarks;
      if (!Array.isArray(incoming)) throw new Error('Invalid bookmarks array');
      if (!merge) bookmarks = [];
      let added = 0;
      for (const item of incoming) {
        this.upsert(item);
        added += 1;
      }
      return { imported: added, total: bookmarks.length };
    },
  };
}

test('renderBookmarksPaneHtml 渲染结构正确、无 innerHTML 漏洞且不含 9222 硬编码', () => {
  const html = renderBookmarksPaneHtml({ version: '0.1.0', language: 'zh-CN' });
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /<script src="\/preload\.js"><\/script>/);
  assert.equal(/\binnerHTML\b|\bouterHTML\b/.test(html), false);
  assert.equal(html.includes('9222'), false);
  assert.equal(html.includes('--remote-debugging-port=0'), true);
});

test('startWebUi 空 token 默认 Fail-Closed 返回 401，显式 allowUnauthenticated 才放行', async () => {
  const store = createInMemoryMockStore();
  const host = { async health() { return { connected: false }; } };

  const lockedUi = await startWebUi({ port: 0, token: '', store, host });
  try {
    const res = await fetch(`${lockedUi.url}/api/state`);
    assert.equal(res.status, 401);
  } finally {
    await lockedUi.close();
  }

  const openUi = await startWebUi({ port: 0, token: '', allowUnauthenticated: true, store, host });
  try {
    const res = await fetch(`${openUi.url}/api/state`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.match(data.manualCommand, /--remote-debugging-port=0/);
    assert.equal(data.manualCommand.includes('9222'), false);
  } finally {
    await openUi.close();
  }
});

test('startWebUi 鉴权、同源写保护、CSP、host.broadcast 同步、错误码映射与全量 API 闭环', async () => {
  const store = createInMemoryMockStore();
  const jumpCalls = [];
  const quoteCalls = [];
  const broadcasts = [];
  let quoteNextResult = { ok: true, inserted: true };

  const host = {
    async health() {
      return {
        connected: true,
        activeConversationId: 'conv-1',
        activeConversationTitle: '测试会话',
      };
    },
    async jumpToBookmark(bm) {
      jumpCalls.push(bm);
      return { ok: true, jumped: true, strategy: 'stepIndex' };
    },
    async insertQuote(text, bm) {
      quoteCalls.push({ text, bm });
      return quoteNextResult;
    },
    async broadcast(event, payload) {
      broadcasts.push({ event, payload });
    },
  };

  const SECRET_TOKEN = 'test-sidecar-secret-token-42';
  const ui = await startWebUi({
    port: 0,
    token: SECRET_TOKEN,
    version: '0.1.0',
    store,
    host,
  });

  try {
    assert.ok(ui.port > 0);
    const base = ui.url;

    // 1. GET / 带 CSP 头且公开访问；GET /preload.js 公开访问
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
    assert.match(htmlRes.headers.get('content-security-policy') || '', /default-src 'self'/);

    const preloadRes = await fetch(`${base}/preload.js`);
    assert.equal(preloadRes.status, 200);

    // 2. Fail-Closed 鉴权 + 同源写保护
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    assert.equal(
      (await fetch(`${base}/api/state`, { headers: { 'X-Sidecar-Token': 'wrong' } })).status,
      401
    );

    const authHeaders = {
      'X-Sidecar-Token': SECRET_TOKEN,
      'Content-Type': 'application/json',
    };

    // 跨站写请求（Sec-Fetch-Site: cross-site 或外部 Origin）返回 403
    const crossSiteRes = await fetch(`${base}/api/bookmarks`, {
      method: 'POST',
      headers: { ...authHeaders, 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ title: 'blocked' }),
    });
    assert.equal(crossSiteRes.status, 403);

    const badOriginRes = await fetch(`${base}/api/bookmarks`, {
      method: 'POST',
      headers: { ...authHeaders, Origin: 'https://evil.example' },
      body: JSON.stringify({ title: 'blocked' }),
    });
    assert.equal(badOriginRes.status, 403);

    // 不同端口的 plugin:// Origin 仍返回 403，同端口 plugin:// Sidecar Origin 放行
    const wrongPortPluginRes = await fetch(`${base}/api/bookmarks`, {
      method: 'POST',
      headers: { ...authHeaders, Origin: `plugin://agy-bookmarks--bookmarks-${ui.port + 1}` },
      body: JSON.stringify({ title: 'blocked' }),
    });
    assert.equal(wrongPortPluginRes.status, 403);

    const samePortPluginRes = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { ...authHeaders, Origin: `plugin://agy-bookmarks--bookmarks-${ui.port}` },
      body: JSON.stringify({ language: 'zh-CN' }),
    });
    assert.equal(samePortPluginRes.status, 200);
    broadcasts.length = 0;

    // 同源 loopback Origin 放行
    const stateRes = await fetch(`${base}/api/state`, { headers: { 'X-Sidecar-Token': SECRET_TOKEN } });
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.match(stateJson.manualCommand, /--remote-debugging-port=0/);

    // 3. POST /api/bookmarks 创建书签 & 触发 host.broadcast('bookmarks.changed', ...)
    const createRes = await fetch(`${base}/api/bookmarks`, {
      method: 'POST',
      headers: { ...authHeaders, Origin: base },
      body: JSON.stringify({
        conversationId: 'conv-1',
        conversationTitle: '测试会话',
        role: 'assistant',
        stepIndex: 5,
        title: '关键架构决策',
        note: '零外部依赖',
        excerpt: '使用 Node 22 原生 http 模块提供 Sidecar Web UI。',
        color: 'green',
      }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    const bmId = created.bookmark.id;
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].event, 'bookmarks.changed');
    assert.equal(broadcasts[0].payload.bookmarks.length, 1);
    assert.ok(broadcasts[0].payload.settings);

    // 业务参数错误返回 400 而非 500
    const badRoleRes = await fetch(`${base}/api/bookmarks`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ role: 'system', title: 'invalid' }),
    });
    assert.equal(badRoleRes.status, 400);

    // 非法 URI 编码返回 400
    const badUriRes = await fetch(`${base}/api/bookmarks/%E0%A4%A`, {
      method: 'DELETE',
      headers: { 'X-Sidecar-Token': SECRET_TOKEN },
    });
    assert.equal(badUriRes.status, 400);

    // 4. PATCH /api/bookmarks/:id 更新书签
    const patchRes = await fetch(`${base}/api/bookmarks/${encodeURIComponent(bmId)}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ title: '关键架构决策（已确认）', color: 'purple' }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal((await patchRes.json()).bookmark.color, 'purple');

    // 5. POST /api/bookmarks/:id/jump 与 /quote（含 host 返回 ok: false 透传）
    const jumpRes = await fetch(`${base}/api/bookmarks/${encodeURIComponent(bmId)}/jump`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(jumpRes.status, 200);
    assert.equal(jumpCalls.length, 1);

    const quoteOkRes = await fetch(`${base}/api/bookmarks/${encodeURIComponent(bmId)}/quote`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(quoteOkRes.status, 200);
    assert.equal((await quoteOkRes.json()).ok, true);

    quoteNextResult = { ok: false, error: 'No connected Antigravity window' };
    const quoteFailRes = await fetch(`${base}/api/bookmarks/${encodeURIComponent(bmId)}/quote`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(quoteFailRes.status, 200);
    const quoteFailJson = await quoteFailRes.json();
    assert.equal(quoteFailJson.ok, false);
    assert.equal(quoteFailJson.error, 'No connected Antigravity window');

    // 6. GET /api/export & POST /api/import（非对象 body 返回 400）
    const exportMdRes = await fetch(`${base}/api/export?format=md`, {
      headers: { 'X-Sidecar-Token': SECRET_TOKEN },
    });
    assert.equal(exportMdRes.status, 200);
    assert.match(await exportMdRes.text(), /关键架构决策（已确认）/);

    const badImportRes = await fetch(`${base}/api/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify([{ title: 'not an object' }]),
    });
    assert.equal(badImportRes.status, 400);

    const importRes = await fetch(`${base}/api/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        merge: true,
        bookmarks: [{ id: 'bm_imported_1', conversationId: 'conv-2', role: 'user', title: '导入书签', color: 'rose' }],
      }),
    });
    assert.equal(importRes.status, 200);
    assert.equal((await importRes.json()).bookmarks.length, 2);

    // 7. POST /api/settings & DELETE
    const settingsRes = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ language: 'en', showFloatingButton: false }),
    });
    assert.equal(settingsRes.status, 200);
    assert.equal((await settingsRes.json()).settings.language, 'en');

    const delRes = await fetch(`${base}/api/bookmarks/${encodeURIComponent(bmId)}`, {
      method: 'DELETE',
      headers: { 'X-Sidecar-Token': SECRET_TOKEN },
    });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).bookmarks.length, 1);

    // 8. 超出 2 MiB 请求体返回 413
    const hugeBody = JSON.stringify({ title: 'x'.repeat(2 * 1024 * 1024 + 1024) });
    const tooLargeRes = await fetch(`${base}/api/bookmarks`, {
      method: 'POST',
      headers: authHeaders,
      body: hugeBody,
    });
    assert.equal(tooLargeRes.status, 413);
  } finally {
    await ui.close();
  }
});
