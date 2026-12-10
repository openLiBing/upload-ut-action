'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { resolveAttribution, findGitRoot, isWithinWorkspace, normalizePathInput, isFullSha } = require('../src/utils/attribution');

const PLATFORM = {
  gitUrl: 'https://gitcode.com/openlibing/ci',
  branchName: 'ci-main',
  commitId: 'ci-commit-sha',
  repoName: 'ci',
  repo: 'openlibing/ci'
};

/** 构造 git 执行器：按 "args join(' ')" 命中，未命中即抛错（模拟命令失败） */
function makeRunner(map) {
  return (args) => {
    const key = args.join(' ');
    if (!Object.prototype.hasOwnProperty.call(map, key)) {
      throw new Error(`unexpected git: ${key}`);
    }
    const value = map[key];
    if (value instanceof Error) {
      throw value;
    }
    return typeof value === 'function' ? value(args) : value;
  };
}

function withWorkspace(setup, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sarif-attribution-'));
  try {
    setup(dir);
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('normalizePathInput：空值 / "./" / "." 视同未提供', () => {
  assert.equal(normalizePathInput(''), '');
  assert.equal(normalizePathInput('./'), '');
  assert.equal(normalizePathInput('.'), '');
  assert.equal(normalizePathInput(' sub/repo '), 'sub/repo');
});

test('findGitRoot 与 isWithinWorkspace 基础行为', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'sub', '.git'), { recursive: true });
    },
    (dir) => {
      assert.equal(findGitRoot(dir), path.join(dir, 'sub'));
      assert.equal(isWithinWorkspace(path.join(dir, 'sub'), dir), true);
      assert.equal(isWithinWorkspace(path.join(dir, '..'), dir), false);
    }
  );
});

test('三输入全缺省：与平台上下文逐字段一致（单仓零回归）', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': PLATFORM.gitUrl,
        'rev-parse HEAD': 'should-not-be-used'
      });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.multiRepo, false);
      assert.equal(res.gitUrl, PLATFORM.gitUrl);
      assert.equal(res.branchName, PLATFORM.branchName);
      assert.equal(res.commitId, PLATFORM.commitId);
      assert.equal(res.commitSource, 'platform');
      assert.equal(res.obsRepoName, PLATFORM.repoName);
    }
  );
});

test('repository 显式：gitUrl / OBS 仓名归因到目标仓，commitId 取扫描根 HEAD', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
        'rev-parse HEAD': 'target-head-sha',
        'rev-parse --abbrev-ref HEAD': 'master'
      });
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.multiRepo, true);
      assert.equal(res.gitUrl, 'https://gitcode.com/openlibing/repo-a');
      assert.equal(res.obsRepoName, 'repo-a');
      assert.equal(res.branchName, 'master');
      assert.equal(res.commitId, 'target-head-sha');
      assert.equal(res.commitSource, 'scan-root');
    }
  );
});

test('repository 短写（GitHub）：按平台 host 拼完整 URL', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({ 'rev-parse HEAD': 'h', 'rev-parse --abbrev-ref HEAD': 'main' });
      const res = resolveAttribution({
        inputs: { repository: 'openlibing/repo-a' },
        workspace: dir,
        isGitHub: true,
        platform: { ...PLATFORM, gitUrl: 'https://github.com/openlibing/ci', repo: 'openlibing/ci' },
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.gitUrl, 'https://github.com/openlibing/repo-a');
      assert.equal(res.obsRepoName, 'repo-a');
    }
  );
});

test('仅 path 显式不算多仓信号：branch / commitId 保持平台值', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'sub', '.git'), { recursive: true });
    },
    (dir) => {
      const run = makeRunner({ 'remote get-url origin': PLATFORM.gitUrl, 'rev-parse HEAD': 'x' });
      const res = resolveAttribution({
        inputs: { path: 'sub' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.multiRepo, false);
      assert.equal(res.scanRoot, path.join(dir, 'sub'));
      assert.equal(res.branchName, PLATFORM.branchName);
      assert.equal(res.commitId, PLATFORM.commitId);
    }
  );
});

