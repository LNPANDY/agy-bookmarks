import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const injectSource = readFileSync(join(__dirname, '..', 'lib', 'inject-client.js'), 'utf8');

class MiniElement {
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
    this.scrollTop = 0;
    this.scrollHeight = 4000;
    this.clientHeight = 700;
    this._rectTop = 0;
    this.classList = {
      _set: new Set(),
      add: (...cls) => cls.forEach(c => this.classList._set.add(c)),
      remove: (...cls) => cls.forEach(c => this.classList._set.delete(c)),
      toggle: (c, f) => (f === undefined ? (this.classList._set.has(c) ? this.classList._set.delete(c) : this.classList._set.add(c)) : f ? this.classList._set.add(c) : this.classList._set.delete(c)),
      contains: c => this.classList._set.has(c),
    };
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement || cur === this.ownerDocument.body || cur === this.ownerDocument.head) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  get children() {
    return this.childNodes.filter(n => n.nodeType === 1);
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  get textContent() {
    if (this.childNodes.length === 0) return this._text;
    return this.childNodes.map(n => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
  }
  set textContent(val) {
    this.childNodes = [];
    this._text = String(val ?? '');
  }
  get className() {
    return [...this.classList._set].join(' ');
  }
  set className(val) {
    this.classList._set = new Set(String(val || '').split(/\s+/).filter(Boolean));
  }
  setAttribute(name, value) {
    const v = String(value);
    this.attrs.set(name, v);
    if (name === 'class') this.className = v;
  }
  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }
  hasAttribute(name) {
    return this.attrs.has(name);
  }
  removeAttribute(name) {
    this.attrs.delete(name);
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
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev) {
    const set = this.listeners.get(ev.type);
    if (set) for (const fn of [...set]) fn(ev);
    return true;
  }
  getBoundingClientRect() {
    return { top: this._rectTop, left: 0, width: 600, height: 120, bottom: this._rectTop + 120, right: 600 };
  }
  matches(selector) {
    return selector.split(',').some(part => {
      const s = part.trim();
      const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(s);
      if (attrMatch) {
        const [, k, v] = attrMatch;
        if (v === undefined) return this.hasAttribute(k);
        return this.getAttribute(k) === v;
      }
      return this.tagName === s.toUpperCase();
    });
  }
  closest(selector) {
    for (let cur = this; cur; cur = cur.parentElement) {
      if (cur.matches(selector)) return cur;
    }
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
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function createHarness() {
  const doc = {
    readyState: 'complete',
    title: 'Long Chat - Antigravity',
    documentElement: null,
    head: null,
    body: null,
    createElement(tag) { return new MiniElement(tag, doc); },
    createElementNS(_ns, tag) { return new MiniElement(tag, doc); },
    createTextNode(text) { return { nodeType: 3, nodeValue: String(text), parentElement: null }; },
    getElementById(id) {
      return doc.documentElement.querySelectorAll('*').find(n => n.getAttribute('id') === id) || null;
    },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = new MiniElement('html', doc);
  doc.head = doc.documentElement.appendChild(new MiniElement('head', doc));
  doc.body = doc.documentElement.appendChild(new MiniElement('body', doc));
  const viewport = doc.body.appendChild(new MiniElement('div', doc));
  viewport.setAttribute('data-testid', 'autoscroll-viewport');
  viewport.getBoundingClientRect = () => ({ top: 0, left: 0, width: 900, height: 700, bottom: 700, right: 900 });

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Promise,
    Set,
    Map,
    Error,
    encodeURIComponent,
    decodeURIComponent,
    document: doc,
    location: { pathname: '/c/conv-long', href: 'https://127.0.0.1:59839/c/conv-long' },
    navigator: { language: 'zh-CN' },
    history: { pushState() {} },
    addEventListener() {},
    removeEventListener() {},
    MutationObserver: class { observe() {} disconnect() {} },
    __AGY_BOOKMARKS_BOOTSTRAP__: { version: '0.1.0' },
    __agyBookmarksHost(raw) {
      const req = JSON.parse(raw);
      queueMicrotask(() => {
        if (req.method === 'init') {
          sandbox.__agyBookmarksOnReply(req.id, true, { version: '0.1.0', bookmarks: [], settings: { language: 'zh-CN' } });
        }
      });
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(injectSource, sandbox);
  return { doc, viewport, sandbox, api: sandbox.__agyBookmarks };
}

test('真实 Antigravity 字段采集：userStepIndex、[data-step-index]、container.steps+trajectorySlice 与 nav.turns 区间反查', () => {
  const { doc, viewport, api } = createHarness();
  try {
    const turns = [
      { startStepIndex: 0 },
      { startStepIndex: 141 },
      { startStepIndex: 8913 },
      { startStepIndex: 8950 },
    ];
    const stepObj = { type: 132 };
    const navFiber = {
      memoizedProps: { value: { turns, jumpTo() {} } },
      return: null,
    };
    const sliceFiber = {
      memoizedProps: {
        trajectorySlice: { stepsSlice: { startIndex: 8880 }, stepsInSlice: [{}, {}, stepObj] },
      },
      return: navFiber,
    };

    // 1. 用户消息通过 props.userStepIndex 拿到 8913，并反查 turnIndex = 2
    const userEl = viewport.appendChild(doc.createElement('div'));
    userEl.setAttribute('data-testid', 'user-input-step');
    userEl.textContent = '帮我排查历史定位问题';
    userEl.__reactFiber$test = {
      memoizedProps: { userStepIndex: 8913 },
      return: sliceFiber,
    };
    const userAnchor = api._helpers.extractMessageAnchor(userEl, 'user', 0);
    assert.equal(userAnchor.stepIndex, 8913);
    assert.equal(userAnchor.turnIndex, 2);

    // 2. AI 回答通过子元素 [data-step-index] 拿到 8936，反查区间落入 turnIndex = 2（8913 <= 8936 < 8950）
    const agentEl = viewport.appendChild(doc.createElement('div'));
    agentEl.setAttribute('data-testid', 'agent-response');
    const stepChild = agentEl.appendChild(doc.createElement('div'));
    stepChild.setAttribute('data-step-index', '8936');
    stepChild.textContent = '这是第 8936 步的 AI 最终回答';
    agentEl.__reactFiber$test = { memoizedProps: {}, return: sliceFiber };
    const agentAnchor = api._helpers.extractMessageAnchor(agentEl, 'assistant', 0);
    assert.equal(agentAnchor.stepIndex, 8936);
    assert.equal(agentAnchor.turnIndex, 2);

    // 3. 分片边缘无 [data-step-index] 的 AI 回答，通过 container.steps 在 trajectorySlice.stepsInSlice 的引用推算 8880 + 2 = 8882
    const edgeAgentEl = viewport.appendChild(doc.createElement('div'));
    edgeAgentEl.setAttribute('data-testid', 'agent-response');
    edgeAgentEl.textContent = '分片边缘的历史回答';
    edgeAgentEl.__reactFiber$test = {
      memoizedProps: { container: { steps: [stepObj] } },
      return: sliceFiber,
    };
    const edgeAnchor = api._helpers.extractMessageAnchor(edgeAgentEl, 'assistant', 1);
    assert.equal(edgeAnchor.stepIndex, 8882);
    assert.equal(edgeAnchor.turnIndex, 1);
  } finally {
    api.dispose();
  }
});

test('抗历史加载漂移：异步分片加载等待 + 禁止错跳 domIndex + 漂移自动锁回 + 用户滚轮即刻释放', async () => {
  const { doc, viewport, api } = createHarness();
  try {
    const turns = [
      { startStepIndex: 0 },
      { startStepIndex: 500 },
      { startStepIndex: 1000 },
    ];
    let stopAutoScrollCalls = 0;
    const jumpedToTurnIndices = [];

    const navFiber = {
      memoizedProps: {
        value: {
          turns,
          jumpTo(idx) {
            jumpedToTurnIndices.push(idx);
            // 模拟 Antigravity 200ms 后才异步把历史分片渲染进 DOM
            setTimeout(() => {
              const histEl = viewport.appendChild(doc.createElement('div'));
              histEl.setAttribute('data-testid', 'agent-response');
              const s = histEl.appendChild(doc.createElement('div'));
              s.setAttribute('data-step-index', '520');
              s.textContent = '历史分片里的关键架构结论';
              histEl.__reactFiber$test = { memoizedProps: {}, return: containerFiber };
              // 目标当前在视口中的绝对位置 = yInContent - viewport.scrollTop
              histEl._yInContent = 1200;
              histEl.getBoundingClientRect = () => ({
                top: histEl._yInContent - viewport.scrollTop,
                left: 0,
                width: 600,
                height: 120,
                bottom: histEl._yInContent - viewport.scrollTop + 120,
                right: 600,
              });
              loadedTarget = histEl;
            }, 180);
            return true;
          },
        },
      },
      return: null,
    };
    const containerFiber = {
      memoizedProps: {
        stopAutoScroll() {
          stopAutoScrollCalls += 1;
        },
      },
      return: navFiber,
    };

    // 当前 DOM 只有最新的第 1000 步消息（第 520 步尚未加载）
    const latestEl = viewport.appendChild(doc.createElement('div'));
    latestEl.setAttribute('data-testid', 'agent-response');
    const latestStep = latestEl.appendChild(doc.createElement('div'));
    latestStep.setAttribute('data-step-index', '1005');
    latestStep.textContent = '最新一条消息';
    latestEl.__reactFiber$test = { memoizedProps: {}, return: containerFiber };

    let loadedTarget = null;
    viewport.scrollTop = 2600;

    // 跳转到尚未在 DOM 中的历史书签（stepIndex = 520, domIndex = 0）
    const res = await api.jumpToBookmark({
      id: 'bm-hist',
      conversationId: 'conv-long',
      role: 'assistant',
      stepIndex: 520,
      turnIndex: 1,
      domIndex: 0,
      fingerprint: '历史分片里的关键架构结论',
    });

    assert.equal(res.ok, true);
    assert.equal(res.jumped, true);
    assert.equal(res.strategy, 'nav+stepIndex');
    assert.deepEqual(jumpedToTurnIndices, [1]);
    assert.ok(stopAutoScrollCalls >= 1);
    assert.ok(loadedTarget, '目标历史元素应已加载');

    // 首次对齐后，目标应在理想偏移附近（约 160px）
    const initialTop = loadedTarget.getBoundingClientRect().top;
    assert.ok(Math.abs(initialTop - 160) <= 16, `expected aligned near 160, got ${initialTop}`);

    // 模拟 Antigravity 在 80ms 后又加载了一批更早历史插到上方，把目标瞬间顶偏 +650px！
    loadedTarget._yInContent += 650;
    await new Promise(r => setTimeout(r, 120));
    const recoveredTop = loadedTarget.getBoundingClientRect().top;
    assert.ok(Math.abs(recoveredTop - 160) <= 16, `scroll lock should recover drift, got ${recoveredTop}`);

    // 模拟用户主动滚轮介入 → 稳定锁必须立刻释放，不再抢滚动条
    viewport.dispatchEvent({ type: 'wheel' });
    const scrollAfterWheel = viewport.scrollTop;
    loadedTarget._yInContent += 400;
    await new Promise(r => setTimeout(r, 120));
    assert.equal(viewport.scrollTop, scrollAfterWheel, '用户滚轮后稳定锁应已释放，不能再强制改写 scrollTop');
  } finally {
    api.dispose();
  }
});
