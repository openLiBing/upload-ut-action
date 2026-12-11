'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isSafeRef,
  isCommitSha,
  stripRemotePrefix,
  resolveBranchName,
  parseRefInventory,
  needsInventory,
  classifyRef,
  buildUnsupportedRefMessage,
  planRefAttribution
} = require('../src/utils/refKind');

test('isSafeRef：拒绝非法/不可见字符与破坏形态，放行 git 合法字符', () => {
  assert.equal(isSafeRef('main'), true);
  assert.equal(isSafeRef('release/2026.11'), true);
  assert.equal(isSafeRef('feature/中文分支'), true);
  assert.equal(isSafeRef(''), false);
  assert.equal(isSafeRef('-x'), false);
  assert.equal(isSafeRef('a b'), false);
  assert.equal(isSafeRef('a\tb'), false);
  assert.equal(isSafeRef('a\u200bb'), false);
  assert.equal(isSafeRef('a~b'), false);
  assert.equal(isSafeRef('a..b'), false);
  assert.equal(isSafeRef('a@{b'), false);
  assert.equal(isSafeRef('@'), false);
  assert.equal(isSafeRef('/a'), false);
  assert.equal(isSafeRef('a/'), false);
  assert.equal(isSafeRef('a//b'), false);
  assert.equal(isSafeRef('a.'), false);
  assert.equal(isSafeRef('.hidden/x'), false);
  assert.equal(isSafeRef('x.lock'), false);
  assert.equal(isSafeRef('a'.repeat(256)), false);
});

test('isCommitSha：仅 40 位十六进制', () => {
  assert.equal(isCommitSha('47730efd5742287fdc25d9d3b0a1839cb6951f07'), true);
  assert.equal(isCommitSha('47730EFD5742287FDC25D9D3B0A1839CB6951F07'), true);
  assert.equal(isCommitSha('47730efd'), false);
  assert.equal(isCommitSha(''), false);
});

test('stripRemotePrefix：剥 heads/remotes 与 origin/upstream 前缀', () => {
  assert.equal(stripRemotePrefix('refs/heads/main'), 'main');
  assert.equal(stripRemotePrefix('refs/remotes/origin/feature/a'), 'feature/a');
  assert.equal(stripRemotePrefix('refs/remotes/origin'), 'origin');
  assert.equal(stripRemotePrefix('origin/x'), 'x');
  assert.equal(stripRemotePrefix('upstream/y'), 'y');
  assert.equal(stripRemotePrefix('main'), 'main');
});

test('parseRefInventory：区分分支/tag/remote，过滤 HEAD 与重复项', () => {
  const inv = parseRefInventory([
    'refs/heads/main',
    'refs/heads/main',
    'refs/tags/v1.0.0',
    'refs/remotes/origin/main',
    'refs/remotes/origin/HEAD',
    'refs/remotes/upstream/rel/1.0',
    'refs/heads/',
    'refs/stash',
    ''
  ]);
  assert.deepEqual(inv.branches.sort(), ['main', 'refs/stash', 'rel/1.0']);
  assert.deepEqual(inv.tags, ['v1.0.0']);
  assert.deepEqual(inv.remotes.sort(), ['origin', 'upstream']);
});

test('needsInventory：完整 sha / 非法 / tag 显式写法 / HEAD 不需要清单', () => {
  assert.equal(needsInventory('main'), true);
  assert.equal(needsInventory('refs/tags/v1'), false);
  assert.equal(needsInventory('47730efd5742287fdc25d9d3b0a1839cb6951f07'), false);
  assert.equal(needsInventory('HEAD'), false);
  assert.equal(needsInventory('a..b'), false);
  assert.equal(needsInventory(''), false);
});