test('扫描根 remote 与平台仓不同 → 判定多仓并从 git 推断分支', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/other.git',
        'rev-parse --abbrev-ref HEAD': 'release/2026.11',
        'rev-parse HEAD': 'target-head'
      });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.multiRepo, true);
      assert.equal(res.branchName, 'release/2026.11');
      assert.equal(res.commitId, 'target-head');
      // 未传 repository 时，gitUrl / OBS 仓名同样从扫描根 remote 推断，保证四段归因一致
      assert.equal(res.gitUrl, 'https://gitcode.com/openlibing/other');
      assert.equal(res.obsRepoName, 'other');
    }
  );
});

test('ref 显式（tag）：解析为所属分支后上报', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/v1.0.2': new Error('not a branch'),
        'rev-parse --verify --quiet refs/remotes/origin/v1.0.2': new Error('not a remote branch'),
        'rev-parse --verify --quiet v1.0.2^{commit}': 'c1',
        'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': 'refs/remotes/origin/master c1',
        'rev-parse --is-shallow-repository': 'false',
        'rev-parse HEAD': 'c1'
      });
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: 'v1.0.2' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branchName, 'master');
      assert.equal(res.commitId, 'c1');
    }
  );
});

test('产物模式（无 .git）：ref 为 40 位 sha 时作为 branch 与 commitId', () => {
  const sha = '47730efd5742287fdc25d9d3b0a1839cb6951f07';
  withWorkspace(
    () => {},
    (dir) => {
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: sha },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({}),
        netRun: makeRunner({})
      });
      assert.equal(res.gitRoot, '');
      assert.equal(res.branchName, sha);
      assert.equal(res.commitId, sha);
      assert.equal(res.commitSource, 'ref');
    }
  );
});

test('repository 形态非法 / path 不存在 / path 越界 均 fail-fast', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      assert.throws(
        () =>
          resolveAttribution({
            inputs: { repository: 'not a repo!' },
            workspace: dir,
            isGitHub: false,
            platform: PLATFORM,
            run: makeRunner({}),
            netRun: makeRunner({})
          }),
        /repository 仅支持/
      );
      assert.throws(
        () =>
          resolveAttribution({
            inputs: { path: 'nope' },
            workspace: dir,
            isGitHub: false,
            platform: PLATFORM,
            run: makeRunner({}),
            netRun: makeRunner({})
          }),
        /path 目录不存在/
      );
      const outsider = path.join(path.dirname(dir), `escape-${path.basename(dir)}`);
      fs.mkdirSync(outsider, { recursive: true });
      try {
        assert.throws(
          () =>
            resolveAttribution({
              inputs: { path: `../${path.basename(outsider)}` },
              workspace: dir,
              isGitHub: false,
              platform: PLATFORM,
              run: makeRunner({}),
              netRun: makeRunner({})
            }),
          /path 必须位于工作区内/
        );
      } finally {
        fs.rmSync(outsider, { recursive: true, force: true });
      }
    }
  );
});

test('repository 派生仓名非法时回落平台仓名', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/o/...' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({ 'rev-parse HEAD': 'h', 'rev-parse --abbrev-ref HEAD': 'main' }),
        netRun: makeRunner({})
      });
      assert.equal(res.obsRepoName, 'ci');
    }
  );
});

test('isFullSha 判定', () => {
  assert.equal(isFullSha('47730efd5742287fdc25d9d3b0a1839cb6951f07'), true);
  assert.equal(isFullSha('47730efd'), false);
  assert.equal(isFullSha(''), false);
});

test('多仓 mode：detached HEAD + 精确 tag 时解析为所属分支', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/other.git',
        'rev-parse --abbrev-ref HEAD': 'HEAD',
        'describe --tags --exact-match': 'v1.0.2',
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/v1.0.2': new Error('not a branch'),
        'rev-parse --verify --quiet refs/remotes/origin/v1.0.2': new Error('not a remote branch'),
        'rev-parse --verify --quiet v1.0.2^{commit}': 'c1',
        'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': 'refs/remotes/origin/master c1',
        'rev-parse --is-shallow-repository': 'false',
        'rev-parse HEAD': 'c1'
      });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branchName, 'master');
      assert.equal(res.commitId, 'c1');
    }
  );
});

