'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

// ============ 在加载业务模块前劫持 require.cache 注入 SDK mock ============
// ObsUploader.js 在模块加载期 require 真实 esdk-obs-nodejs，mock 必须先注入
// （与 obs-ssl-verify.test.js 同款范式）

class FakeObsClient {
  constructor() {}
  putObject() {
    return Promise.resolve({ CommonMsg: { Status: 200 } });
  }
  close() {
    return Promise.resolve();
  }
}

const obsSdkId = require.resolve('esdk-obs-nodejs');
require.cache[obsSdkId] = {
  id: obsSdkId,
  filename: obsSdkId,
  path: obsSdkId,
  loaded: true,
  exports: FakeObsClient,
  children: [],
};

const ObsUploader = require('../src/obs/ObsUploader');

// run() 主流程的 uploadAndNotify 替换为捕获桩：单测不外呼 OBS/OIDC/APIG，
// 同时捕获标准 JSON 与上报元数据，断言流水线编号/名称贯通链路与结果链接输出
const captured = [];
const realUploadAndNotify = ObsUploader.uploadAndNotify;
ObsUploader.uploadAndNotify = async (standardJson, meta, opts) => {
  captured.push({ standardJson, meta, opts });
};

// index.js 的 run 等导出在模块加载期绑定，require 放在 mock 注入之后
const { run } = require('../src/index');

/** run() 依赖的环境变量全集：断言前逐一清空，避免宿主/CI 环境串扰（含 runner 注入变量）。 */
const ENV_KEYS = [
  'INPUT_REPORT_PATH',
  'INPUT_ENV_TYPE',
  'INPUT_REPOSITORY',
  'INPUT_REF',
  'INPUT_PATH',
  'ATOMGIT_REPOSITORY_URL',
  'ATOMGIT_EVENT_NAME',
  'ATOMGIT_HEAD_REF',
  'ATOMGIT_REF_NAME',
  'ATOMGIT_RUN_ID',
  'ATOMGIT_RUN_NUMBER',
  'ATOMGIT_WORKFLOW',
  'ATOMGIT_SHA',
  'ATOMGIT_REPOSITORY',
  'WORKSPACE',
  // GitCode runner 会向 step 注入输出文件路径与 GITHUB_* 兼容变量，
  // 不清掉会让 setOutput 按 ATOMGIT_OUTPUT 优先级写到别处 / 误判平台
  'ATOMGIT_OUTPUT',
  'GITHUB_OUTPUT',
  'GITHUB_ACTIONS',
  'STEP_OUTPUT',
  'CLOUD_REGION',
  'CLOUD_REGION_ID',
  'REGION_ID',
  'HUAWEICLOUD_REGION',
];

/**
 * 在隔离环境下执行 run()。
 *
 * @param {Object} options 执行选项
 * @param {Object} [options.uploadResult] 注入的 uploadAndNotify 桩返回值（undefined 保持默认桩无返回）
 * @param {Object} [options.env] 额外/覆盖的环境变量
 * @returns {Promise<{output: string, captured: Array, head: string}>} STEP_OUTPUT、捕获调用与工作区 HEAD
 */