test('classifyRef：分支 / tag / commit / unknown / illegal', () => {
  const inv = parseRefInventory([
    'refs/heads/main',
    'refs/heads/release/1.0',
    'refs/remotes/origin/main',
    'refs/tags/v1.0.0',
    'refs/tags/shared'
  ]);
  assert.equal(classifyRef('main', inv), 'branch');
  assert.equal(classifyRef('origin/main', inv), 'branch');
  assert.equal(classifyRef('release/1.0', inv), 'branch');
  assert.equal(classifyRef('v1.0.0', inv), 'tag');
  assert.equal(classifyRef('refs/tags/v9', inv), 'tag');
  // 同名分支与 tag 并存时按分支处理
  const both = parseRefInventory(['refs/heads/shared', 'refs/tags/shared']);
  assert.equal(classifyRef('shared', both), 'branch');
  assert.equal(classifyRef('origin/v1.0.0', inv), 'tag');
  assert.equal(classifyRef('47730efd5742287fdc25d9d3b0a1839cb6951f07', inv), 'commit');
  assert.equal(classifyRef('HEAD', inv), 'unknown');
  assert.equal(classifyRef('origin/HEAD', inv), 'unknown');
  assert.equal(classifyRef('relase/1.0', inv), 'unknown');
  assert.equal(classifyRef('a..b', inv), 'illegal');
  // 无清单：按分支 best effort，但 sha / tag 显式写法仍可判
  assert.equal(classifyRef('main', null), 'branch');
  assert.equal(classifyRef('v9', null), 'branch');
  assert.equal(classifyRef('refs/tags/v9', null), 'tag');
  assert.equal(classifyRef('47730efd5742287fdc25d9d3b0a1839cb6951f07', null), 'commit');

  // 清单里没有 remote 记录时，退回「剥远程前缀后按短名匹配」
  const noRemotes = parseRefInventory(['refs/heads/main']);
  assert.equal(classifyRef('origin/main', noRemotes), 'branch');
  assert.equal(resolveBranchName('origin/main', noRemotes), 'main');
  const tagsOnly = parseRefInventory(['refs/tags/v1']);
  assert.equal(classifyRef('upstream/v1', tagsOnly), 'tag');
});

test('buildUnsupportedRefMessage：四类文案各自可读', () => {
  assert.match(buildUnsupportedRefMessage('tag'), /tag 无法上传/);
  assert.match(buildUnsupportedRefMessage('commit'), /commitId 无法上传/);
  assert.match(buildUnsupportedRefMessage('illegal'), /不是合法的 git 分支名/);
  assert.match(buildUnsupportedRefMessage('unknown'), /在本地未找到对应分支/);
});

test('planRefAttribution：分支上报、其余跳过并给原因、空值沿用平台分支', () => {
  const inv = parseRefInventory(['refs/heads/main', 'refs/remotes/origin/main', 'refs/tags/v1']);
  assert.deepEqual(planRefAttribution('', inv, 'ci-branch'), {
    branchName: 'ci-branch',
    skipUploadReason: ''
  });
  assert.deepEqual(planRefAttribution('main', inv, 'ci-branch'), {
    branchName: 'main',
    skipUploadReason: ''
  });
  assert.deepEqual(planRefAttribution('origin/main', inv, 'ci-branch'), {
    branchName: 'main',
    skipUploadReason: ''
  });
  const tagPlan = planRefAttribution('v1', inv, 'ci-branch');
  assert.equal(tagPlan.branchName, 'v1');
  assert.match(tagPlan.skipUploadReason, /^ref=v1 指向 tag/);
  const shaPlan = planRefAttribution('47730efd5742287fdc25d9d3b0a1839cb6951f07', inv, 'ci-branch');
  assert.match(shaPlan.skipUploadReason, /为 commitId/);
  const unknownPlan = planRefAttribution('relase/1.0', inv, 'ci-branch');
  assert.match(unknownPlan.skipUploadReason, /在本地未找到对应分支/);
  const illegalPlan = planRefAttribution('a..b', null, 'ci-branch');
  assert.match(illegalPlan.skipUploadReason, /不是合法的 git 分支名/);
  // 控制字符在回显前被清掉，避免伪造日志行
  assert.equal(planRefAttribution('a\u0001b', null, 'ci').branchName.includes('\u0001'), false);
});