test('多仓 mode：detached HEAD 无 tag 时用短 sha 解析所属分支', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/other.git',
        'rev-parse --abbrev-ref HEAD': 'HEAD',
        'describe --tags --exact-match': new Error('no tag'),
        'rev-parse --short HEAD': '47730efd',
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/47730efd': new Error('not a branch'),
        'rev-parse --verify --quiet refs/remotes/origin/47730efd': new Error('not a remote branch'),
        'rev-parse --verify --quiet 47730efd^{commit}': 'c9',
        'for-each-ref --contains c9 --format=%(refname) %(objectname) refs/remotes/': 'refs/remotes/origin/dev c9',
        'rev-parse --is-shallow-repository': 'false',
        'rev-parse HEAD': 'c9'
      });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branchName, 'dev');
    }
  );
});

test('多仓 mode：detached HEAD 且无法推断时回落平台分支', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/other.git',
        'rev-parse --abbrev-ref HEAD': 'HEAD',
        'describe --tags --exact-match': new Error('no tag'),
        'rev-parse --short HEAD': new Error('no short sha'),
        'rev-parse HEAD': new Error('no head')
      });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branchName, PLATFORM.branchName);
      assert.equal(res.commitId, PLATFORM.commitId);
    }
  );
});

test('path 超长直接报错', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      assert.throws(
        () =>
          resolveAttribution({
            inputs: { path: 'a'.repeat(600) },
            workspace: dir,
            isGitHub: false,
            platform: PLATFORM,
            run: makeRunner({}),
            netRun: makeRunner({})
          }),
        /path 过长/
      );
    }
  );
});

test('读取 remote 失败时按单仓处理并回落平台值', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({ 'remote get-url origin': new Error('no remote') });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.multiRepo, false);
      assert.equal(res.gitUrl, PLATFORM.gitUrl);
    }
  );
});

test('path 指向文件时报错（不是目录）', () => {
  withWorkspace(
    (dir) => {
      fs.writeFileSync(path.join(dir, 'file.txt'), 'x');
    },
    (dir) => {
      assert.throws(
        () =>
          resolveAttribution({
            inputs: { path: 'file.txt' },
            workspace: dir,
            isGitHub: false,
            platform: PLATFORM,
            run: makeRunner({}),
            netRun: makeRunner({})
          }),
        /path 不是目录/
      );
    }
  );
});

test('非法 ref：告警并回落平台分支，不进入解析', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: 'a..b' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({ 'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git', 'rev-parse HEAD': 'h' }),
        netRun: makeRunner({})
      });
      assert.equal(res.branchName, PLATFORM.branchName);
    }
  );
});

test('ref 无法解析到分支且无默认分支：告警并回落平台分支', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/c1': new Error('no branch'),
        'rev-parse --verify --quiet refs/remotes/origin/c1': new Error('no remote branch'),
        'rev-parse --verify --quiet c1^{commit}': 'c1',
        'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': '',
        'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/heads/': '',
        'rev-parse --is-shallow-repository': 'false',
        'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symref'),
        'ls-remote --symref origin HEAD': new Error('offline'),
        'rev-parse --verify --quiet refs/heads/main': new Error('no main'),
        'rev-parse --verify --quiet refs/heads/master': new Error('no master'),
        'ls-remote --heads origin': new Error('offline'),
        'rev-parse HEAD': 'c1'
      });
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: 'c1' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branchName, PLATFORM.branchName);
    }
  );
});

test('多仓 mode：git 分支采集失败时回落平台分支', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/other.git',
        'rev-parse --abbrev-ref HEAD': new Error('broken'),
        'describe --tags --exact-match': new Error('broken'),
        'rev-parse --short HEAD': new Error('broken'),
        'rev-parse HEAD': new Error('broken')
      });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branchName, PLATFORM.branchName);
      assert.equal(res.commitId, PLATFORM.commitId);
    }
  );
});

