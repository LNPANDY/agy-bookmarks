import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  INSTALL_ENTRIES,
  installPlugin,
  installationPaths,
  isSupportedNodeVersion,
  uninstallPlugin,
} from '../lib/lifecycle.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempRoots = [];

function createTempDir(prefix) {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeText(filePath, content) {
  fs.mkdirSync(dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createMockSource({ version = '0.1.0', extraLibFile = 'v1.mjs' } = {}) {
  const src = createTempDir('agy-bm-src-');
  writeText(
    join(src, 'plugin.json'),
    JSON.stringify({ name: 'agy-bookmarks', displayName: 'Agy Bookmarks', version }, null, 2)
  );
  writeText(
    join(src, 'package.json'),
    JSON.stringify({ name: 'agy-bookmarks', version, type: 'module' }, null, 2)
  );
  writeText(join(src, 'LICENSE'), 'MIT License\n');
  writeText(join(src, 'README.md'), '# Agy Bookmarks\n');
  writeText(join(src, 'README_EN.md'), '# Agy Bookmarks EN\n');
  writeText(join(src, 'assets', 'logo.svg'), '<svg></svg>');
  writeText(join(src, 'lib', 'lifecycle.mjs'), `export const v = '${version}';\n`);
  writeText(join(src, 'lib', extraLibFile), `// ${extraLibFile}\n`);
  writeText(join(src, 'lib', 'scratch.tmp'), 'temporary file should be excluded');
  writeText(join(src, 'sidecars', 'server.mjs'), '// sidecar\n');
  writeText(join(src, 'sidecars', 'cache.tmp'), 'excluded temp');
  writeText(join(src, 'scripts', 'install.mjs'), '// install\n');
  writeText(join(src, 'install.sh'), '#!/bin/sh\n');
  writeText(join(src, 'uninstall.sh'), '#!/bin/sh\n');
  writeText(join(src, 'install.ps1'), '# ps1\n');
  writeText(join(src, 'uninstall.ps1'), '# ps1\n');

  // 应当被排除的目录与临时文件
  writeText(join(src, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeText(join(src, 'node_modules', 'fake', 'index.js'), 'module.exports = {};\n');
  writeText(join(src, 'test', 'lifecycle.test.mjs'), '// test file\n');
  writeText(join(src, 'lib', 'test', 'nested.mjs'), '// nested test\n');
  writeText(join(src, 'root.tmp'), 'excluded');

  return src;
}

after(() => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('lib/lifecycle', () => {
  it('installationPaths 返回标准路径结构', () => {
    const home = createTempDir('agy-bm-home-');
    const paths = installationPaths({ home });
    assert.equal(paths.home, resolve(home));
    assert.equal(paths.pluginsDir, join(resolve(home), '.gemini', 'config', 'plugins'));
    assert.equal(paths.installed, join(resolve(home), '.gemini', 'config', 'plugins', 'agy-bookmarks'));
    assert.equal(
      paths.data,
      join(resolve(home), '.gemini', 'antigravity', 'plugin_data', 'agy-bookmarks')
    );
    assert.ok(Array.isArray(INSTALL_ENTRIES));
    assert.ok(INSTALL_ENTRIES.includes('plugin.json'));
    assert.ok(INSTALL_ENTRIES.includes('sidecars'));
  });

  it('Node 版本判断逻辑正确处理边界值', () => {
    assert.equal(isSupportedNodeVersion('22.13.0'), true);
    assert.equal(isSupportedNodeVersion('22.14.1'), true);
    assert.equal(isSupportedNodeVersion('23.0.0'), true);
    assert.equal(isSupportedNodeVersion('22.12.9'), false);
    assert.equal(isSupportedNodeVersion('20.18.0'), false);
  });

  it('首次安装：目标目录完整，排除 .git / node_modules / test / *.tmp，不破坏无关插件', () => {
    const home = createTempDir('agy-bm-home-');
    const source = createMockSource({ version: '0.1.0', extraLibFile: 'v1.mjs' });
    const paths = installationPaths({ home });

    // 预先写入其他无关插件目录，确保绝对不被破坏
    const otherPluginFile = join(paths.pluginsDir, 'agy-powertools', 'plugin.json');
    writeText(otherPluginFile, JSON.stringify({ name: 'agy-powertools', version: '1.0.0' }));

    const result = installPlugin({ source, home });
    assert.equal(result.version, '0.1.0');
    assert.equal(result.installed, paths.installed);
    assert.equal(result.data, paths.data);
    assert.equal(result.replacedExisting, false);

    // 验证必需条目已安装
    assert.equal(fs.existsSync(join(paths.installed, 'plugin.json')), true);
    assert.equal(fs.existsSync(join(paths.installed, 'package.json')), true);
    assert.equal(fs.existsSync(join(paths.installed, 'assets', 'logo.svg')), true);
    assert.equal(fs.existsSync(join(paths.installed, 'lib', 'v1.mjs')), true);
    assert.equal(fs.existsSync(join(paths.installed, 'sidecars', 'server.mjs')), true);
    assert.equal(fs.existsSync(join(paths.installed, 'install.sh')), true);
    assert.equal(fs.existsSync(join(paths.installed, 'uninstall.ps1')), true);

    // 验证排除项未被拷贝
    assert.equal(fs.existsSync(join(paths.installed, '.git')), false);
    assert.equal(fs.existsSync(join(paths.installed, 'node_modules')), false);
    assert.equal(fs.existsSync(join(paths.installed, 'test')), false);
    assert.equal(fs.existsSync(join(paths.installed, 'lib', 'test')), false);
    assert.equal(fs.existsSync(join(paths.installed, 'lib', 'scratch.tmp')), false);
    assert.equal(fs.existsSync(join(paths.installed, 'sidecars', 'cache.tmp')), false);
    assert.equal(fs.existsSync(join(paths.installed, 'root.tmp')), false);

    // 验证无关插件完好
    assert.equal(
      JSON.parse(fs.readFileSync(otherPluginFile, 'utf8')).name,
      'agy-powertools'
    );
  });

  it('覆盖更新：100% 保留用户书签数据，完整替换旧版且无残留 staging/old 目录', () => {
    const home = createTempDir('agy-bm-home-');
    const sourceV1 = createMockSource({ version: '0.1.0', extraLibFile: 'only-v1.mjs' });
    const sourceV2 = createMockSource({ version: '0.2.0', extraLibFile: 'only-v2.mjs' });
    const paths = installationPaths({ home });

    const first = installPlugin({ source: sourceV1, home });
    assert.equal(first.replacedExisting, false);

    // 写入用户珍贵书签数据
    const bookmarksFile = join(paths.data, 'bookmarks.json');
    const savedPayload = JSON.stringify(
      {
        version: 1,
        bookmarks: [
          {
            id: 'bm-1',
            title: '核心架构结论',
            note: '不要丢掉这条书签',
            color: 'amber',
          },
        ],
      },
      null,
      2
    );
    writeText(bookmarksFile, savedPayload);

    // 覆盖更新到 v0.2.0
    const second = installPlugin({ source: sourceV2, home });
    assert.equal(second.replacedExisting, true);
    assert.equal(second.version, '0.2.0');

    // 验证版本已更新且旧文件已清除
    const installedPluginJson = JSON.parse(
      fs.readFileSync(join(paths.installed, 'plugin.json'), 'utf8')
    );
    assert.equal(installedPluginJson.version, '0.2.0');
    assert.equal(fs.existsSync(join(paths.installed, 'lib', 'only-v2.mjs')), true);
    assert.equal(fs.existsSync(join(paths.installed, 'lib', 'only-v1.mjs')), false);

    // 验证书签数据毫发无损
    assert.equal(fs.readFileSync(bookmarksFile, 'utf8'), savedPayload);

    // 验证 pluginsDir 中没有残留 .staging 或 .old 目录
    const siblings = fs.readdirSync(paths.pluginsDir);
    assert.deepEqual(siblings, ['agy-bookmarks']);
  });

  it('卸载双路径闭环：默认保留数据，keepData: false 时彻底清空数据', () => {
    const home = createTempDir('agy-bm-home-');
    const source = createMockSource({ version: '0.1.0' });
    const paths = installationPaths({ home });

    installPlugin({ source, home });
    const bookmarksFile = join(paths.data, 'bookmarks.json');
    writeText(bookmarksFile, '{"bookmarks":[{"id":"bm-keep"}]}');

    // 默认卸载：保留书签数据
    const resKeep = uninstallPlugin({ home });
    assert.equal(resKeep.removedPlugin, true);
    assert.equal(resKeep.removedData, false);
    assert.equal(resKeep.installed, paths.installed);
    assert.equal(resKeep.data, paths.data);
    assert.equal(fs.existsSync(paths.installed), false);
    assert.equal(fs.existsSync(bookmarksFile), true);

    // 幂等再卸载一次
    const resRepeat = uninstallPlugin({ home });
    assert.equal(resRepeat.removedPlugin, false);
    assert.equal(resRepeat.removedData, false);
    assert.equal(fs.existsSync(bookmarksFile), true);

    // 重新安装并选择彻底清空数据
    installPlugin({ source, home });
    const resPurge = uninstallPlugin({ home, keepData: false });
    assert.equal(resPurge.removedPlugin, true);
    assert.equal(resPurge.removedData, true);
    assert.equal(fs.existsSync(paths.installed), false);
    assert.equal(fs.existsSync(paths.data), false);
  });

  it('负向测试：替换中途失败时，自动清理残缺目标并完整回滚恢复旧安装', () => {
    const home = createTempDir('agy-bm-home-');
    const sourceV1 = createMockSource({ version: '0.1.0', extraLibFile: 'stable-v1.mjs' });
    const sourceV2 = createMockSource({ version: '0.2.0', extraLibFile: 'broken-v2.mjs' });
    const paths = installationPaths({ home });

    // 先装好稳定的 v0.1.0 和用户书签
    installPlugin({ source: sourceV1, home });
    const bookmarksFile = join(paths.data, 'bookmarks.json');
    writeText(bookmarksFile, '{"bookmarks":[{"id":"bm-safe"}]}');

    // 模拟第 3 步 renameSync(staging, installed) 失败且留下残缺目录
    let swapAttempted = false;
    assert.throws(
      () =>
        installPlugin({
          source: sourceV2,
          home,
          _ops: {
            renameSync(from, to) {
              if (from.includes('.staging.') && to === paths.installed) {
                swapAttempted = true;
                // 故意在目标路径留下残缺文件，验证回滚前会无条件清理残缺目录
                fs.mkdirSync(paths.installed, { recursive: true });
                fs.writeFileSync(join(paths.installed, 'corrupt.partial'), 'partial');
                const err = new Error('Simulated EIO during atomic swap');
                err.code = 'EIO';
                throw err;
              }
              return fs.renameSync(from, to);
            },
          },
        }),
      /Simulated EIO during atomic swap/
    );

    assert.equal(swapAttempted, true);

    // 验证旧版本 v0.1.0 完整回滚恢复
    const recoveredJson = JSON.parse(
      fs.readFileSync(join(paths.installed, 'plugin.json'), 'utf8')
    );
    assert.equal(recoveredJson.version, '0.1.0');
    assert.equal(fs.existsSync(join(paths.installed, 'lib', 'stable-v1.mjs')), true);
    assert.equal(fs.existsSync(join(paths.installed, 'lib', 'broken-v2.mjs')), false);
    assert.equal(fs.existsSync(join(paths.installed, 'corrupt.partial')), false);

    // 验证无残留 staging / backup 目录，且书签数据完好
    assert.deepEqual(fs.readdirSync(paths.pluginsDir), ['agy-bookmarks']);
    assert.equal(fs.readFileSync(bookmarksFile, 'utf8'), '{"bookmarks":[{"id":"bm-safe"}]}');
  });

  it('CLI scripts/install.mjs 与 scripts/uninstall.mjs 支持 --home / --json / --purge-data', () => {
    const home = createTempDir('agy-bm-cli-home-');
    const paths = installationPaths({ home });

    const installOut = execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts', 'install.mjs'), '--home', home, '--json'],
      { encoding: 'utf8' }
    );
    const installResult = JSON.parse(installOut);
    assert.equal(installResult.installed, paths.installed);
    assert.equal(installResult.replacedExisting, false);
    assert.equal(fs.existsSync(join(paths.installed, 'plugin.json')), true);

    const bookmarksFile = join(paths.data, 'bookmarks.json');
    writeText(bookmarksFile, '{"bookmarks":[{"id":"cli-1"}]}');

    // 默认卸载保留数据
    const uninstallKeepOut = execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts', 'uninstall.mjs'), '--home', home, '--json'],
      { encoding: 'utf8' }
    );
    const uninstallKeep = JSON.parse(uninstallKeepOut);
    assert.equal(uninstallKeep.removedPlugin, true);
    assert.equal(uninstallKeep.removedData, false);
    assert.equal(fs.existsSync(bookmarksFile), true);

    // 再次安装后通过 --purge-data 清空数据
    execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts', 'install.mjs'), '--home', home, '--json'],
      { encoding: 'utf8' }
    );
    const uninstallPurgeOut = execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts', 'uninstall.mjs'), '--home', home, '--purge-data', '--json'],
      { encoding: 'utf8' }
    );
    const uninstallPurge = JSON.parse(uninstallPurgeOut);
    assert.equal(uninstallPurge.removedPlugin, true);
    assert.equal(uninstallPurge.removedData, true);
    assert.equal(fs.existsSync(paths.data), false);
  });

  it('POSIX 包装脚本 install.sh 与 uninstall.sh 可在隔离 HOME 下正常运行', () => {
    if (process.platform === 'win32') {
      return;
    }
    const home = createTempDir('agy-bm-sh-home-');
    const paths = installationPaths({ home });

    const installOut = execFileSync(
      'sh',
      [join(REPO_ROOT, 'install.sh'), '--home', home, '--json'],
      { encoding: 'utf8' }
    );
    const installRes = JSON.parse(installOut);
    assert.equal(installRes.installed, paths.installed);
    assert.equal(fs.existsSync(join(paths.installed, 'plugin.json')), true);

    const uninstallOut = execFileSync(
      'sh',
      [join(REPO_ROOT, 'uninstall.sh'), '--home', home, '--json'],
      { encoding: 'utf8' }
    );
    const uninstallRes = JSON.parse(uninstallOut);
    assert.equal(uninstallRes.removedPlugin, true);
    assert.equal(fs.existsSync(paths.installed), false);
  });

  it('负向测试：installationPaths / installPlugin / uninstallPlugin 拒绝空字符串或非法 home 参数', () => {
    const source = createMockSource({ version: '0.1.0' });

    for (const invalidHome of ['', '   ', null, 123, {}]) {
      assert.throws(() => installationPaths({ home: invalidHome }), /home/);
      assert.throws(() => installPlugin({ source, home: invalidHome }), /home/);
      assert.throws(() => uninstallPlugin({ home: invalidHome }), /home/);
    }

    // 显式传 undefined 或省略参数时正常回退默认 homedir
    const defaultPaths = installationPaths({ home: undefined });
    assert.ok(defaultPaths.installed.endsWith(join('.gemini', 'config', 'plugins', 'agy-bookmarks')));
  });

  it('负向测试：拒绝自覆盖或父/子目录嵌套安装，保护 .git 与 test 目录不被销毁', () => {
    const home = createTempDir('agy-bm-self-home-');
    const paths = installationPaths({ home });

    // 场景 1：用户直接把仓库 clone 到了目标插件目录 installed
    writeText(
      join(paths.installed, 'plugin.json'),
      JSON.stringify({ name: 'agy-bookmarks', version: '0.1.0' })
    );
    writeText(
      join(paths.installed, 'package.json'),
      JSON.stringify({ name: 'agy-bookmarks', version: '0.1.0' })
    );
    writeText(join(paths.installed, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeText(join(paths.installed, 'test', 'keep.test.mjs'), '// must survive\n');

    assert.throws(
      () => installPlugin({ source: paths.installed, home }),
      /禁止将源码目录直接安装到自身或其父\/子目录/
    );
    // 确认 .git 与 test 毫发无损
    assert.equal(fs.readFileSync(join(paths.installed, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
    assert.equal(fs.existsSync(join(paths.installed, 'test', 'keep.test.mjs')), true);

    // 场景 2：通过符号链接指向目标插件目录同样被 realpathSync 拦截（非 Windows）
    if (process.platform !== 'win32') {
      const linkParent = createTempDir('agy-bm-link-');
      const symlinkSource = join(linkParent, 'repo-link');
      fs.symlinkSync(paths.installed, symlinkSource);
      assert.throws(
        () => installPlugin({ source: symlinkSource, home }),
        /禁止将源码目录直接安装到自身或其父\/子目录/
      );
      assert.equal(fs.existsSync(join(paths.installed, '.git', 'HEAD')), true);
    }

    // 场景 3：source 是 installed 的子目录
    const nestedSub = join(paths.installed, 'subdir');
    writeText(
      join(nestedSub, 'plugin.json'),
      JSON.stringify({ name: 'agy-bookmarks', version: '0.1.0' })
    );
    writeText(
      join(nestedSub, 'package.json'),
      JSON.stringify({ name: 'agy-bookmarks', version: '0.1.0' })
    );
    assert.throws(
      () => installPlugin({ source: nestedSub, home }),
      /禁止将源码目录直接安装到自身或其父\/子目录/
    );

    // 场景 4：source 是 installed 的父目录（pluginsDir）
    writeText(
      join(paths.pluginsDir, 'plugin.json'),
      JSON.stringify({ name: 'agy-bookmarks', version: '0.1.0' })
    );
    writeText(
      join(paths.pluginsDir, 'package.json'),
      JSON.stringify({ name: 'agy-bookmarks', version: '0.1.0' })
    );
    assert.throws(
      () => installPlugin({ source: paths.pluginsDir, home }),
      /禁止将源码目录直接安装到自身或其父\/子目录/
    );

    // 验证全过程无残留 staging / old 目录
    assert.equal(
      fs.readdirSync(paths.pluginsDir).some((name) => name.includes('.staging.') || name.includes('.old.')),
      false
    );
  });

  it('Windows 文件锁（EPERM/EBUSY）瞬时重试成功，持续占用时给出明确退出指引且保留原安装', () => {
    const home = createTempDir('agy-bm-lock-');
    const sourceV1 = createMockSource({ version: '0.2.0' });
    const sourceV2 = createMockSource({ version: '0.2.1' });
    const paths = installationPaths({ home });

    installPlugin({ source: sourceV1, home });

    // 场景 1：前 2 次 EBUSY 瞬时锁后第 3 次成功
    let transientCalls = 0;
    const retryRes = installPlugin({
      source: sourceV2,
      home,
      _ops: {
        sleepSync() {},
        renameSync(from, to) {
          if (from === paths.installed && transientCalls < 2) {
            transientCalls += 1;
            const err = new Error('EBUSY: resource busy or locked');
            err.code = 'EBUSY';
            throw err;
          }
          return fs.renameSync(from, to);
        },
      },
    });
    assert.equal(transientCalls, 2);
    assert.equal(retryRes.version, '0.2.1');

    // 场景 2：持续 EPERM 占用，报错包含退出 Antigravity 指引且不损坏原安装、无 staging 残留
    assert.throws(
      () =>
        installPlugin({
          source: sourceV1,
          home,
          _ops: {
            sleepSync() {},
            renameSync(from) {
              if (from === paths.installed) {
                const err = new Error('EPERM: operation not permitted');
                err.code = 'EPERM';
                throw err;
              }
              return fs.renameSync(from, paths.installed);
            },
          },
        }),
      /完全退出 Antigravity/
    );
    const stillJson = JSON.parse(fs.readFileSync(join(paths.installed, 'plugin.json'), 'utf8'));
    assert.equal(stillJson.version, '0.2.1');
    assert.deepEqual(fs.readdirSync(paths.pluginsDir), ['agy-bookmarks']);
  });
});
