'use strict';

/**
 * git 执行器与本地引用清单读取。
 *
 * 独立成模块（原 `branchResolver.js` 已按 v1.0.7 口径移除分支归因，只保留执行 git 的最小能力）：
 * - 所有调用走 `execFileSync` 参数数组，不经 shell；
 * - 网络类命令带 60s 超时并禁用交互式提示；
 * - 本地引用清单用一次 `for-each-ref`（零网络）。
 */

const { execFileSync } = require('child_process');

const { parseRefInventory } = require('./refKind');

/** 网络类 git 命令超时（ms） */
const NETWORK_TIMEOUT_MS = 60000;
/** git 输出上限（字节）：超大仓引用列表截断会导致清单不全，超限直接抛错走降级 */
const MAX_GIT_BUFFER = 32 * 1024 * 1024;

/** 执行 git（参数数组，不经 shell）；返回 trim 后的 stdout */
function execGit(args, options = {}) {
  try {
    return String(
      execFileSync('git', args, {
        encoding: 'utf8',
        maxBuffer: MAX_GIT_BUFFER,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: options.cwd,
        timeout: options.timeout || 0,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never'
        }
      }) || ''
    ).trim();
  } catch (e) {
    if (e && e.code === 'ENOBUFS') {
      throw new Error(`git 输出超过 ${MAX_GIT_BUFFER} 字节上限`);
    }
    throw e;
  }
}

/** 本地只读 git */
function runGit(args, cwd) {
  return execGit(args, { cwd });
}

/** 网络类 git（ls-remote 等），带超时与禁交互 */
function runGitNetwork(args, cwd) {
  return execGit(args, { cwd, timeout: NETWORK_TIMEOUT_MS });
}

/**
 * 读取本地 ref 清单（一次 `for-each-ref`，零网络）；读不到返回 null，
 * 由 refKind.classifyRef 退回「按分支 best effort」。
 */
function readRefInventory(gitCwd, run = runGit) {
  if (!gitCwd) {
    return null;
  }
  try {
    const out = String(run(['for-each-ref', '--format=%(refname)'], gitCwd) || '');
    return parseRefInventory(out.split('\n'));
  } catch (e) {
    return null;
  }
}

module.exports = {
  execGit,
  runGit,
  runGitNetwork,
  readRefInventory,
  NETWORK_TIMEOUT_MS,
  MAX_GIT_BUFFER
};
