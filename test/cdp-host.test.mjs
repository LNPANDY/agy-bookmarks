import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBookmarkStore } from '../lib/store.mjs';
import { isHubTarget, isLoopbackHttpsPage, startCdpHost } from '../lib/cdp-host.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'agy-bookmarks-cdp-test-'));
}

function createMockCdpClient({
  mainFrameId = 'frame-main',
  origin = 'https://127.0.0.1:44444',
  version = '0.1.0',
  healthy = true,
  conversationId = 'conv-42',
  conversationTitle = 'Test Session',
  hasFocus = true,
  jumpResult = { ok: true, matched: 'step' },
  insertResult = { ok: true },
  onJump = null,
  onInsert = null
} = {}) {
  const listeners = new Set();
  const closeListeners = new Set();
  const sent = [];
  const replies = [];
  const eventsReceived = [];
  let closed = false;
  let needsReinject = false;
  let disposed = false;

  const emit = event => {
    for (const fn of listeners) {
      fn(event);
    }
  };

  const client = {
    sent,
    replies,
    eventsReceived,
    emit,
    get closed() {
      return closed;
    },
    get disposed() {
      return disposed;
    },
    setNeedsReinject(val) {
      needsReinject = val;
    },
    socket: {
      readyState: 1,
      addEventListener(type, fn) {
        if (type === 'close') closeListeners.add(fn);
      },
      close() {
        if (closed) return;
        closed = true;
        for (const fn of closeListeners) fn();
      }
    },
    onEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async send(method, params = {}) {
      sent.push({ method, params });

      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: mainFrameId } } };
      }
      if (method === 'Runtime.enable') {
        emit({
          method: 'Runtime.executionContextCreated',
          params: {
            context: {
              id: 101,
              origin,
              auxData: { isDefault: true, frameId: mainFrameId }
            }
          }
        });
        return {};
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return { identifier: 'script-id-1' };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        if (expr.includes('__agyBookmarksOnReply')) {
          const m = expr.match(/__agyBookmarksOnReply\?\.\((.*)\)$/);
          if (m) {
            const parsed = JSON.parse(`[${m[1]}]`);
            replies.push({
              id: parsed[0],
              ok: parsed[1],
              payload: parsed[2],
              contextId: params.contextId
            });
          }
          return { result: { value: undefined } };
        }
        if (expr.includes('__agyBookmarksOnEvent')) {
          const m = expr.match(/__agyBookmarksOnEvent\?\.\((.*)\)$/);
          if (m) {
            const parsed = JSON.parse(`[${m[1]}]`);
            eventsReceived.push({ event: parsed[0], payload: parsed[1] });
          }
          return { result: { value: undefined } };
        }
        if (expr.includes('__agyBookmarks?.dispose?.()')) {
          disposed = true;
          return { result: { value: undefined } };
        }
        if (expr.includes('__agyBookmarks?.jumpToBookmark?.')) {
          onJump?.();
          return { result: { value: jumpResult } };
        }
        if (expr.includes('__agyBookmarks?.insertQuote?.')) {
          onInsert?.();
          return { result: { value: insertResult } };
        }
        if (expr.includes('__agyBookmarksBootPending') && params.returnByValue) {
          return { result: { value: needsReinject } };
        }
        if (expr.includes('hasFocus') && !expr.includes('conversationTitle') && params.returnByValue) {
          return {
            result: {
              value: {
                conversationId,
                hasFocus
              }
            }
          };
        }
        if (expr.includes('conversationTitle') && params.returnByValue) {
          return {
            result: {
              value: {
                version,
                healthy,
                conversationId,
                conversationTitle,
                focused: hasFocus,
                error: ''
              }
            }
          };
        }
        return { result: { value: undefined } };
      }
      return {};
    },
    close() {
      client.socket.close();
    }
  };

  return client;
}

async function flushMicrotasks() {
  await new Promise(resolve => setTimeout(resolve, 15));
}