async function runAction({ uploadResult, env = {}, remoteUrl = 'https://gitcode.com/openlibing/upload-ut-action.git', prepare } = {}) {
  const stepOutput = path.join(os.tmpdir(), `ut-step-output-${process.pid}-${Date.now()}.txt`);
  // 隔离工作区：默认模拟 CI 里 checkout 的就是平台仓（remote 与平台仓一致），
  // 避免宿主仓库 remote（fork）触发多仓推断而改变 commitId；多仓用例可传 remoteUrl 覆盖。
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ut-ws-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', remoteUrl], {
    cwd: workspace,
    stdio: 'ignore'
  });
  fs.writeFileSync(path.join(workspace, 'README.md'), 'e2e\n');
  execFileSync('git', ['add', '.'], { cwd: workspace, stdio: 'ignore' });
  execFileSync(
    'git',
    ['-c', 'user.email=e2e@example.com', '-c', 'user.name=e2e', 'commit', '-m', 'init'],
    { cwd: workspace, stdio: 'ignore' }
  );
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim();
  // 用例可在工作区里准备额外文件（如子目录扫描根下的报告）
  if (typeof prepare === 'function') {
    prepare(workspace);
  }
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  ObsUploader.uploadAndNotify = async (standardJson, meta, opts) => {
    captured.push({ standardJson, meta, opts });
    return uploadResult;
  };
  try {
    ENV_KEYS.forEach((k) => delete process.env[k]);
    process.env.INPUT_REPORT_PATH = path.join(__dirname, 'fixtures', 'coverage.json');
    process.env.ATOMGIT_REPOSITORY_URL = 'https://gitcode.com/openlibing/upload-ut-action.git';
    process.env.ATOMGIT_EVENT_NAME = 'mr';
    process.env.ATOMGIT_HEAD_REF = 'feat-ut-pipeline-metadata';
    process.env.ATOMGIT_RUN_ID = 'run-123';
    process.env.ATOMGIT_RUN_NUMBER = '42';
    process.env.ATOMGIT_WORKFLOW = 'ut-coverage';
    process.env.ATOMGIT_SHA = 'abc123def';
    process.env.ATOMGIT_REPOSITORY = 'openlibing/upload-ut-action';
    process.env.STEP_OUTPUT = stepOutput;
    process.env.WORKSPACE = workspace;
    Object.entries(env).forEach(([k, v]) => {
      process.env[k] = v;
    });

    captured.length = 0;
    await run();
    return { output: fs.readFileSync(stepOutput, 'utf-8'), captured, head };
  } finally {
    ENV_KEYS.forEach((k) => {
      if (saved[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = saved[k];
      }
    });
    fs.rmSync(stepOutput, { force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
    ObsUploader.uploadAndNotify = realUploadAndNotify;
  }
}

test('run() 主流程贯通流水线元数据：编号/名称读自环境变量并写入标准 JSON 与上报元数据', async () => {
  const { output, captured: calls } = await runAction();

  assert.strictEqual(calls.length, 1, 'uploadAndNotify 应被调用一次');
  const { standardJson, meta } = calls[0];
  // 流水线编号/名称/SHA 原样进入标准 JSON（插件上下文注入，手动触发等无变量场景兜底空串）
  assert.strictEqual(standardJson.pipelineRunId, 'run-123');
  assert.strictEqual(standardJson.runNumber, '42');
  assert.strictEqual(standardJson.pipelineName, 'ut-coverage');
  assert.strictEqual(standardJson.commitId, 'abc123def');
  // normalize 元数据透传：repoUrl 去 .git、MR 事件分支名取 ATOMGIT_HEAD_REF
  assert.strictEqual(meta.pipelineRunId, 'run-123');
  assert.strictEqual(meta.gitUrl, 'https://gitcode.com/openlibing/upload-ut-action');
  assert.strictEqual(meta.branchName, 'feat-ut-pipeline-metadata');
  assert.strictEqual(meta.repoName, 'upload-ut-action');
  // 主流程成功收尾：result=success 写入 STEP_OUTPUT
  assert.ok(output.includes('result=success'), `STEP_OUTPUT 应包含 result=success，实际: ${output}`);
});

test('run() 受理响应携带结果链接：report_url/记录ID 写入 step 输出且不影响 result=success（评审对齐①）', async () => {
  const { output } = await runAction({
    uploadResult: {
      obsUrl: 'https://bucket.obs.example.com/ut-coverage-action/a/ut-coverage.json',
      recordId: '1926534123456789',
      reportUrl: 'https://www.openlibing.com/apps/repos?projectId=403256&repoId=823&branchName=feat-ut-pipeline-metadata&recordId=1926534123456789&utCoverageDetail=1',
    },
  });

  assert.ok(
    output.includes(
      'report_url=https://www.openlibing.com/apps/repos?projectId=403256&repoId=823&branchName=feat-ut-pipeline-metadata&recordId=1926534123456789&utCoverageDetail=1',
    ),
    `STEP_OUTPUT 应包含 report_url，实际: ${output}`,
  );
  assert.ok(output.includes('result=success'), `携带链接时流水线结果仍应为 success，实际: ${output}`);
});

test('run() 受理响应缺结果链接（旧版后端）：仅告警降级，不输出 report_url 且 result 仍为 success', async () => {
  const { output } = await runAction({ uploadResult: { obsUrl: 'https://bucket.obs.example.com/a.json' } });

  assert.ok(!output.includes('report_url='), `旧版后端不应输出 report_url，实际: ${output}`);
  assert.ok(output.includes('result=success'), `链接缺失不影响 result=success，实际: ${output}`);
});

test('多仓源码模式：repository 与扫描根 remote 一致时 commitId 取目标仓 HEAD', async () => {
  const target = 'https://gitcode.com/openlibing/repo-a.git';
  const { captured: calls, head } = await runAction({
    remoteUrl: target,
    env: {
      INPUT_REPOSITORY: target,
      INPUT_REF: 'main'
    }
  });

  assert.strictEqual(calls[0].standardJson.commitId, head);
  assert.strictEqual(calls[0].standardJson.branchName, 'main');
  assert.strictEqual(calls[0].standardJson.gitUrl, 'https://gitcode.com/openlibing/repo-a');
  // 多仓模式：OBS 键需要 owner 段区分同名仓
  assert.strictEqual(calls[0].meta.owner, 'openlibing');
});

test('显式 repository 指向平台仓自身：按单仓口径，commitId 仍取平台触发 sha', async () => {
  const { captured: calls } = await runAction({
    env: {
      INPUT_REPOSITORY: 'https://gitcode.com/openlibing/upload-ut-action.git',
      INPUT_REF: 'main'
    }
  });

  // PR/MR 事件下本地 HEAD 可能是合并提交，不能拿它覆盖平台源分支 sha
  assert.strictEqual(calls[0].standardJson.commitId, 'abc123def');
  assert.strictEqual(calls[0].standardJson.branchName, 'main');
  // 单仓口径不追加 owner 段，对象键与改造前一致
  assert.strictEqual(calls[0].meta.owner, '');
});

test('path 指向子目录 + report_path 相对路径：按扫描根回退解析并正常上报', async () => {
  const logs = [];
  const original = console.log;
  console.log = (...items) => logs.push(items.map((item) => String(item)).join(' '));
  try {
    const { captured: calls, output } = await runAction({
      env: {
        INPUT_PATH: 'sub',
        INPUT_REPORT_PATH: 'coverage.json'
      },
      prepare: (workspace) => {
        const sub = path.join(workspace, 'sub');
        fs.mkdirSync(sub, { recursive: true });
        fs.copyFileSync(path.join(__dirname, 'fixtures', 'coverage.json'), path.join(sub, 'coverage.json'));
      }
    });

    assert.strictEqual(calls.length, 1, `应完成扫描并上报，实际输出：${output}`);
    assert.ok(calls[0].standardJson.lineCoverage >= 0);
    // 锁住「确实走了扫描根回退分支」，否则删掉回退也能通过
    assert.ok(logs.some((line) => line.includes('改按扫描根解析')), `应输出回退提示，实际：\n${logs.join('\n')}`);
  } finally {
    console.log = original;
  }
});

test('显式 ref 为 commitId：完成扫描后跳过上报（不调用 OBS/回调）', async () => {
  const sha = '47730efd5742287fdc25d9d3b0a1839cb6951f07';
  const logs = [];
  const original = console.log;
  console.log = (...items) => logs.push(items.map((item) => String(item)).join(' '));
  try {
    const { output, captured: calls } = await runAction({ env: { INPUT_REF: sha } });
    assert.strictEqual(calls.length, 0, '跳过上报时不应调用 uploadAndNotify');
    assert.ok(output.includes('result=success'), `跳过上报仍应按成功退出，实际：${output}`);
    assert.ok(logs.some((line) => line.includes('跳过上报')), '应输出跳过原因');
    // 约定「仅扫描、跳过上报」：报告仍需被扫描并汇总（不能在上传前直接返回）
    assert.ok(
      logs.some((line) => line.includes('扫描已完成（lineCoverage=')),
      `跳过上报前应完成扫描汇总，实际日志：\n${logs.join('\n')}`
    );
  } finally {
    console.log = original;
  }
});

test('report_path 相对路径命中工作目录：按工作目录解析', async () => {
  const { captured: calls } = await runAction({
    env: { INPUT_REPORT_PATH: path.join('test', 'fixtures', 'coverage.json') }
  });
  assert.strictEqual(calls.length, 1, '相对路径命中工作目录时应正常上报');
});

test('report_path 两处都不存在：告警后按成功退出、不上报', async () => {
  const { output, captured: calls } = await runAction({
    env: { INPUT_REPORT_PATH: 'no/such/file.json' }
  });
  assert.strictEqual(calls.length, 0, '找不到报告时不应上报');
  assert.ok(output.includes('result=success'), `未找到报告按既有语义成功退出，实际：${output}`);
});

test('工作目录下有同名空目录时不挡住扫描根回退：仍能扫到报告并上报', async () => {
  const logs = [];
  const original = console.log;
  console.log = (...items) => logs.push(items.map((item) => String(item)).join(' '));
  try {
    const { captured: calls } = await runAction({
      env: { INPUT_PATH: 'scanroot', INPUT_REPORT_PATH: 'coverage' },
      prepare: (workspace) => {
        // 工作目录下同名空目录（模拟 CI 仓没跑测试剩下的空 coverage/）
        fs.mkdirSync(path.join(workspace, 'coverage'), { recursive: true });
        // 真正的报告在扫描根下
        const rootCov = path.join(workspace, 'scanroot', 'coverage');
        fs.mkdirSync(rootCov, { recursive: true });
        fs.copyFileSync(path.join(__dirname, 'fixtures', 'jacoco.xml'), path.join(rootCov, 'jacoco.xml'));
      }
    });
    assert.strictEqual(calls.length, 1, `应回退到扫描根扫到报告，实际日志：\n${logs.join('\n')}`);
    assert.ok(logs.some((line) => line.includes('改按扫描根解析')), '应输出改按扫描根解析的提示');
  } finally {
    console.log = original;
  }
});
