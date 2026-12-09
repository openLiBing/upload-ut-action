'use strict';

/**
 * 多仓归因编排（upload-ut-action）：把「三个可选输入 + 扫描根 git 元数据 + 平台上下文」
 * 装配成最终上报归属（gitUrl / branchName / commitId / OBS 仓名）。
 *
 * 设计原则与姊妹仓 upload-sarif-action / code-metrics-action 同口径：
 * - 推断优先、输入仅覆盖：三输入全缺省时单仓自扫行为与 v1.0.2 逐字段一致；
 * - 多仓门控：仅 `repository` 显式或扫描根 remote 可解析且 ≠ 平台仓时启用 git 推断；
 * - 失败 fail-open：git 不可用 / 解析失败告警并回落平台值，不中断上报。
 */

const fs = require('fs');
const path = require('path');

const {
  extractCleanGitUrl,
  isFullGitUrl,
  isValidRepoShortName,
  isRepoUrlOf,
  resolveGitUrl,
  resolveObsRepoName,
  ownerRepoFromInput
} = require('./repository');
const { isSafeRef, resolveBranchForRef, logBranchResolution, runGit, runGitNetwork } = require('./branchResolver');

const MAX_PATH_INPUT = 512;
const MAX_GIT_SEARCH_DEPTH = 3;

/** 日志清洗：去控制字符与换行，防日志行伪造 */
function scrub(value) {
  return String(value == null ? '' : value)
    .replace(/[\p{Cc}]+/gu, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** `'./'` 与 `'.'` 视同未提供（GitCode runner 会把 action.yml default 注入 INPUT_*） */
function normalizePathInput(input) {
  const value = String(input || '').trim();
  if (!value || value === './' || value === '.') {
    return '';
  }
  return value;
}

/** 目录本身是否含 .git（目录或 worktree 的 gitdir 文件都算） */
function hasGitDir(dir) {
  try {
    return fs.existsSync(path.join(dir, '.git'));
  } catch (e) {
    return false;
  }
}

/** 在起始目录下查找 git 根：命中 start/.git 直接返回，否则向下最多 3 层 */
function findGitRoot(startDir, maxDepth = MAX_GIT_SEARCH_DEPTH) {
  const root = path.resolve(startDir);
  if (hasGitDir(root)) {
    return root;
  }
  let level = [root];
  for (let depth = 1; depth <= maxDepth; depth += 1) {
    const next = [];
    for (const dir of level) {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === '.git') {
          continue;
        }
        const child = path.join(dir, entry.name);
        if (hasGitDir(child)) {
          return child;
        }
        next.push(child);
      }
    }
    if (next.length === 0) {
      break;
    }
    level = next;
  }
  return '';
}