test('findGitRoot：跳过 node_modules 等无关目录', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'a', 'node_modules'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'b', '.git'), { recursive: true });
    },
    (dir) => {
      assert.equal(findGitRoot(dir), path.join(dir, 'b'));
    }
  );
});

test('findGitRoot：多层目录下跳过 node_modules 并命中深层 .git；空目录返回空串', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'a', 'node_modules'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'a', 'x'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'b', 'b2', '.git'), { recursive: true });
    },
    (dir) => {
      assert.equal(findGitRoot(dir), path.join(dir, 'b', 'b2'));
    }
  );
  withWorkspace(
    () => {},
    (dir) => {
      assert.equal(findGitRoot(dir), '');
    }
  );
});

test('产物模式（CI 仓被 checkout）：不拿 CI 仓 HEAD/分支冒充目标仓归因', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        // 扫描根 remote = CI 仓，与显式 repository 不一致
        'remote get-url origin': 'https://gitcode.com/openlibing/ci.git',
        'rev-parse HEAD': 'ci-head-should-not-be-used'
      });
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: 'master' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.gitRoot, dir);
      assert.equal(res.branchName, 'master'); // 按声明值，不解析成 CI 仓默认分支
      assert.equal(res.commitId, PLATFORM.commitId); // 不取 CI 仓 HEAD
      assert.equal(res.commitSource, 'platform');
    }
  );
});

test('产物模式（CI 仓被 checkout）+ ref 为 40 位 sha：branch/commitId 均取该 sha', () => {
  const sha = '47730efd5742287fdc25d9d3b0a1839cb6951f07';
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/ci.git',
        'rev-parse HEAD': 'ci-head-should-not-be-used'
      });
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: sha },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branchName, sha);
      assert.equal(res.commitId, sha);
      assert.equal(res.commitSource, 'ref');
    }
  );
});

/** 用桩 fs 重新加载 attribution 模块，覆盖文件系统异常分支 */
function loadAttributionWithFs(overrides) {
  const Module = require('module');
  const realFs = require('fs');
  const stub = Object.assign({}, realFs, overrides);
  const target = require.resolve('../src/utils/attribution');
  const original = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === 'fs') {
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

test('fs 异常：existsSync 抛错按无 .git 处理', () => {
  withWorkspace(
    () => {},
    (dir) => {
      const mod = loadAttributionWithFs({
        existsSync() {
          throw new Error('EACCES');
        }
      });
      const res = mod.resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({}),
        netRun: makeRunner({})
      });
      assert.equal(res.gitRoot, '');
    }
  );
});

test('fs 异常：readdirSync 抛错时跳过该目录继续查找', () => {
  withWorkspace(
    () => {},
    (dir) => {
      const mod = loadAttributionWithFs({
        readdirSync() {
          throw new Error('EACCES');
        }
      });
      const res = mod.resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({}),
        netRun: makeRunner({})
      });
      assert.equal(res.gitRoot, '');
    }
  );
});

test('path realpath 失败时 fail-fast', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'sub'));
    },
    (dir) => {
      const mod = loadAttributionWithFs({
        realpathSync() {
          throw new Error('ELOOP');
        }
      });
      assert.throws(
        () =>
          mod.resolveAttribution({
            inputs: { path: 'sub' },
            workspace: dir,
            isGitHub: false,
            platform: PLATFORM,
            run: makeRunner({}),
            netRun: makeRunner({})
          }),
        /path 无法解析/
      );
    }
  );
});

test('ref 为分支名（源码模式）：直接上报并输出 [branch] 日志', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/main': 'sha-main',
        'rev-parse --verify --quiet main^{commit}': 'sha-main',
        'rev-parse HEAD': 'sha-main'
      });
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: 'main' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branchName, 'main');
      assert.equal(res.commitId, 'sha-main');
    }
  );
});

test('目标仓工作副本但 HEAD 不可用：commitId 回落 ref 的 40 位 sha', () => {
  const sha = '47730efd5742287fdc25d9d3b0a1839cb6951f07';
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: sha },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({
          'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
          'rev-parse HEAD': new Error('no HEAD yet')
        }),
        netRun: makeRunner({})
      });
      assert.equal(res.gitRootRelation, 'target');
      assert.equal(res.commitId, sha);
      assert.equal(res.commitSource, 'ref');
    }
  );
});

