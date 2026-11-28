import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  antigravityUserDataDir,
  devToolsPortFile,
  manualLaunchCommand,
  pluginDataDir
} from '../lib/paths.mjs';
import {
  DEFAULT_SETTINGS,
  VALID_COLORS,
  computeAnchorKey,
  createBookmarkStore,
  normalizeFingerprint
} from '../lib/store.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'agy-bookmarks-store-test-'));
}

test('paths helpers resolve platform directories and launch commands', () => {
  assert.equal(
    antigravityUserDataDir({ platform: 'darwin', home: '/Users/alice', env: {} }),
    '/Users/alice/Library/Application Support/Antigravity'
  );
  assert.equal(
    antigravityUserDataDir({
      platform: 'win32',
      home: 'C:\\Users\\alice',
      env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' }
    }),
    'C:\\Users\\alice\\AppData\\Roaming\\Antigravity'
  );
  assert.equal(
    antigravityUserDataDir({
      platform: 'linux',
      home: '/home/alice',
      env: { XDG_CONFIG_HOME: '/custom/cfg' }
    }),
    '/custom/cfg/Antigravity'
  );
  assert.equal(
    antigravityUserDataDir({
      platform: 'darwin',
      home: '/Users/alice',
      env: { ANTIGRAVITY_USER_DATA_DIR: '/override/dir' }
    }),
    '/override/dir'
  );

  assert.equal(
    devToolsPortFile({ portFile: '/tmp/custom-port', env: { ANTIGRAVITY_CDP_PORT_FILE: '/ignored' } }),
    '/tmp/custom-port'
  );
  assert.equal(
    devToolsPortFile({ env: { ANTIGRAVITY_CDP_PORT_FILE: '/env/cdp-port' } }),
    '/env/cdp-port'
  );
  assert.equal(
    devToolsPortFile({ env: { AGY_BROWSER_ACTIVE_PORT_FILE: '/env/browser-port' } }),
    '/env/browser-port'
  );
  assert.equal(
    devToolsPortFile({ platform: 'darwin', home: '/Users/alice', env: {} }),
    '/Users/alice/Library/Application Support/Antigravity/DevToolsActivePort'
  );

  assert.equal(
    pluginDataDir('/Users/alice'),
    join('/Users/alice', '.gemini', 'antigravity', 'plugin_data', 'agy-bookmarks')
  );

  assert.match(manualLaunchCommand({ platform: 'darwin' }), /open -a Antigravity.*--remote-debugging-port=0/);
  assert.match(manualLaunchCommand({ platform: 'win32' }), /Antigravity\.exe".*--remote-debugging-port=0/);
  assert.equal(manualLaunchCommand({ platform: 'linux' }), 'antigravity --remote-debugging-port=0');
});

test('normalizeFingerprint and computeAnchorKey stabilize across volatile domIndex', () => {
  const longText = `  hello   world\n\t ${'x'.repeat(200)}`;
  const fp = normalizeFingerprint(longText);
  assert.equal(fp.length, 120);
  assert.ok(fp.startsWith('hello world x'));

  // stepIndex != null 时忽略易变的 domIndex
  const k1 = computeAnchorKey({
    conversationId: 'conv-1',
    role: 'assistant',
    stepIndex: 3,
    domIndex: 5,
    fingerprint: 'hello   world'
  });
  const k2 = computeAnchorKey({
    conversationId: 'conv-1',
    role: 'assistant',
    stepIndex: 3,
    domIndex: 99,
    fingerprint: '  hello\nworld '
  });
  const k3 = computeAnchorKey({
    conversationId: 'conv-1',
    role: 'assistant',
    stepIndex: 4,
    domIndex: 5,
    fingerprint: 'hello world'
  });
  assert.equal(k1, k2);
  assert.match(k1, /^conv-1\|assistant\|step:3\|[0-9a-f]{10}$/);
  assert.notEqual(k1, k3);

  // stepIndex == null 且 fingerprint 非空时使用 fp:${hash}，不受 domIndex 影响
  const fpKey1 = computeAnchorKey({
    conversationId: 'conv-1',
    role: 'user',
    stepIndex: null,
    domIndex: 2,
    fingerprint: 'only text'
  });
  const fpKey2 = computeAnchorKey({
    conversationId: 'conv-1',
    role: 'user',
    stepIndex: null,
    domIndex: 18,
    fingerprint: 'only text'
  });
  assert.equal(fpKey1, fpKey2);
  assert.match(fpKey1, /^conv-1\|user\|fp:[0-9a-f]{10}$/);

  // 两者皆空时兜底 dom:${domIndex}
  const domKey1 = computeAnchorKey({
    conversationId: 'conv-1',
    role: 'user',
    stepIndex: null,
    domIndex: 7,
    fingerprint: '   '
  });
  const domKey2 = computeAnchorKey({
    conversationId: 'conv-1',
    role: 'user',
    stepIndex: null,
    domIndex: 8,
    fingerprint: ''
  });
  assert.equal(domKey1, 'conv-1|user|dom:7');
  assert.notEqual(domKey1, domKey2);

  assert.deepEqual(VALID_COLORS, ['amber', 'blue', 'green', 'purple', 'rose']);
  assert.equal(DEFAULT_SETTINGS.shortcut, 'Alt+B');
});

test('CRUD, title/label fallback, turnIndex, statusCode, truncation, and onChange', () => {
  const dir = makeTempDir();
  try {
    const store = createBookmarkStore(dir);
    const events = [];
    const unsubscribe = store.onChange(evt => events.push(evt.type));

    const first = store.upsert({
      conversationId: 'conv_alpha-1',
      conversationTitle: 'T'.repeat(200),
      role: 'assistant',
      stepIndex: 2,
      domIndex: 4,
      turnIndex: 7,
      excerpt: 'E'.repeat(700),
      fingerprint: 'Same   content   here',
      title: 'L'.repeat(150),
      note: 'N'.repeat(600),
      color: 'invalid-color'
    });

    assert.equal(first.color, 'amber');
    assert.equal(first.title.length, 120);
    assert.equal('label' in first, false);
    assert.equal(first.turnIndex, 7);
    assert.equal(first.note.length, 500);
    assert.equal(first.excerpt.length, 600);
    assert.equal(first.conversationTitle.length, 160);
    assert.equal(store.get(first.id)?.id, first.id);

    // 同一 anchorKey（即使 domIndex 变化）去重更新，兼容旧 label 作为 title fallback
    const deduped = store.upsert({
      conversationId: 'conv_alpha-1',
      role: 'assistant',
      stepIndex: 2,
      domIndex: 44,
      turnIndex: -5, // 非法回退 null
      fingerprint: 'Same content here',
      color: 'blue',
      label: 'Fallback Label Title'
    });
    assert.equal(deduped.id, first.id);
    assert.equal(deduped.createdAt, first.createdAt);
    assert.equal(deduped.color, 'blue');
    assert.equal(deduped.title, 'Fallback Label Title');
    assert.equal(deduped.turnIndex, null);
    assert.equal(deduped.note, first.note);
    assert.equal(store.list().length, 1);

    // update 修改 title（并验证兼容 label fallback）
    const updated = store.update(first.id, {
      title: 'Edited Title',
      note: 'Important note',
      color: 'rose',
      conversationTitle: 'Renamed Conv'
    });
    assert.equal(updated.title, 'Edited Title');
    assert.equal(updated.note, 'Important note');
    assert.equal(updated.color, 'rose');
    assert.equal(updated.conversationTitle, 'Renamed Conv');

    const updatedViaLabel = store.update(first.id, { label: 'Legacy Patch Title' });
    assert.equal(updatedViaLabel.title, 'Legacy Patch Title');

    // update 不存在的 id 抛 404 错误
    assert.throws(
      () => store.update('missing-id', { title: 'x' }),
      err => err instanceof Error && err.statusCode === 404 && /not found/i.test(err.message)
    );

    // 非法字段校验抛 400 错误
    assert.throws(
      () => store.upsert({ conversationId: '', role: 'user' }),
      err => err instanceof Error && err.statusCode === 400
    );
    assert.throws(
      () => store.upsert({ conversationId: '../bad', role: 'user' }),
      err => err instanceof Error && err.statusCode === 400
    );
    assert.throws(
      () => store.upsert({ conversationId: 'conv-1', role: 'system' }),
      err => err instanceof Error && err.statusCode === 400
    );

    // 历史磁盘文件使用 label 字段时自动迁移读为 title
    writeFileSync(
      store.bookmarksFile,
      JSON.stringify({
        schemaVersion: 1,
        bookmarks: [
          {
            id: 'legacy-1',
            conversationId: 'conv-legacy',
            role: 'user',
            turnIndex: 3,
            label: 'Old Label On Disk',
            excerpt: 'Legacy body'
          }
        ]
      }),
      'utf8'
    );
    const legacy = store.get('legacy-1');
    assert.equal(legacy?.title, 'Old Label On Disk');
    assert.equal(legacy?.turnIndex, 3);

    // remove 与 clearConversation
    store.upsert({
      conversationId: 'conv-legacy',
      role: 'assistant',
      stepIndex: 1,
      excerpt: 'Second bookmark'
    });
    assert.equal(store.remove('does-not-exist'), false);
    assert.equal(store.remove('legacy-1'), true);
    assert.equal(store.list().length, 1);
    assert.equal(store.clearConversation('conv-legacy'), 1);
    assert.equal(store.clearConversation('conv-legacy'), 0);
    assert.equal(store.list().length, 0);

    unsubscribe();
    store.upsert({ conversationId: 'conv_after', role: 'user', excerpt: 'After unsub' });
    assert.deepEqual(events, ['upsert', 'upsert', 'update', 'update', 'upsert', 'remove', 'clear']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sorting (position vs updatedAt) and filtering (query on title, color, conversationId)', () => {
  const dir = makeTempDir();
  try {
    const store = createBookmarkStore(dir);
    store.importJson({
      bookmarks: [
        {
          id: 'b1',
          conversationId: 'conv-A',
          conversationTitle: 'Alpha Session',
          role: 'assistant',
          stepIndex: 5,
          domIndex: 10,
          turnIndex: 2,
          excerpt: 'Kubernetes ingress config',
          title: 'Ingress Guide',
          note: 'Check TLS cert',
          color: 'blue',
          createdAt: '2026-01-01T00:00:01.000Z',
          updatedAt: '2026-01-01T00:05:00.000Z'
        },
        {
          id: 'b2',
          conversationId: 'conv-A',
          conversationTitle: 'Alpha Session',
          role: 'user',
          stepIndex: 1,
          domIndex: 2,
          turnIndex: 0,
          excerpt: 'Initial prompt',
          title: 'Start',
          color: 'amber',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:01:00.000Z'
        },
        {
          id: 'b3',
          conversationId: 'conv-B',
          conversationTitle: 'Beta Debug',
          role: 'assistant',
          stepIndex: 0,
          domIndex: 0,
          turnIndex: 0,
          excerpt: 'Memory leak root cause',
          title: 'Root Cause',
          note: 'Buffer pool growth',
          color: 'rose',
          createdAt: '2026-01-01T00:02:00.000Z',
          updatedAt: '2026-01-01T00:10:00.000Z'
        }
      ]
    }, { merge: false });

    const cross = store.list();
    assert.deepEqual(cross.map(b => b.id), ['b3', 'b1', 'b2']);

    const inConvA = store.list({ conversationId: 'conv-A' });
    assert.deepEqual(inConvA.map(b => b.id), ['b2', 'b1']);

    const inConvAByTime = store.list({ conversationId: 'conv-A', sort: 'updatedAt' });
    assert.deepEqual(inConvAByTime.map(b => b.id), ['b1', 'b2']);

    assert.deepEqual(store.list({ color: 'rose' }).map(b => b.id), ['b3']);
    assert.deepEqual(store.list({ query: 'ingress guide' }).map(b => b.id), ['b1']);
    assert.deepEqual(store.list({ query: 'tls cert' }).map(b => b.id), ['b1']);
    assert.deepEqual(store.list({ query: 'BETA DEBUG' }).map(b => b.id), ['b3']);
    assert.deepEqual(store.list({ query: 'ingress', color: 'rose' }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exportJson (global & per-conversation), exportMarkdown, and importJson merge/byAnchor cleanup', () => {
  const dir = makeTempDir();
  try {
    const store = createBookmarkStore(dir);
    assert.match(store.exportMarkdown(), /No bookmarks saved/);

    const b1 = store.upsert({
      conversationId: 'conv-1',
      conversationTitle: 'Architecture Review',
      role: 'user',
      stepIndex: 1,
      turnIndex: 1,
      excerpt: 'Line 1\nLine 2',
      title: 'Key Question',
      note: 'Follow up with team',
      color: 'green'
    });
    store.upsert({
      conversationId: 'conv-2',
      conversationTitle: 'Other Session',
      role: 'assistant',
      stepIndex: 0,
      excerpt: 'Second conv excerpt',
      title: 'Other Title',
      color: 'blue'
    });
    store.setSettings({ language: 'zh-CN', showFloatingButton: false });

    const exportedAll = store.exportJson();
    assert.equal(exportedAll.schemaVersion, 1);
    assert.equal(exportedAll.bookmarks.length, 2);
    assert.equal(exportedAll.settings.language, 'zh-CN');

    // 按会话导出 JSON
    const exportedConv1 = store.exportJson({ conversationId: 'conv-1' });
    assert.equal(exportedConv1.bookmarks.length, 1);
    assert.equal(exportedConv1.bookmarks[0].conversationId, 'conv-1');

    const md = store.exportMarkdown({ conversationId: 'conv-1' });
    assert.match(md, /## Architecture Review \(`conv-1`\)/);
    assert.match(md, /\[green\] User \*\*Key Question\*\*/);
    assert.match(md, /- Note: Follow up with team/);
    assert.match(md, /> Line 1\n> Line 2/);
    assert.doesNotMatch(md, /Other Session/);

    // importJson 合并同 id 但新 anchorKey 时应清理旧 byAnchor，随后导入旧 anchorKey 应作为新条目而非覆盖已改动的 b1
    const anchorMergeRes = store.importJson({
      bookmarks: [
        {
          id: b1.id,
          conversationId: 'conv-1',
          role: 'user',
          stepIndex: 9,
          turnIndex: 4,
          excerpt: 'Brand new anchor content',
          title: 'Moved Anchor',
          color: 'purple'
        },
        {
          conversationId: 'conv-1',
          role: 'user',
          stepIndex: 1,
          excerpt: 'Line 1\nLine 2',
          title: 'Recreated At Old Anchor',
          color: 'amber'
        }
      ]
    }, { merge: true });
    assert.equal(anchorMergeRes.imported, 2);
    assert.equal(anchorMergeRes.total, 3);
    assert.equal(store.get(b1.id)?.title, 'Moved Anchor');
    assert.equal(store.get(b1.id)?.turnIndex, 4);
    assert.equal(store.get(b1.id)?.createdAt, b1.createdAt);

    // merge=false：整体替换
    const replaceRes = store.importJson({
      bookmarks: [
        {
          conversationId: 'conv-3',
          role: 'assistant',
          excerpt: 'Only item',
          label: 'Imported Legacy Label'
        }
      ]
    }, { merge: false });
    assert.deepEqual(replaceRes, { imported: 1, total: 1 });
    assert.equal(store.list()[0].title, 'Imported Legacy Label');

    // 非法导入拒收且带 statusCode = 400
    assert.throws(
      () => store.importJson(null),
      err => err instanceof Error && err.statusCode === 400 && /Invalid import payload/i.test(err.message)
    );
    assert.throws(
      () => store.importJson({ bookmarks: [{ conversationId: 'bad id!', role: 'user' }] }, { merge: false }),
      err => err instanceof Error && err.statusCode === 400 && /Invalid bookmark at index 0/i.test(err.message)
    );
    assert.equal(store.list().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupted/empty JSON recovery, settings sanitization, cache invalidation, and concurrent atomic writes', async () => {
  const dir = makeTempDir();
  try {
    const store = createBookmarkStore(dir);
    writeFileSync(store.bookmarksFile, '{ broken json', 'utf8');
    writeFileSync(store.settingsFile, '', 'utf8');

    assert.deepEqual(store.list(), []);
    assert.deepEqual(store.getSettings(), DEFAULT_SETTINGS);

    const updatedSettings = store.setSettings({
      enabled: false,
      language: 'invalid-lang',
      showOnUser: false,
      shortcut: 'Ctrl+Shift+B'
    });
    assert.equal(updatedSettings.enabled, false);
    assert.equal(updatedSettings.language, 'auto');
    assert.equal(updatedSettings.showOnUser, false);
    assert.equal(updatedSettings.shortcut, 'Ctrl+Shift+B');

    // 高频并发写入不应出现 ENOENT 或遗留临时文件
    const writes = Array.from({ length: 24 }, (_, idx) =>
      Promise.resolve().then(() =>
        store.upsert({
          conversationId: 'conv-concurrent',
          role: idx % 2 === 0 ? 'user' : 'assistant',
          stepIndex: idx,
          turnIndex: idx,
          excerpt: `Concurrent item #${idx}`
        })
      )
    );
    await Promise.all(writes);

    assert.equal(store.list({ conversationId: 'conv-concurrent' }).length, 24);
    const files = readdirSync(dir);
    assert.equal(files.filter(f => f.endsWith('.tmp')).length, 0);

    // 另一 store 实例修改磁盘后，原实例缓存按 mtimeMs/size 自动感知最新数据
    const store2 = createBookmarkStore(dir);
    store2.clearConversation('conv-concurrent');
    assert.equal(store.list().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