/** 路径是否位于工作区内 */
function isWithinWorkspace(resolvedPath, workspaceRoot) {
  const child = path.resolve(resolvedPath);
  const root = path.resolve(workspaceRoot);
  const rel = path.relative(root, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/** 派生扫描根：path 非空则校验（存在、目录、realpath 后位于工作区内）；缺省 workspace */
function resolveScanRoot(pathInput, workspace) {
  const normalized = normalizePathInput(pathInput);
  if (!normalized) {
    return workspace;
  }
  if (normalized.length > MAX_PATH_INPUT) {
    throw new Error(`path 过长（上限 ${MAX_PATH_INPUT} 字符）: ${scrub(normalized).slice(0, 64)}...`);
  }
  const resolved = path.resolve(workspace, normalized);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (e) {
    throw new Error(`path 目录不存在或不可访问: ${scrub(normalized)}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`path 不是目录: ${scrub(normalized)}`);
  }
  let realRoot;
  let realScan;
  try {
    realRoot = fs.realpathSync(workspace);
    realScan = fs.realpathSync(resolved);
  } catch (e) {
    throw new Error(`path 无法解析（权限不足或符号链接异常）: ${scrub(normalized)}`);
  }
  if (!isWithinWorkspace(realScan, realRoot)) {
    throw new Error(`path 必须位于工作区内（不允许 '../' 或绝对路径越界）: ${scrub(normalized)}`);
  }
  return resolved;
}

/** 读取扫描根 origin remote（失败返回空串） */
function readRemoteUrl(gitRoot, run) {
  if (!gitRoot) {
    return '';
  }
  try {
    return String(run(['remote', 'get-url', 'origin'], gitRoot)).trim();
  } catch (e) {
    return '';
  }
}

/** 40 位十六进制提交 */
function isFullSha(value) {
  return /^[0-9a-f]{40}$/i.test(String(value || '').trim());
}

/**
 * 装配归因结果。
 *
 * @param {object} params
 * @param {{repository?:string, ref?:string, path?:string}} params.inputs
 * @param {string} params.workspace
 * @param {boolean} params.isGitHub
 * @param {{gitUrl:string, branchName:string, commitId:string, repoName:string, repo:string}} params.platform
 * @param {Function} [params.run] 本地 git 执行器
 * @param {Function} [params.netRun] 网络类 git 执行器
 */
function resolveAttribution(params) {
  const inputs = params.inputs || {};
  const workspace = params.workspace;
  const isGitHub = Boolean(params.isGitHub);
  const platform = params.platform || {};
  const run = params.run || runGit;
  const netRun = params.netRun || runGitNetwork;

  const repositoryInput = String(inputs.repository || '').trim();
  const refInput = String(inputs.ref || '').trim();

  if (repositoryInput && !isFullGitUrl(repositoryInput) && !isValidRepoShortName(repositoryInput)) {
    throw new Error(
      `repository 仅支持完整 git URL 或 owner/name 短写，实际输入: ${scrub(extractCleanGitUrl(repositoryInput))}`
    );
  }

  const scanRoot = resolveScanRoot(inputs.path, workspace);
  const gitRoot = findGitRoot(scanRoot);
  const remoteUrl = readRemoteUrl(gitRoot, run);

  const platformRepo = String(platform.repo || '').trim();
  const multiRepo =
    Boolean(repositoryInput) ||
    Boolean(gitRoot && isFullGitUrl(remoteUrl) && platformRepo && !isRepoUrlOf(remoteUrl, platformRepo));
  const targetOwnerRepo = repositoryInput ? ownerRepoFromInput(repositoryInput) : '';
  const gitRootIsTarget = Boolean(
    gitRoot && (targetOwnerRepo ? isRepoUrlOf(remoteUrl, targetOwnerRepo) : multiRepo)
  );
  if (!gitRoot && (repositoryInput || refInput)) {
    console.log('[WARN] 多仓模式未找到扫描根 .git，commitId 将回落 ref/平台触发 sha，可能不代表目标仓');
  }
  if (gitRoot && !gitRootIsTarget && (repositoryInput || multiRepo)) {
    console.log(
      `[WARN] 扫描根 git 不是目标仓工作副本（remote=${scrub(remoteUrl) || '(空)'}），` +
        '不使用扫描根 HEAD/本地分支做归因'
    );
  }

  // ---- branchName ----
  let branchName = String(platform.branchName || '');
  if (refInput) {
    if (!isSafeRef(refInput)) {
      console.log(`[WARN] ref=${scrub(refInput)} 不是合法的 git 引用（含非法字符），已忽略解析，回落平台分支`);
    } else if (gitRootIsTarget) {
      const res = resolveBranchForRef(gitRoot, refInput, run, netRun);
      logBranchResolution(refInput, res);
      branchName = res.branch || String(platform.branchName || '');
      if (res.branch === null) {
        console.log(`[WARN] ref=${scrub(refInput)} 未能解析到所属分支，已回落平台分支 ${scrub(platform.branchName)}`);
      }
    } else {
      branchName = refInput;
      console.log(`[branch] ref=${scrub(refInput)} 按声明值上报（扫描根非目标仓工作副本，跳过本地解析）`);
    }
  } else if (multiRepo && gitRootIsTarget) {
    branchName = inferBranchFromGit(gitRoot, run, netRun, platform);
  }

  // ---- commitId ----
  let commitId = String(platform.commitId || '');
  let commitSource = 'platform';
  if (multiRepo) {
    let head = '';
    if (gitRootIsTarget) {
      try {
        head = String(run(['rev-parse', 'HEAD'], gitRoot)).trim();
      } catch (e) {
        head = '';
      }
    }
    if (head) {
      commitId = head;
      commitSource = 'scan-root';
    } else if (isFullSha(refInput)) {
      commitId = refInput.toLowerCase();
      commitSource = 'ref';
    }
  }

  // ---- gitUrl / obsRepoName ----
  const inferredTargetUrl =
    multiRepo && gitRootIsTarget && isFullGitUrl(remoteUrl) ? extractCleanGitUrl(remoteUrl) : '';
  // 与 resolvePlatformContext 的存量口径一致：上报 gitUrl 不带 `.git` 后缀，
  // 避免同一仓在单仓/多仓模式落成两个不同的 gitUrl
  const rawGitUrl = repositoryInput
    ? resolveGitUrl(repositoryInput, remoteUrl || platform.gitUrl, isGitHub)
    : inferredTargetUrl || extractCleanGitUrl(platform.gitUrl);
  const gitUrl = rawGitUrl.replace(/\.git$/i, '');
  const obsRepoName = repositoryInput
    ? resolveObsRepoName(repositoryInput, platform.repoName)
    : inferredTargetUrl
      ? resolveObsRepoName(inferredTargetUrl, platform.repoName)
      : String(platform.repoName || 'unknown-repo');

  console.log(
    `[repo] repository=${scrub(repositoryInput) || '(推断)'} ref=${scrub(refInput) || '(推断)'} ` +
      `path=${scrub(normalizePathInput(inputs.path)) || './'} 模式=${multiRepo ? '多仓' : '单仓'}`
  );
  if (repositoryInput && obsRepoName !== String(platform.repoName || '')) {
    console.log(`[obs] OBS 仓名按 repository 归因: ${scrub(obsRepoName)}（平台仓名 ${scrub(platform.repoName)}）`);
  }
  console.log(`[commit] commitId=${scrub(commitId) || '(空)'}（来源：${commitSource}）`);

  return { scanRoot, gitRoot, multiRepo, gitUrl, branchName, commitId, commitSource, obsRepoName };
}


/** 多仓模式缺省推断分支：分支名 → tag → 短 sha → 平台分支 */
function inferBranchFromGit(gitRoot, run, netRun, platform) {
  const fallback = String(platform.branchName || '');
  let abbrev = '';
  try {
    abbrev = String(run(['rev-parse', '--abbrev-ref', 'HEAD'], gitRoot)).trim();
  } catch (e) {
    abbrev = '';
  }
  if (abbrev && abbrev !== 'HEAD') {
    console.log(`[branch] 扫描根当前分支: ${scrub(abbrev)}`);
    return abbrev;
  }
  let tag = '';
  if (abbrev === 'HEAD') {
    try {
      tag = String(run(['describe', '--tags', '--exact-match'], gitRoot)).trim();
    } catch (e) {
      tag = '';
    }
  }
  if (tag) {
    const res = resolveBranchForRef(gitRoot, tag, run, netRun);
    logBranchResolution(tag, res);
    return res.branch || tag || fallback;
  }
  let shortSha = '';
  try {
    shortSha = String(run(['rev-parse', '--short', 'HEAD'], gitRoot)).trim();
  } catch (e) {
    shortSha = '';
  }
  if (shortSha) {
    const res = resolveBranchForRef(gitRoot, shortSha, run, netRun);
    logBranchResolution(shortSha, res);
    if (res.branch) {
      return res.branch;
    }
  }
  console.log(`[branch] 扫描根为 detached HEAD 且无精确 tag，回落平台分支 ${scrub(fallback)}`);
  return fallback;
}

module.exports = {
  resolveAttribution,
  inferBranchFromGit,
  resolveScanRoot,
  findGitRoot,
  isWithinWorkspace,
  normalizePathInput,
  isFullSha
};