/** 捕获运行期日志，用于断言日志脱敏与告警文案 */
function captureLogs(fn) {
  const logs = [];
  const original = console.log;
  console.log = (...args) => {
    logs.push(args.map((item) => String(item)).join(' '));
  };
  try {
    return { result: fn(), logs };
  } finally {
    console.log = original;
  }
}

test('跨主机同名仓：host 不同不算目标仓工作副本，不借用其 HEAD/分支', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
        'rev-parse HEAD': 'gitcode-head-should-not-be-used'
      });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { repository: 'https://github.com/openlibing/repo-a.git' },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run,
          netRun: makeRunner({})
        })
      );
      assert.equal(result.gitRootRelation, 'other');
      assert.equal(result.branchName, PLATFORM.branchName);
      assert.equal(result.commitId, PLATFORM.commitId);
      assert.ok(logs.some((line) => line.includes('不是目标仓工作副本')));
    }
  );
});

test('单仓模式显式 ref（tag）：按所属分支归因，commitId 仍取平台值', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': PLATFORM.gitUrl,
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/v1.0.2': new Error('not a branch'),
        'rev-parse --verify --quiet refs/remotes/origin/v1.0.2': new Error('not a remote branch'),
        'rev-parse --verify --quiet v1.0.2^{commit}': 'c1',
        'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/':
          'refs/remotes/origin/master c1',
        'rev-parse --is-shallow-repository': 'false'
      });
      const res = resolveAttribution({
        inputs: { ref: 'v1.0.2' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.gitRootRelation, 'platform');
      assert.equal(res.branchName, 'master');
      assert.equal(res.commitId, PLATFORM.commitId);
    }
  );
});

test('单仓模式显式 ref（40 位 sha）：commitId 优先取该 sha', () => {
  const sha = '47730efd5742287fdc25d9d3b0a1839cb6951f07';
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const res = resolveAttribution({
        inputs: { ref: sha },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({ 'remote get-url origin': PLATFORM.gitUrl }),
        netRun: makeRunner({})
      });
      assert.equal(res.gitRootRelation, 'platform');
      assert.equal(res.commitId, sha);
      assert.equal(res.commitSource, 'ref');
    }
  );
});

test('产物模式未传 ref：branchName/commitId 取自流水线上下文并显式告警', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({ 'remote get-url origin': 'https://gitcode.com/openlibing/ci.git' });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git' },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run,
          netRun: makeRunner({})
        })
      );
      assert.equal(result.gitRootRelation, 'other');
      assert.equal(result.commitSource, 'platform');
      const warn = logs.find((line) => line.includes('未传 ref'));
      assert.ok(warn, '产物模式未传 ref 必须显式告警');
      assert.ok(warn.includes('取自流水线仓上下文'));
    }
  );
});

test('显式 repository 指向平台仓自身：按单仓口径，不追加 owner 段', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': PLATFORM.gitUrl,
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/main': 'sha-main',
        'rev-parse --verify --quiet main^{commit}': 'sha-main',
        'rev-parse HEAD': 'sha-head'
      });
      const res = resolveAttribution({
        inputs: { repository: PLATFORM.gitUrl, ref: 'main' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.gitRootRelation, 'platform');
      assert.equal(res.multiRepo, false);
      // PR/MR 事件下 HEAD 可能是合并提交，不能覆盖平台源分支 sha
      assert.equal(res.commitId, PLATFORM.commitId);
      assert.equal(res.obsOwner, '');
    }
  );
});

test('日志脱敏：仓库地址与 remote 中的内嵌凭证不进入日志', () => {
  const creds = ['oauth2', 'TOKEN_VALUE'].join(':');
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const remoteUrl = `https://${creds}@gitcode.com/openlibing/ci.git`;
      const repository = `https://${creds}@gitcode.com/openlibing/repo-a.git`;
      const { logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { repository },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run: makeRunner({ 'remote get-url origin': remoteUrl }),
          netRun: makeRunner({})
        })
      );
      const joined = logs.join('\n');
      assert.ok(joined.includes('[repo]'), '应输出 repo 日志');
      assert.ok(joined.includes('不是目标仓工作副本'), '应输出工作副本不匹配告警');
      assert.equal(joined.includes(creds), false, `日志不得包含凭证：\n${joined}`);
    }
  );
});

