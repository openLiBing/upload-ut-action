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
  extractHostFromGitUrl,
  isFullGitUrl,
  isRepoUrlOf,
  isValidRepoShortName,
  ownerRepoFromInput,
  repoIdentityOf,
  resolveGitUrl,
  resolveObsRepoName,
  sameRepoIdentity,
  sanitizeRepoName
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

/**
 * 日志出口：仓库地址进入日志前**先脱敏、再清洗**（顺序不可颠倒）。
 * `scrub` 只去控制字符，挡不住 `https://oauth2:TOKEN@host/o/r.git` 这类内嵌凭证；
 * 日志一旦落到流水线即公开可见，故所有回显仓库地址/远端地址的日志点统一走本函数。
 */
function describeRepoRef(value) {
  return scrub(extractCleanGitUrl(value));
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

/**
 * 在起始目录查找 git 根（纯 fs 搜索）：
 * 1) 先向上回溯到最近含 `.git` 的祖先——`path` 可能指向仓库内子目录（monorepo 子包），
 *    `.git` 在祖先目录上，只向下搜会整段丢掉 git 归因；
 * 2) 再向下最多 maxDepth 层，兼容「目标仓 checkout 到 workspace 子目录」。
 * 同层命中多个候选时交给 options.rank 排序（数值越小越优先：目标仓 0、平台仓 1、其它 Infinity），
 * 避免按 readdir 顺序取错仓；全部未命中时取第一个候选。
 * options.stopAt 限定向上回溯边界（通常是 workspace），避免搜索越出工作区。
 */
function findGitRoot(startDir, maxDepth = MAX_GIT_SEARCH_DEPTH, options = {}) {
  const root = path.resolve(startDir);
  const stopAt = options.stopAt ? path.resolve(options.stopAt) : '';

  let cursor = root;
  for (;;) {
    if (hasGitDir(cursor)) {
      return cursor;
    }
    if (stopAt && cursor === stopAt) {
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    if (stopAt && !isWithinWorkspace(parent, stopAt)) {
      break;
    }
    cursor = parent;
  }

  let level = [root];
  for (let depth = 1; depth <= maxDepth; depth += 1) {
    const found = [];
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
          found.push(child);
        } else {
          next.push(child);
        }
      }
    }
    if (found.length > 0) {
      if (typeof options.rank === 'function') {
        let best = null;
        let bestRank = Number.POSITIVE_INFINITY;
        for (const candidate of found) {
          const rank = Number(options.rank(candidate));
          if (Number.isFinite(rank) && rank < bestRank) {
            best = candidate;
            bestRank = rank;
          }
        }
        if (best) {
          return best;
        }
      }
      return found[0];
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

  const platformRepo = String(platform.repo || '').trim();

  // 扫描根身份关系（替代单一布尔 gitRootIsTarget）：
  //   target   扫描根就是本次上报的目标仓工作副本 → HEAD / 本地分支可信
  //   platform 扫描根是流水线所在仓（单仓；repository 指向平台仓自身也归入此类）→ 仅显式 ref 才做本地解析
  //   other    显式目标仓，但扫描根不是它（产物模式下 CI 仓自身被 checkout）
  //   none     扫描根没有 .git
  // 身份比较用 host + owner/repo：isRepoUrlOf 只比路径，跨主机同名仓会被误判成同一仓。
  const platformHost =
    extractHostFromGitUrl(platform.gitUrl) || (isGitHub ? 'github.com' : 'gitcode.com');
  const platformIdentity = platformRepo ? repoIdentityOf(platformRepo, platformHost) : null;

  // 同层存在多个候选仓时按 remote 身份排序：目标仓优先，其次平台仓，其余不参与。
  const targetRepoPath = repositoryInput ? ownerRepoFromInput(repositoryInput) : platformRepo;
  const gitRoot = findGitRoot(scanRoot, MAX_GIT_SEARCH_DEPTH, {
    stopAt: workspace,
    rank: (candidate) => {
      const candidateRemote = readRemoteUrl(candidate, run);
      if (!candidateRemote) {
        return Number.POSITIVE_INFINITY;
      }
      if (targetRepoPath && isRepoUrlOf(candidateRemote, targetRepoPath)) {
        return 0;
      }
      if (platformRepo && isRepoUrlOf(candidateRemote, platformRepo)) {
        return 1;
      }
      return Number.POSITIVE_INFINITY;
    }
  });
  const remoteUrl = readRemoteUrl(gitRoot, run);
  const scanRootIdentity = isFullGitUrl(remoteUrl) ? repoIdentityOf(remoteUrl) : null;
  const targetIdentity = repositoryInput
    ? repoIdentityOf(repositoryInput, (scanRootIdentity && scanRootIdentity.host) || platformHost)
    : null;
  const targetIsPlatform = Boolean(
    targetIdentity && platformIdentity && sameRepoIdentity(targetIdentity, platformIdentity)
  );
  // 推断多仓与显式 repository 同一口径：host + 完整 owner/repo 严格比较，
  // 跨主机同名仓不再被当作平台仓（否则会静默继续用平台上下文）。
  const inferredMultiRepo = Boolean(
    gitRoot && scanRootIdentity && platformIdentity && !sameRepoIdentity(scanRootIdentity, platformIdentity)
  );
  const multiRepo = targetIsPlatform ? false : Boolean(repositoryInput) || inferredMultiRepo;

  let gitRootRelation = 'none';
  if (gitRoot) {
    if (targetIdentity) {
      if (targetIsPlatform) {
        // 显式目标是平台仓自身：只有扫描根也是平台仓（或读不到 remote）才按单仓口径归因；
        // 扫描根是别的仓时仍按「非目标仓」处理，避免用错仓的 git 解析 ref（v1.0.2 同语义）。
        gitRootRelation =
          !scanRootIdentity || sameRepoIdentity(scanRootIdentity, platformIdentity)
            ? 'platform'
            : 'other';
      } else {
        gitRootRelation = sameRepoIdentity(scanRootIdentity, targetIdentity) ? 'target' : 'other';
      }
    } else if (multiRepo) {
      // 未显式声明且 remote ≠ 平台仓：扫描根即目标仓（gitUrl 也从它推断）
      gitRootRelation = 'target';
    } else {
      gitRootRelation = 'platform';
    }
  }

  if (!gitRoot && (repositoryInput || refInput)) {
    console.log('[WARN] 未找到扫描根 .git，commitId 将回落 ref/平台触发 sha，可能不代表目标仓');
  }
  // 未显式声明却按扫描根 remote 推断出目标仓：自托管 runner 复用工作区、上一次 job 残留别的仓 .git 时，
  // 归因会整体切到那个仓，必须显式告警。
  if (!repositoryInput && inferredMultiRepo && gitRootRelation === 'target') {
    console.log(
      `[WARN] 未传 repository：按扫描根 remote 推断为目标仓 ${describeRepoRef(remoteUrl)}；` +
        '若工作区残留其他仓 .git，gitUrl/分支/提交/OBS 仓名都会被切到该仓'
    );
  }
  if (gitRoot && gitRootRelation === 'other') {
    console.log(
      `[WARN] 扫描根 git 不是目标仓工作副本（remote=${describeRepoRef(remoteUrl) || '(空)'}），` +
        '不使用扫描根 HEAD/本地分支做归因'
    );
  }
  // 产物模式（目标仓未 checkout）且未声明 ref：branchName/commitId 只能取自流水线上下文，
  // 与目标仓 gitUrl 不同源，必须显式告警而不是静默回落。
  // 仅 other / none 需要告警：target 有可信工作副本，platform（含 repository 指向平台仓自身）两者同源。
  if (
    repositoryInput &&
    !refInput &&
    (gitRootRelation === 'other' || gitRootRelation === 'none')
  ) {
    console.log(
      `[WARN] 未传 ref：branchName/commitId 取自流水线仓上下文（branchName=${scrub(platform.branchName) || '(空)'}，` +
        'commitId 来源=platform），可能不属于目标仓 ' +
        `${describeRepoRef(repositoryInput)}；产物模式建议显式传 ref（分支或 40 位 sha）`
    );
  }

  // ---- branchName ----
  // 只有 target / platform 两种关系下本地 git 才可信：target 走 HEAD 推断，
  // platform（单仓）只在**显式 ref** 时解析——ref 缺省仍透传平台值，保证三输入缺省零回归。
  let branchName = String(platform.branchName || '');
  if (refInput) {
    if (!isSafeRef(refInput)) {
      console.log(`[WARN] ref=${scrub(refInput)} 不是合法的 git 引用（含非法字符），已忽略解析，回落平台分支`);
    } else if (gitRootRelation === 'target' || gitRootRelation === 'platform') {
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
  } else if (gitRootRelation === 'target') {
    branchName = inferBranchFromGit(gitRoot, run, netRun, platform);
  }

  // ---- commitId ----
  // 顺序：目标仓 HEAD（仅 target 关系）→ ref 的 40 位 sha → 平台触发 sha。
  let commitId = String(platform.commitId || '');
  let commitSource = 'platform';
  if (gitRootRelation === 'target') {
    let head = '';
    try {
      head = String(run(['rev-parse', 'HEAD'], gitRoot)).trim();
    } catch (e) {
      head = '';
    }
    if (head) {
      commitId = head;
      commitSource = 'scan-root';
    } else if (isFullSha(refInput)) {
      commitId = refInput.toLowerCase();
      commitSource = 'ref';
    }
  } else if (isFullSha(refInput)) {
    // 无目标仓 HEAD 时，显式 sha 优先于平台事件 sha（单仓 / 产物模式口径一致）
    commitId = refInput.toLowerCase();
    commitSource = 'ref';
  }

  // ---- gitUrl / obsRepoName / obsOwner ----
  const inferredTargetUrl =
    gitRootRelation === 'target' && isFullGitUrl(remoteUrl) ? extractCleanGitUrl(remoteUrl) : '';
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
      : // 单仓：原样沿用平台仓名（由 ObsUploader.sanitizeKeySegment 统一清洗），
        // 保证对象键与改造前逐字符一致（不额外折叠连字符等）
        String(platform.repoName || 'unknown-repo');
  // 目标仓 owner：多仓模式下作为 OBS 对象键的额外区分段。不同 owner 的同名仓在同一次矩阵运行里
  // 会算出相同的仓名 / 时间片 / runId / 文件名（对象名固定 ut-coverage.json），不加区分段就会互相覆盖。
  // coderepo 只校验桶名 + `ut-coverage-action/` 前缀、不解析键内仓库段，故 owner 只能作为新增段。
  const ownerIdentity = targetIsPlatform
    ? null
    : targetIdentity || (gitRootRelation === 'target' ? scanRootIdentity : null);
  const obsOwner = ownerIdentity
    ? sanitizeRepoName(ownerIdentity.ownerRepo.split('/')[0] || '')
    : '';

  console.log(
    `[repo] repository=${describeRepoRef(repositoryInput) || '(推断)'} ref=${scrub(refInput) || '(推断)'} ` +
      `path=${scrub(normalizePathInput(inputs.path)) || './'} 模式=${multiRepo ? '多仓' : '单仓'}` +
      `（扫描根身份：${gitRootRelation}）`
  );
  if (repositoryInput && obsRepoName !== String(platform.repoName || '')) {
    console.log(`[obs] OBS 仓名按 repository 归因: ${scrub(obsRepoName)}（平台仓名 ${scrub(platform.repoName)}）`);
  }
  console.log(`[commit] commitId=${scrub(commitId) || '(空)'}（来源：${commitSource}）`);

  return {
    scanRoot,
    gitRoot,
    multiRepo,
    gitRootRelation,
    gitUrl,
    branchName,
    commitId,
    commitSource,
    obsRepoName,
    obsOwner
  };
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
