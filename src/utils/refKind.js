'use strict';

/**
 * ref 形态判定与归因计划（与 code-metrics-action v1.0.7 的 src/utils/refKind.ts 同口径）。
 *
 * 背景：平台按**分支**登记扫描记录，tag / commitId 无法映射到分支；曾尝试「找包含该提交的分支」，
 * 但同一提交可属于多个分支（选哪个都是猜）、浅克隆候选不全、最坏还要一次 `fetch --unshallow`，
 * 与「零网络定位」冲突。因此 v1.0.7 起统一为：
 *   - 分支名 → 归一为短名后上报；
 *   - tag / commitId / 非法 / 本地查不到的 ref → 仅扫描、**跳过上报**并告警。
 * 本模块只做判定，不做任何 git 调用（清单由调用方读取后传入）。
 */

/** 单段 refname 长度上限（文件系统 NAME_MAX，git 本身不限制 refname 总长） */
const MAX_REF_SEGMENT_LEN = 255;

/** 会被日志/上报值搞乱的字符：控制字符、Unicode 空白、格式字符（零宽/双向覆写） */
const UNSAFE_REF_CHARS_RE = /[\p{Cc}\p{Z}\p{Cf}]/u;
/** 变体选择符（BMP U+FE00–FE0F 与补充平面 U+E0100–E01EF），可拼在任意字符之后 */
const VARIATION_SELECTOR_RE = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
/** Hangul 填充字符（U+115F/1160/3164/FFA0），视觉为空，可用于伪装 */
const FILLER_CHARS_RE = /[\u115f\u1160\u3164\uffa0]/u;
/** 完整 commitId：40 位十六进制 */
const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

/** HEAD 符号引用（本地 HEAD、远端 refs/remotes/<remote>/HEAD），不是可上报的分支 */
function isHeadRefName(ref) {
  return ref === 'HEAD' || /^refs\/remotes\/[^/]+\/HEAD$/.test(ref);
}

/**
 * ref 安全白名单（git check-ref-format 口径的可见字符子集）：
 * 拒绝控制/空白/不可见字符、`~ ^ : ? * [ \`、`..`、`@{`、单 `@`、首尾 `/`、`//`、
 * `.` 开头或结尾的路径段、`.lock` 结尾、前导 `-`、单段超 255 字节。
 */