test('未传 repository 但 remote ≠ 平台仓：推断为目标仓并告警，obsOwner 取扫描根 owner', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing-test/security-scan-test.git',
        'rev-parse --abbrev-ref HEAD': 'main',
        'rev-parse HEAD': 'target-head'
      });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: {},
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run,
          netRun: makeRunner({})
        })
      );
      assert.equal(result.gitRootRelation, 'target');
      assert.equal(result.obsOwner, 'openlibing-test');
      assert.equal(result.branchName, 'main');
      assert.ok(logs.some((line) => line.includes('未传 repository')));
    }
  );
});

test('显式 repository 指向平台仓但扫描根是别的仓：仍判 other，不借用其 git 解析', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({ 'remote get-url origin': 'https://gitcode.com/openlibing/ci-repo.git' });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { repository: PLATFORM.gitUrl, ref: 'release/1.0' },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run,
          netRun: makeRunner({})
        })
      );
      assert.equal(result.gitRootRelation, 'other');
      // 按声明值上报，不做本地解析
      assert.equal(result.branchName, 'release/1.0');
      assert.ok(logs.some((line) => line.includes('不是目标仓工作副本')));
    }
  );
});

test('显式 repository 指向平台仓自身且 remote 不可读：按单仓口径且不误报「未传 ref」', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({ 'remote get-url origin': new Error('no remote') });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { repository: PLATFORM.gitUrl },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run,
          netRun: makeRunner({})
        })
      );
      assert.equal(result.gitRootRelation, 'platform');
      assert.equal(result.commitId, PLATFORM.commitId);
      assert.equal(logs.some((line) => line.includes('未传 ref')), false);
    }
  );
});

test('平台仓名缺失（platform.repo 为空）：显式 repository 退化按扫描根身份判定', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git' },
        workspace: dir,
        isGitHub: false,
        platform: { ...PLATFORM, repo: '' },
        run: makeRunner({
          'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
          'rev-parse HEAD': 'target-head'
        }),
        netRun: makeRunner({})
      });
      // 无平台仓可比较：remote 与目标仓一致 → target
      assert.equal(res.gitRootRelation, 'target');
      assert.equal(res.commitId, 'target-head');
    }
  );
});

test('平台 gitUrl 为空：host 兜底取平台默认域名', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const res = resolveAttribution({
        inputs: { repository: 'github-only/repo-a' },
        workspace: dir,
        isGitHub: true,
        platform: { gitUrl: '', branchName: 'ci-main', commitId: 'ci-sha', repoName: 'ci', repo: 'openlibing/ci' },
        run: makeRunner({ 'remote get-url origin': new Error('no remote') }),
        netRun: makeRunner({})
      });
      // 短写 host 兜底为 github.com
      assert.equal(res.gitUrl, 'https://github.com/github-only/repo-a');
    }
  );
});

test('单仓平台仓名原样沿用（不额外折叠连字符），保证对象键与改造前一致', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: { ...PLATFORM, repoName: 'a--b' },
        run: makeRunner({ 'remote get-url origin': PLATFORM.gitUrl }),
        netRun: makeRunner({})
      });
      assert.equal(res.obsRepoName, 'a--b');
    }
  );
});

test('findGitRoot：path 指向仓库内子目录时向上回溯到仓库根', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'repo', '.git'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'repo', 'sub'), { recursive: true });
    },
    (dir) => {
      const found = findGitRoot(path.join(dir, 'repo', 'sub'), 3, { stopAt: dir });
      assert.equal(found, path.join(dir, 'repo'));
    }
  );
});

