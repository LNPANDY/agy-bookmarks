import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBookmarkStore } from '../lib/store.mjs';
import { startCdpHost } from '../lib/cdp-host.mjs';
import { startWebUi } from '../lib/web-ui.mjs';
import { manualLaunchCommand } from '../lib/paths.mjs';

test('E2E 全栈闭环：真实 store + cdp-host + web-ui 双向联动、鉴权、自定义 title、过滤导出与远程跳转', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bm-e2e-'));
  const portFile = join(dir, 'DevToolsActivePort');
  writeFileSync(portFile, '61234\n/devtools/browser/test\n', 'utf8');

  const evaluated = [];
  const listeners = new Set();
  const mockCdpClient = {
    socket: {
      addEventListener() {},
      close() {}
    },
    onEvent(fn) {
      listeners.add(fn);
    },
    async send(method, params = {}) {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main-frame' } } };
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return { identifier: 'script-1' };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        evaluated.push(expr);
        if (expr.includes('__agyBookmarks?.status')) {
          return {
            result: {
              value: {
                version: '0.1.0',
                healthy: true,
                conversationId: 'conv-alpha',
                conversationTitle: 'Alpha Session',
                hasFocus: true
              }
            }
          };
        }
        if (expr.includes('jumpToBookmark')) {
          return { result: { value: { ok: true, jumped: true, strategy: 'stepIndex' } } };
        }
        if (expr.includes('insertQuote')) {
          return { result: { value: { ok: true, method: 'paste' } } };
        }
        if (expr.includes('hasFocus')) {
          return { result: { value: { conversationId: 'conv-alpha', hasFocus: true } } };
        }
        return { result: { value: false } };
      }
      return {};
    }
  };

  const mockFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return [
        {
          id: 'target-1',
          type: 'page',
          title: 'Alpha Session - Antigravity',
          url: 'https://127.0.0.1:59839/c/conv-alpha',
          webSocketDebuggerUrl: 'ws://127.0.0.1:61234/devtools/page/target-1'
        }
      ];
    }
  });

  const store = createBookmarkStore(join(dir, 'data'));
  const host = startCdpHost({
    store,
    version: '0.1.0',
    portFile,
    connect: async () => mockCdpClient,
    fetchImpl: mockFetch,
    pollIntervalMs: 60000
  });

  const unsubscribe = store.onChange(() => {
    void host.broadcast('bookmarks.changed', {
      bookmarks: store.list(),
      settings: store.getSettings()
    });
  });

  const token = 'e2e-secret-token-123';
  const ui = await startWebUi({
    port: 0,
    token,
    version: '0.1.0',
    store,
    host,
    manualCommand: manualLaunchCommand()
  });

  try {
    await host.check();
    const baseUrl = `http://127.0.0.1:${ui.port}`;
    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Sidecar-Token': token
    };

    // 1. 未鉴权必须返回 401
    const unauthRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(unauthRes.status, 401);

    // 2. 获取初始状态：确认健康态、当前会话与 manualCommand（不含错误的 9222）
    const stateRes = await fetch(`${baseUrl}/api/state`, { headers: { 'X-Sidecar-Token': token } });
    assert.equal(stateRes.status, 200);
    const stateData = await stateRes.json();
    assert.equal(stateData.health.connected, true);
    assert.equal(stateData.health.healthy, true);
    assert.equal(stateData.health.activeConversationId, 'conv-alpha');
    assert.match(stateData.manualCommand, /--remote-debugging-port=0/);
    assert.doesNotMatch(stateData.manualCommand, /9222/);

    // 3. 新建两个不同会话的书签（含自定义 title 和 turnIndex）
    const create1 = await fetch(`${baseUrl}/api/bookmarks`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        conversationId: 'conv-alpha',
        conversationTitle: 'Alpha Session',
        role: 'assistant',
        stepIndex: 12,
        turnIndex: 3,
        domIndex: 2,
        title: '核心架构方案',
        note: '零混淆依赖',
        color: 'blue',
        excerpt: '这是第一条重要结论'
      })
    });
    assert.equal(create1.status, 200);
    const b1 = (await create1.json()).bookmark;
    assert.equal(b1.title, '核心架构方案');
    assert.equal(b1.turnIndex, 3);

    const create2 = await fetch(`${baseUrl}/api/bookmarks`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        conversationId: 'conv-beta',
        conversationTitle: 'Beta Session',
        role: 'user',
        stepIndex: 4,
        domIndex: 0,
        title: '另一个会话的书签',
        color: 'amber',
        excerpt: '另一个会话的内容'
      })
    });
    assert.equal(create2.status, 200);

    // 4. PATCH 修改 title 必须真实持久化
    const patchRes = await fetch(`${baseUrl}/api/bookmarks/${b1.id}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ title: '最终确认架构方案', color: 'green' })
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()).bookmark;
    assert.equal(patched.title, '最终确认架构方案');
    assert.equal(patched.color, 'green');
    assert.equal(store.get(b1.id).title, '最终确认架构方案');

    // 5. PATCH 不存在的 ID 应返回 404（非 500）
    const missingRes = await fetch(`${baseUrl}/api/bookmarks/non-existent-id`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ title: 'nope' })
    });
    assert.equal(missingRes.status, 404);

    // 6. 按会话过滤导出 JSON 仅返回该会话书签
    const exportAlpha = await fetch(`${baseUrl}/api/export?format=json&conversationId=conv-alpha`, {
      headers: { 'X-Sidecar-Token': token }
    });
    assert.equal(exportAlpha.status, 200);
    const exportedJson = await exportAlpha.json();
    assert.equal(exportedJson.bookmarks.length, 1);
    assert.equal(exportedJson.bookmarks[0].conversationId, 'conv-alpha');
    assert.equal(exportedJson.bookmarks[0].title, '最终确认架构方案');

    // 7. 远程跳转与引用发送
    const jumpRes = await fetch(`${baseUrl}/api/bookmarks/${b1.id}/jump`, {
      method: 'POST',
      headers: authHeaders
    });
    assert.equal(jumpRes.status, 200);
    const jumpData = await jumpRes.json();
    assert.equal(jumpData.ok, true);
    assert.equal(jumpData.result?.jumped, true);
    assert.equal(jumpData.result?.strategy, 'stepIndex');

    const quoteRes = await fetch(`${baseUrl}/api/bookmarks/${b1.id}/quote`, {
      method: 'POST',
      headers: authHeaders
    });
    assert.equal(quoteRes.status, 200);
    assert.equal((await quoteRes.json()).ok, true);

    // 验证确实向 CDP 窗口推送了 bookmarks.changed 广播
    assert.ok(evaluated.some(expr => expr.includes('__agyBookmarksOnEvent') && expr.includes('bookmarks.changed')));
  } finally {
    unsubscribe();
    await host.stop();
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