test('isLoopbackHttpsPage and isHubTarget filter valid Antigravity targets strictly', () => {
  assert.equal(
    isLoopbackHttpsPage({ type: 'page', url: 'https://127.0.0.1:44321/c/abc_123', title: 'Antigravity' }),
    true
  );
  assert.equal(
    isLoopbackHttpsPage({ type: 'page', url: 'https://localhost:8443/', title: 'Antigravity' }),
    true
  );
  assert.equal(
    isLoopbackHttpsPage({ type: 'page', url: 'https://[::1]:8443/powertools', title: 'Hub' }),
    true
  );
  assert.equal(
    isLoopbackHttpsPage({ type: 'iframe', url: 'https://127.0.0.1:44321/c/abc', title: 'Antigravity' }),
    false
  );
  assert.equal(
    isLoopbackHttpsPage({ type: 'background_page', url: 'https://127.0.0.1:44321/', title: 'Antigravity' }),
    false
  );
  assert.equal(
    isLoopbackHttpsPage({ type: 'page', url: 'http://127.0.0.1:44321/c/abc', title: 'Antigravity' }),
    true
  );
  assert.equal(
    isHubTarget({ type: 'page', url: 'http://127.0.0.1:44321/c/abc', title: 'Antigravity' }),
    true
  );
  for (const url of ['http://example.com:44321/c/abc', 'http://127.0.0.1/c/abc', 'http://user:pass@127.0.0.1:44321/c/abc', 'file:///c/abc']) {
    assert.equal(isHubTarget({ type: 'page', url, title: 'Antigravity' }), false);
  }
  assert.equal(
    isLoopbackHttpsPage({ type: 'page', url: 'https://example.com/c/abc', title: 'Antigravity' }),
    false
  );
  assert.equal(
    isLoopbackHttpsPage({ type: 'page', url: 'https://127.0.0.1:44321/devtools', title: 'DevTools - Antigravity' }),
    false
  );

  assert.equal(
    isHubTarget({ type: 'page', url: 'https://127.0.0.1:44321/c/conv_123', title: 'Chat' }),
    true
  );
  assert.equal(
    isHubTarget({ type: 'page', url: 'https://127.0.0.1:44321/customizations', title: 'Settings' }),
    true
  );
  assert.equal(
    isHubTarget({ type: 'page', url: 'https://127.0.0.1:44321/automations', title: 'Auto' }),
    true
  );
  assert.equal(
    isHubTarget({ type: 'page', url: 'https://127.0.0.1:44321/powertools', title: 'Tools' }),
    true
  );
  assert.equal(
    isHubTarget({ type: 'page', url: 'https://127.0.0.1:44321/unknown-route', title: 'My Antigravity Window' }),
    true
  );
  assert.equal(
    isHubTarget({ type: 'page', url: 'https://127.0.0.1:44321/unknown-route', title: 'Other App' }),
    false
  );
});

