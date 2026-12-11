'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const { execGit, runGit, runGitNetwork, readRefInventory, NETWORK_TIMEOUT_MS } = require('../src/utils/gitRun');

/** 用桩 child_process 重新加载模块，覆盖 execFileSync 异常分支 */
function loadGitRunWithStub(execFileSync) {
  const real = require('child_process');
  const stub = Object.assign({}, real, { execFileSync });
  const target = require.resolve('../src/utils/gitRun');
  const original = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === 'child_process') {
      return stub;
    }
    return original.call(this, request, parent, isMain);
  };
  delete require.cache[target];
  try {
    return require(target);
  } finally {
    Module._load = original;
    delete require.cache[target];
  }
}

test('execGit：返回 trim 后的 stdout，ENOBUFS 转可读错误', () => {
  const mod = loadGitRunWithStub((cmd, args, options) => {
    assert.equal(cmd, 'git');
    assert.deepEqual(args, ['rev-parse', 'HEAD']);
    assert.equal(options.timeout, 0);
    return '  sha-1  \n';
  });
  assert.equal(mod.execGit(['rev-parse', 'HEAD']), 'sha-1');

  const eNoBufs = loadGitRunWithStub(() => {
    const err = new Error('spawn ENOBUFS');
    err.code = 'ENOBUFS';
    throw err;
  });
  assert.throws(() => eNoBufs.execGit(['for-each-ref']), /字节上限/);
});

test('execGit：其他异常原样抛出；网络命令带 60s 超时', () => {
  const mod = loadGitRunWithStub(() => {
    throw new Error('boom');
  });
  assert.throws(() => mod.execGit(['log']), /boom/);

  let captured = null;
  const timed = loadGitRunWithStub((cmd, args, options) => {
    captured = options;
    return 'ok';
  });
  assert.equal(timed.runGit(['status'], '/repo'), 'ok');
  assert.equal(captured.timeout, 0);
  assert.equal(captured.cwd, '/repo');
  assert.equal(timed.runGitNetwork(['ls-remote'], '/repo'), 'ok');
  assert.equal(captured.timeout, NETWORK_TIMEOUT_MS);
  assert.equal(captured.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(captured.env.GCM_INTERACTIVE, 'never');
});

test('readRefInventory：无 gitRoot 返回 null，读取成功解析清单，失败降级 null', () => {
  assert.equal(readRefInventory('', () => 'refs/heads/main'), null);

  const inv = readRefInventory('/repo', () => 'refs/heads/main\nrefs/tags/v1');
  assert.deepEqual(inv.branches, ['main']);
  assert.deepEqual(inv.tags, ['v1']);

  const broken = readRefInventory('/repo', () => {
    throw new Error('git missing');
  });
  assert.equal(broken, null);
});

test('readRefInventory：默认执行器可用（真实 git 读取当前仓库）', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const inv = readRefInventory(repoRoot);
  assert.ok(inv);
  assert.ok(Array.isArray(inv.branches));
});

test('runGit 作为默认执行器可读取 HEAD', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const head = runGit(['rev-parse', 'HEAD'], repoRoot);
  assert.match(head, /^[0-9a-f]{40}$/);
});
