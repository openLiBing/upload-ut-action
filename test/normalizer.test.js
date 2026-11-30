'use strict';

const test = require('node:test');
const assert = require('node:assert');

const CoverageNormalizer = require('../src/normalizer/CoverageNormalizer');

// 检测时间时区口径锁定：固定按北京时间（UTC+8）输出、与 runner 容器时区解耦
// （runner 默认 UTC 时若取本地墙上时间，后端按 Asia/Shanghai 入库会偏早 8h，且随 runner 时区漂移）
test('CoverageNormalizer formatDateTime 固定北京时间输出，与运行环境时区解耦', () => {
  const { formatDateTime } = CoverageNormalizer;
  // UTC 输入 2026-11-30T12:25:31Z → 北京时间 2026-11-30 20:25:31
  assert.strictEqual(
    formatDateTime(new Date('2026-11-30T12:25:31Z')),
    '2026-11-30 20:25:31'
  );
  // 跨日边界：UTC 2026-11-30 16:30:00Z → 北京时间 2026-12-01 00:30:00
  assert.strictEqual(
    formatDateTime(new Date('2026-11-30T16:30:00Z')),
    '2026-12-01 00:30:00'
  );
  // 北京时间与真实时区无关：即使进程时区为 UTC+6（UTC 13:11:44Z → 北京 21:11:44），输出仍按 UTC+8
  assert.strictEqual(
    formatDateTime(new Date('2026-11-27T13:11:44Z')),
    '2026-11-27 21:11:44'
  );
});

test('CoverageNormalizer 单报告组装标准 JSON', () => {
  const parsed = {
    tool: 'jacoco',
    metrics: { lineCoverage: 80, lineCovered: 4, lineTotal: 5, branchCoverage: 66.67, branchCovered: 2, branchTotal: 3 },
    files: [
      { filePath: 'com/example/Foo.java', lineCoverage: 80, lineCovered: 4, lineTotal: 5, branchCoverage: 66.67, branchCovered: 2, branchTotal: 3 },
      { filePath: 'com/example/Empty.java', lineCoverage: null, lineCovered: 0, lineTotal: 0 },
    ],
  };
  const out = CoverageNormalizer.normalize([parsed], { gitUrl: 'https://gitcode.com/o/r', branchName: 'master', pipelineRunId: '123', commitId: 'abc' }, '');
  assert.strictEqual(out.gitUrl, 'https://gitcode.com/o/r');
  assert.strictEqual(out.branchName, 'master');
  assert.strictEqual(out.pipelineRunId, '123');
  assert.strictEqual(out.commitId, 'abc');
  assert.strictEqual(out.lineCoverage, 80);
  // 仅行覆盖率指标：可选指标不再输出
  assert.strictEqual(out.branchCoverage, undefined);
  assert.strictEqual(out.methodCoverage, undefined);
  assert.strictEqual(out.classCoverage, undefined);
  // 无行数据文件被剔除
  assert.strictEqual(out.fileDetails.length, 1);
  assert.strictEqual(out.fileDetails[0].filePath, 'com/example/Foo.java');
});

test('CoverageNormalizer 元数据补齐：runNumber/pipelineName 透传 + detectionCompletedAt 组装时刻打点', () => {
  const parsed = {
    tool: 'jacoco',
    metrics: { lineCoverage: 80, lineCovered: 4, lineTotal: 5 },
    files: [{ filePath: 'com/example/Foo.java', lineCoverage: 80, lineCovered: 4, lineTotal: 5 }],
  };
  const out = CoverageNormalizer.normalize(
    [parsed],
    { gitUrl: 'https://gitcode.com/o/r', branchName: 'master', pipelineRunId: '123', commitId: 'abc', runNumber: '83', pipelineName: 'ut-coverage-scan' },
    ''
  );
  assert.strictEqual(out.runNumber, '83');
  assert.strictEqual(out.pipelineName, 'ut-coverage-scan');
  // 检测完成时间 = 标准 JSON 组装完成时刻，格式与后端 parseDetectionTime 兼容（空格分隔）
  assert.match(out.detectionCompletedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  // 元数据区字段完整性：8 个元数据字段 + fileDetails 明细区
  assert.deepStrictEqual(Object.keys(out), [
    'gitUrl',
    'branchName',
    'pipelineRunId',
    'runNumber',
    'pipelineName',
    'commitId',
    'lineCoverage',
    'detectionCompletedAt',
    'fileDetails',
  ]);
});

test('CoverageNormalizer 旧版 meta 缺 runNumber/pipelineName 兜底空串，向后兼容', () => {
  const parsed = {
    tool: 'jacoco',
    metrics: { lineCoverage: 80, lineCovered: 4, lineTotal: 5 },
    files: [{ filePath: 'com/example/Foo.java', lineCoverage: 80, lineCovered: 4, lineTotal: 5 }],
  };
  const out = CoverageNormalizer.normalize([parsed], { gitUrl: '', branchName: '', pipelineRunId: '', commitId: '' }, '');
  assert.strictEqual(out.runNumber, '');
  assert.strictEqual(out.pipelineName, '');
  assert.match(out.detectionCompletedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test('CoverageNormalizer 多报告合并：总体重新求和 + 文件明细拼接', () => {
  const jacoco = {
    tool: 'jacoco',
    metrics: { lineCoverage: 80, lineCovered: 4, lineTotal: 5 },
    files: [{ filePath: 'com/example/Foo.java', lineCoverage: 80, lineCovered: 4, lineTotal: 5 }],
  };
  const c8 = {
    tool: 'c8',
    metrics: { lineCoverage: 75, lineCovered: 3, lineTotal: 4, methodCoverage: 100, methodCovered: 1, methodTotal: 1 },
    files: [{ filePath: 'src/app.js', lineCoverage: 75, lineCovered: 3, lineTotal: 4, methodCoverage: 100, methodCovered: 1, methodTotal: 1 }],
  };
  const out = CoverageNormalizer.normalize([jacoco, c8], { gitUrl: '', branchName: '', pipelineRunId: '', commitId: '' }, '');
  // 总体行覆盖率：(4+3)/(5+4) = 77.78%；可选指标不再输出
  assert.strictEqual(out.lineCoverage, 77.78);
  assert.strictEqual(out.methodCoverage, undefined);
  assert.strictEqual(out.fileDetails.length, 2);
});

test('CoverageNormalizer 路径归一化（仓库根前缀剥离）', () => {
  const parsed = {
    tool: 'go-test',
    metrics: { lineCoverage: 75, lineCovered: 3, lineTotal: 4 },
    files: [
      { filePath: '/builds/foo/openlibing/pkg/a.go', lineCoverage: 100, lineCovered: 2, lineTotal: 2 },
      { filePath: './openlibing/pkg/b.go', lineCoverage: 50, lineCovered: 1, lineTotal: 2 },
    ],
  };
  const out = CoverageNormalizer.normalize([parsed], { gitUrl: '', branchName: '', pipelineRunId: '', commitId: '' }, '/builds/foo');
  assert.strictEqual(out.fileDetails[0].filePath, 'openlibing/pkg/a.go');
  assert.strictEqual(out.fileDetails[1].filePath, 'openlibing/pkg/b.go');
});

test('CoverageNormalizer 无有效行数据抛错', () => {
  const parsed = { tool: 'c8', metrics: { lineCoverage: null, lineCovered: 0, lineTotal: 0 }, files: [] };
  assert.throws(() => CoverageNormalizer.normalize([parsed], { gitUrl: '', branchName: '', pipelineRunId: '', commitId: '' }, ''), /lineCoverage/);
});