function isSafeRef(ref) {
  const value = String(ref || '').trim();
  if (
    !value ||
    value.startsWith('-') ||
    value.split('/').some((seg) => Buffer.byteLength(seg, 'utf8') > MAX_REF_SEGMENT_LEN)
  ) {
    return false;
  }
  if (UNSAFE_REF_CHARS_RE.test(value) || VARIATION_SELECTOR_RE.test(value) || FILLER_CHARS_RE.test(value)) {
    return false;
  }
  if (/[~^:?*[\\]/.test(value)) {
    return false;
  }
  if (value === '@' || value.indexOf('..') >= 0 || value.indexOf('@{') >= 0) {
    return false;
  }
  if (value.startsWith('/') || value.endsWith('/') || value.indexOf('//') >= 0) {
    return false;
  }
  if (value.endsWith('.')) {
    return false;
  }
  return value.split('/').every((part) => Boolean(part) && !part.startsWith('.') && !part.endsWith('.lock'));
}

/** 是否形如完整 commitId（40 位十六进制）。 */
function isCommitSha(ref) {
  return FULL_COMMIT_SHA_RE.test(String(ref || '').trim());
}

/**
 * 把 ref 归一到短名：`refs/heads/x`、`refs/remotes/<remote>/x`、`origin/x`、`upstream/x` 都归一为 `x`。
 * 只剥一层远程名，避免误伤含 `/` 的分支名。
 */
function stripRemotePrefix(ref) {
  const value = String(ref || '').trim();
  if (value.startsWith('refs/heads/')) {
    return value.slice('refs/heads/'.length);
  }
  if (value.startsWith('refs/remotes/')) {
    const rest = value.slice('refs/remotes/'.length);
    const slash = rest.indexOf('/');
    return slash >= 0 ? rest.slice(slash + 1) : rest;
  }
  const remoteMatch = /^(?:origin|upstream)\/(.+)$/.exec(value);
  return remoteMatch ? remoteMatch[1] : value;
}

/** 解析 refnames 清单，得到分支/tag 短名与 remote 名（过滤 HEAD 符号引用与重复项）。 */
function parseRefInventory(refnames) {
  const branches = [];
  const tags = [];
  const remotes = [];
  for (const raw of refnames || []) {
    const name = String(raw || '').trim();
    if (!name || isHeadRefName(name)) {
      continue;
    }
    if (name.startsWith('refs/tags/')) {
      tags.push(name.slice('refs/tags/'.length));
    } else if (name.startsWith('refs/remotes/')) {
      const rest = name.slice('refs/remotes/'.length);
      const slash = rest.indexOf('/');
      if (slash > 0) {
        remotes.push(rest.slice(0, slash));
      }
      branches.push(stripRemotePrefix(name));
    } else if (name.startsWith('refs/')) {
      branches.push(stripRemotePrefix(name));
    }
  }
  const unique = (items) => items.filter((item, index) => Boolean(item) && items.indexOf(item) === index);
  return { branches: unique(branches), tags: unique(tags), remotes: unique(remotes) };
}

/** 把 ref 解析成上报用的分支短名：清单命中才归一，避免把 `origin/x` 静默上报成不存在的 `x`。 */
function resolveBranchName(ref, inventory) {
  const value = String(ref || '').trim();
  if (!inventory) {
    return value;
  }
  if (inventory.branches.indexOf(value) >= 0) {
    return value;
  }
  const remote = inventory.remotes.find((name) => value.startsWith(`${name}/`));
  if (remote) {
    const short = value.slice(remote.length + 1);
    if (inventory.branches.indexOf(short) >= 0) {
      return short;
    }
  }
  const stripped = stripRemotePrefix(value);
  return stripped !== value && inventory.branches.indexOf(stripped) >= 0 ? stripped : value;
}

/**
 * 判定 ref 形态：commit > 分支 > tag > 未知。
 * - 完整 40 位 sha 直接判定，不依赖本地清单；
 * - 分支优先于同名 tag；
 * - 清单为 null（无 .git、探测失败）时按分支 best effort；
 * - 本地查不到的一律 unknown（拼错的 ref 不能当合法分支上报）。
 */
function classifyRef(ref, inventory) {
  const value = String(ref || '').trim();
  if (!isSafeRef(value)) {
    return 'illegal';
  }
  if (isCommitSha(value)) {
    return 'commit';
  }
  if (isHeadRefName(value)) {
    return 'unknown';
  }
  if (value.startsWith('refs/tags/')) {
    return 'tag';
  }
  if (!inventory) {
    return 'branch';
  }
  if (inventory.branches.indexOf(value) >= 0) {
    return 'branch';
  }
  const remote = inventory.remotes.find((name) => value.startsWith(`${name}/`));
  if (remote) {
    const short = value.slice(remote.length + 1);
    if (inventory.branches.indexOf(short) >= 0) {
      return 'branch';
    }
    if (inventory.tags.indexOf(short) >= 0) {
      return 'tag';
    }
  }
  const name = stripRemotePrefix(value);
  if (name !== value) {
    if (inventory.branches.indexOf(name) >= 0) {
      return 'branch';
    }
    if (inventory.tags.indexOf(name) >= 0) {
      return 'tag';
    }
  }
  if (inventory.tags.indexOf(value) >= 0) {
    return 'tag';
  }
  return 'unknown';
}

/** 是否需要读取本地 ref 清单（完整 sha / 非法 ref / tag 显式写法 / HEAD 符号引用可先行判定）。 */
function needsInventory(ref) {
  const value = String(ref || '').trim();
  return (
    isSafeRef(value) &&
    !isCommitSha(value) &&
    !isHeadRefName(value) &&
    !value.startsWith('refs/tags/')
  );
}

/** 上报前给用户的统一提示（tag / commitId / 未知 ref 不支持上报，仅扫描）。 */
function buildUnsupportedRefMessage(kind) {
  if (kind === 'tag') {
    return (
      '指向 tag。tag 无法上传到 openLiBing 平台（服务端按分支登记扫描记录），' +
      '本次仅执行扫描并输出结果，跳过上报；如需上报请改用分支名'
    );
  }
  if (kind === 'commit') {
    return (
      '为 commitId。commitId 无法上传到 openLiBing 平台（服务端按分支登记扫描记录），' +
      '本次仅执行扫描并输出结果，跳过上报；如需上报请改用分支名'
    );
  }
  if (kind === 'illegal') {
    return '不是合法的 git 分支名（含非法字符），本次仅执行扫描并输出结果，跳过上报';
  }
  return (
    '在本地未找到对应分支（也不是 tag/commitId）。' +
    '为避免把数据挂到错误分支，本次仅执行扫描并输出结果，跳过上报；请确认 ref 为分支名'
  );
}

/**
 * 依据显式 ref 生成归因计划：上报用的 branchName + 跳过上报的原因（空串表示正常上报）。
 * 分支：上报剥远程前缀后的短名；tag/commit/未知/非法：保留用户原值展示，并给出跳过原因。
 */
function planRefAttribution(refInput, inventory, ciBranch) {
  const value = String(refInput || '').trim();
  if (!value) {
    return { branchName: String(ciBranch || ''), skipUploadReason: '' };
  }
  const kind = classifyRef(value, inventory);
  if (kind === 'branch') {
    return { branchName: resolveBranchName(value, inventory), skipUploadReason: '' };
  }
  const safeValue = String(value).replace(/[\p{Cc}]+/gu, ' ').trim();
  return {
    branchName: safeValue,
    skipUploadReason: `ref=${safeValue} ${buildUnsupportedRefMessage(kind)}`
  };
}

module.exports = {
  isSafeRef,
  isCommitSha,
  stripRemotePrefix,
  resolveBranchName,
  parseRefInventory,
  needsInventory,
  classifyRef,
  buildUnsupportedRefMessage,
  planRefAttribution,
  MAX_REF_SEGMENT_LEN
};