test('findGitRoot：同层多仓按 rank 挑选，全部未命中取首个', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'repos', 'a', '.git'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'repos', 'b', '.git'), { recursive: true });
    },
    (dir) => {
      const picked = findGitRoot(dir, 3, {
        stopAt: dir,
        rank: (candidate) => (candidate.endsWith(`${path.sep}b`) ? 0 : Number.POSITIVE_INFINITY)
      });
      assert.equal(picked, path.join(dir, 'repos', 'b'));
      const first = findGitRoot(dir, 3, { stopAt: dir });
      assert.ok([path.join(dir, 'repos', 'a'), path.join(dir, 'repos', 'b')].includes(first));
    }
  );
});

test('path 指向仓库内子目录：向上回溯后仍判为目标仓工作副本', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'repo', '.git'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'repo', 'sub'), { recursive: true });
    },
    (dir) => {
      const res = resolveAttribution({
        inputs: { path: 'repo/sub', repository: 'https://gitcode.com/openlibing/repo-a.git' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({
          'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
          'rev-parse HEAD': 'subdir-head'
        }),
        netRun: makeRunner({})
      });
      assert.equal(res.gitRootRelation, 'target');
      assert.equal(res.commitId, 'subdir-head');
    }
  );
});

test('findGitRoot 向上回溯不越出 stopAt 边界', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'a', 'c'), { recursive: true });
    },
    (dir) => {
      const found = findGitRoot(path.join(dir, 'a', 'b'), 3, { stopAt: path.join(dir, 'a', 'c') });
      assert.equal(found, '');
    }
  );
});

test('同层多仓：按 remote 身份选中目标仓而非首个候选', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'repos', 'a', '.git'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'repos', 'b', '.git'), { recursive: true });
    },
    (dir) => {
      const run = (args, cwd) => {
        const key = args.join(' ');
        if (key === 'remote get-url origin') {
          // a 无 remote（读取失败）→ pick 应跳过它；b 命中目标仓
          if (!String(cwd).endsWith(`${path.sep}b`)) {
            throw new Error('no remote');
          }
          return 'https://gitcode.com/openlibing/repo-b.git';
        }
        if (key === 'rev-parse HEAD') {
          return 'repo-b-head';
        }
        throw new Error(`unexpected: ${key}`);
      };
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-b.git' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.gitRoot, path.join(dir, 'repos', 'b'));
      assert.equal(res.gitRootRelation, 'target');
      assert.equal(res.commitId, 'repo-b-head');
    }
  );
});

test('同层多仓：平台仓候选排在前面时仍优先选目标仓', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'repos', 'aaa', '.git'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'repos', 'zzz', '.git'), { recursive: true });
    },
    (dir) => {
      const run = (args, cwd) => {
        const key = args.join(' ');
        if (key === 'remote get-url origin') {
          // aaa 是平台仓（readdir 顺序在前），zzz 才是显式目标仓
          return String(cwd).endsWith(`${path.sep}zzz`)
            ? 'https://gitcode.com/openlibing/repo-z.git'
            : 'https://gitcode.com/openlibing/ci.git';
        }
        if (key === 'rev-parse HEAD') {
          return 'repo-z-head';
        }
        throw new Error(`unexpected: ${key}`);
      };
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-z.git' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      // 目标仓 rank=0 优先于平台仓 rank=1，不受 readdir 顺序影响
      assert.equal(res.gitRoot, path.join(dir, 'repos', 'zzz'));
      assert.equal(res.commitId, 'repo-z-head');
    }
  );
});

test('同层多仓：与目标仓/平台仓都无关的候选被排除', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'repos', 'aaa', '.git'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'repos', 'zzz', '.git'), { recursive: true });
    },
    (dir) => {
      const run = (args, cwd) => {
        const key = args.join(' ');
        if (key === 'remote get-url origin') {
          return String(cwd).endsWith(`${path.sep}zzz`)
            ? 'https://gitcode.com/openlibing/repo-z.git'
            : 'https://gitcode.com/someone/unrelated.git';
        }
        if (key === 'rev-parse HEAD') {
          return 'repo-z-head';
        }
        throw new Error(`unexpected: ${key}`);
      };
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-z.git' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.gitRoot, path.join(dir, 'repos', 'zzz'));
      assert.equal(res.gitRootRelation, 'target');
    }
  );
});