test('startCdpHost attaches, validates bindingCalled context & payload size, replies with contextId, dispatches RPCs, broadcasts, jumps, reinjects, and disposes', async () => {
  const dir = makeTempDir();
  const portFile = join(dir, 'DevToolsActivePort');
  const injectScriptPath = join(dir, 'inject-client.js');
  writeFileSync(portFile, '9222\n/devtools/browser/test\n', 'utf8');
  writeFileSync(injectScriptPath, 'globalThis.__agyBookmarksFixtureLoaded = true;', 'utf8');

  const store = createBookmarkStore(join(dir, 'data'));
  const origin = 'https://127.0.0.1:44444';
  const mockClient = createMockCdpClient({ origin, version: '0.1.0' });
  const targets = [
    {
      id: 'target-1',
      type: 'page',
      title: 'Antigravity',
      url: `${origin}/c/conv-42`,
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/target-1'
    },
    {
      id: 'devtools-1',
      type: 'page',
      title: 'DevTools',
      url: 'devtools://devtools/bundled/inspector.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/devtools-1'
    }
  ];

  const host = startCdpHost({
    store,
    version: '0.1.0',
    portFile,
    injectScriptPath,
    pollIntervalMs: 0,
    connect: async () => mockClient,
    fetchImpl: async () => ({ ok: true, json: async () => targets })
  });

  try {
    await host.ready;

    const methods = mockClient.sent.map(c => c.method);
    assert.deepEqual(methods.slice(0, 6), [
      'Page.enable',
      'Page.getFrameTree',
      'Runtime.enable',
      'Runtime.addBinding',
      'Page.addScriptToEvaluateOnNewDocument',
      'Runtime.evaluate'
    ]);
    assert.equal(mockClient.sent[3].params.name, '__agyBookmarksHost');
    const injectedSource = mockClient.sent[4].params.source;
    assert.match(injectedSource, /location\.origin!==/);
    assert.match(injectedSource, /window!==window\.top/);
    assert.match(injectedSource, /__AGY_BOOKMARKS_BOOTSTRAP__/);
    assert.match(injectedSource, /__agyBookmarksFixtureLoaded/);

    // 1) 非法 executionContextId 必须被拒绝
    mockClient.emit({
      method: 'Runtime.executionContextCreated',
      params: { context: { id: 202, origin, auxData: { isDefault: true, frameId: 'frame-iframe' } } }
    });
    mockClient.emit({
      method: 'Runtime.executionContextCreated',
      params: { context: { id: 203, origin: 'https://127.0.0.1:9999', auxData: { isDefault: true, frameId: 'frame-main' } } }
    });
    mockClient.emit({
      method: 'Runtime.executionContextCreated',
      params: { context: { id: 204, origin, auxData: { isDefault: false, frameId: 'frame-main' } } }
    });

    for (const badCtx of [999, 202, 203, 204]) {
      mockClient.emit({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agyBookmarksHost',
          executionContextId: badCtx,
          payload: JSON.stringify({ id: 1, method: 'ping' })
        }
      });
    }
    await flushMicrotasks();
    assert.equal(mockClient.replies.length, 0);

    // 2) 超大 payload (> 262144 bytes) 必须被拒绝
    mockClient.emit({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agyBookmarksHost',
        executionContextId: 101,
        payload: JSON.stringify({ id: 2, method: 'ping', pad: 'a'.repeat(270000) })
      }
    });
    await flushMicrotasks();
    assert.equal(mockClient.replies.length, 0);

    // 3) 合法上下文 RPC 全量分发测试 + 确认回包绑定 contextId: 101
    const sendRpc = async (id, method, params) => {
      const before = mockClient.replies.length;
      mockClient.emit({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agyBookmarksHost',
          executionContextId: 101,
          payload: JSON.stringify({ id, method, params })
        }
      });
      await flushMicrotasks();
      assert.equal(mockClient.replies.length, before + 1);
      const reply = mockClient.replies[mockClient.replies.length - 1];
      assert.equal(reply.contextId, 101);
      return reply;
    };

    const pingReply = await sendRpc(10, 'ping');
    assert.equal(pingReply.ok, true);
    assert.deepEqual(pingReply.payload, { ok: true, version: '0.1.0' });

    const initReply = await sendRpc(11, 'init');
    assert.equal(initReply.ok, true);
    assert.equal(initReply.payload.version, '0.1.0');
    assert.deepEqual(initReply.payload.bookmarks, []);

    const upsertReply = await sendRpc(12, 'bookmarks.upsert', {
      conversationId: 'conv-42',
      conversationTitle: 'Test Session',
      role: 'assistant',
      stepIndex: 3,
      turnIndex: 2,
      excerpt: 'Key takeaway',
      title: 'Takeaway',
      color: 'purple'
    });
    assert.equal(upsertReply.ok, true);
    const createdId = upsertReply.payload.bookmark.id;
    assert.equal(upsertReply.payload.bookmark.title, 'Takeaway');
    assert.equal(upsertReply.payload.bookmark.turnIndex, 2);
    assert.equal(upsertReply.payload.bookmarks.length, 1);

    const listReply = await sendRpc(13, 'bookmarks.list', { conversationId: 'conv-42' });
    assert.equal(listReply.ok, true);
    assert.equal(listReply.payload.bookmarks.length, 1);

    const updateReply = await sendRpc(14, 'bookmarks.update', {
      id: createdId,
      title: 'Updated Takeaway',
      note: 'Remember this'
    });
    assert.equal(updateReply.ok, true);
    assert.equal(updateReply.payload.bookmark.title, 'Updated Takeaway');

    const mdReply = await sendRpc(15, 'bookmarks.exportMarkdown', { conversationId: 'conv-42' });
    assert.equal(mdReply.ok, true);
    assert.match(mdReply.payload.markdown, /Updated Takeaway/);

    const settingsSetReply = await sendRpc(16, 'settings.set', { language: 'en' });
    assert.equal(settingsSetReply.ok, true);
    assert.equal(settingsSetReply.payload.settings.language, 'en');

    const settingsGetReply = await sendRpc(17, 'settings.get');
    assert.equal(settingsGetReply.ok, true);
    assert.equal(settingsGetReply.payload.settings.language, 'en');

    const removeReply = await sendRpc(18, 'bookmarks.remove', { id: createdId });
    assert.equal(removeReply.ok, true);
    assert.equal(removeReply.payload.removed, true);
    assert.equal(removeReply.payload.bookmarks.length, 0);

    const unknownReply = await sendRpc(19, 'does.not.exist');
    assert.equal(unknownReply.ok, false);
    assert.match(unknownReply.payload.message, /Unknown RPC method/);

    // 4) executionContextDestroyed 后旧上下文必须被拒绝
    mockClient.emit({
      method: 'Runtime.executionContextDestroyed',
      params: { executionContextId: 101 }
    });
    const beforeDestroyed = mockClient.replies.length;
    mockClient.emit({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agyBookmarksHost',
        executionContextId: 101,
        payload: JSON.stringify({ id: 20, method: 'ping' })
      }
    });
    await flushMicrotasks();
    assert.equal(mockClient.replies.length, beforeDestroyed);

    // 5) broadcast、jumpToBookmark、insertQuote、getActiveConversation、health
    await host.broadcast('bookmarks.changed', { count: 0 });
    assert.equal(mockClient.eventsReceived.length, 1);
    assert.equal(mockClient.eventsReceived[0].event, 'bookmarks.changed');

    const jumpRes = await host.jumpToBookmark({ id: 'b1', conversationId: 'conv-42' });
    assert.deepEqual(jumpRes, { ok: true, matched: 'step' });

    const quoteRes = await host.insertQuote('> quoted text');
    assert.deepEqual(quoteRes, { ok: true });

    const activeConv = await host.getActiveConversation();
    assert.deepEqual(activeConv, { conversationId: 'conv-42', conversationTitle: 'Test Session' });

    const health = await host.health();
    assert.equal(health.connected, true);
    assert.equal(health.healthy, true);
    assert.equal(health.windowCount, 1);
    assert.equal(health.activeConversationId, 'conv-42');
    assert.equal(health.debugPortFound, true);

    // 6) 页面刷新后 __agyBookmarks 失效触发自动重注
    mockClient.setNeedsReinject(true);
    const evalsBefore = mockClient.sent.filter(
      c => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('__agyBookmarksFixtureLoaded')
    ).length;
    await host.check();
    const evalsAfter = mockClient.sent.filter(
      c => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('__agyBookmarksFixtureLoaded')
    ).length;
    assert.equal(evalsAfter, evalsBefore + 1);

    // 7) stop() 清理 scriptId、调用 dispose 并关闭 WebSocket
    await host.stop();
    assert.equal(mockClient.disposed, true);
    assert.equal(mockClient.closed, true);
    assert.ok(
      mockClient.sent.some(
        c =>
          c.method === 'Page.removeScriptToEvaluateOnNewDocument' &&
          c.params.identifier === 'script-id-1'
      )
    );

    const noWinJump = await host.jumpToBookmark({ id: 'b1' });
    assert.equal(noWinJump.ok, false);
    assert.match(noWinJump.error, /No connected/i);
  } finally {
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-window routing prioritizes matching conversationId > focused window > others', async () => {
  const dir = makeTempDir();
  const portFile = join(dir, 'DevToolsActivePort');
  const injectScriptPath = join(dir, 'inject-client.js');
  writeFileSync(portFile, '9222\n/devtools/browser/test\n', 'utf8');
  writeFileSync(injectScriptPath, 'globalThis.__agyBookmarksFixtureLoaded = true;', 'utf8');

  const store = createBookmarkStore(join(dir, 'data'));
  const origin = 'https://127.0.0.1:44444';
  const callOrder = [];

  const clientsByUrl = {
    'ws://127.0.0.1:9222/w1': createMockCdpClient({
      origin,
      conversationId: 'conv-1',
      hasFocus: false,
      jumpResult: { ok: true, win: 'w1' },
      insertResult: { ok: true, win: 'w1' },
      onJump: () => callOrder.push('jump:w1'),
      onInsert: () => callOrder.push('insert:w1')
    }),
    'ws://127.0.0.1:9222/w2': createMockCdpClient({
      origin,
      conversationId: 'conv-2',
      hasFocus: true,
      jumpResult: { ok: true, win: 'w2' },
      insertResult: { ok: true, win: 'w2' },
      onJump: () => callOrder.push('jump:w2'),
      onInsert: () => callOrder.push('insert:w2')
    }),
    'ws://127.0.0.1:9222/w3': createMockCdpClient({
      origin,
      conversationId: 'conv-3',
      hasFocus: false,
      jumpResult: { ok: true, win: 'w3' },
      insertResult: { ok: true, win: 'w3' },
      onJump: () => callOrder.push('jump:w3'),
      onInsert: () => callOrder.push('insert:w3')
    })
  };

  const targets = [
    { id: 'w1', type: 'page', title: 'Antigravity', url: `${origin}/c/conv-1`, webSocketDebuggerUrl: 'ws://127.0.0.1:9222/w1' },
    { id: 'w2', type: 'page', title: 'Antigravity', url: `${origin}/c/conv-2`, webSocketDebuggerUrl: 'ws://127.0.0.1:9222/w2' },
    { id: 'w3', type: 'page', title: 'Antigravity', url: `${origin}/c/conv-3`, webSocketDebuggerUrl: 'ws://127.0.0.1:9222/w3' }
  ];

  const host = startCdpHost({
    store,
    version: '0.1.0',
    portFile,
    injectScriptPath,
    pollIntervalMs: 0,
    connect: async wsUrl => clientsByUrl[wsUrl],
    fetchImpl: async () => ({ ok: true, json: async () => targets })
  });

  try {
    await host.ready;

    // 1) jumpToBookmark 命中 conversationId === 'conv-3' 的 w3（即使 w2 聚焦）
    const res1 = await host.jumpToBookmark({ id: 'b1', conversationId: 'conv-3' });
    assert.deepEqual(res1, { ok: true, win: 'w3' });
    assert.deepEqual(callOrder, ['jump:w3']);

    // 2) jumpToBookmark 无窗口匹配 conversationId 时，优先聚焦窗口 w2
    callOrder.length = 0;
    const res2 = await host.jumpToBookmark({ id: 'b2', conversationId: 'conv-other' });
    assert.deepEqual(res2, { ok: true, win: 'w2' });
    assert.deepEqual(callOrder, ['jump:w2']);

    // 3) insertQuote 优先聚焦窗口 w2
    callOrder.length = 0;
    const res3 = await host.insertQuote('quote text');
    assert.deepEqual(res3, { ok: true, win: 'w2' });
    assert.deepEqual(callOrder, ['insert:w2']);
  } finally {
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
