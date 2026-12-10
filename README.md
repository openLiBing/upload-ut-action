# upload-ut-action

一个同时支持 GitCode（AtomGit）与 GitHub Actions 的 Action，用于扫描单元测试（UT）覆盖率报告，自动识别并解析主流工具的覆盖率格式，转换为平台标准数据后上报 OpenLibing，在平台上集中查看各项目的 UT 覆盖率。

## 功能特性

- 支持 6 种主流覆盖率报告：JaCoCo / coverage.py / Go test / gcov+llvm-cov / c8 / cargo-llvm-cov
- 报告格式自动识别，`report_path` 传文件或目录均可，目录递归扫描，逗号分隔支持多值
- 内置华为云凭证换取能力，无需额外安装认证插件
- 单份代码同时适配 GitCode Actions 与 GitHub Actions，按 `GITHUB_ACTIONS` 自动识别运行平台并选择对应的 OIDC 身份提供商与 OBS 桶

## 输入参数

| 参数          | 必填 | 默认值           | 说明                                                                                                                                                                                |
| ------------- | ---- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `report_path` | 否   | -                | 覆盖率报告路径，文件或目录，逗号分隔可传多个；与 `report_dir` 皆缺时启动报错并指向本参数                                                                                            |
| `report_dir`  | 否   | -                | 【已弃用】v1.0.1 前的旧输入名，等价于 `report_path`；`report_path` 优先，下个 major 版本移除                                                                                        |
| `env_type`    | 否   | `prod`           | 环境类型：`prod`（正式）/ `beta`（测试）                                                                                                                                            |
| `region`      | 否   | `cn-southwest-2` | 华为云区域                                                                                                                                                                          |
| `repository`  | 否   | -                | 目标仓标识（完整 `.git` URL 或 `owner/name` 短写）：回调 `gitUrl` 与 OBS 仓名；缺省时单仓走平台上下文                                                                               |
| `ref`         | 否   | -                | 目标仓引用（分支 / tag / commitId）。**有目标仓工作副本时** tag / commitId 解析为所属分支后上报 `branchName`；**产物模式**（目标仓未 checkout）按声明值上报；缺省时单仓走平台上下文 |
| `path`        | 否   | -                | 扫描根目录（相对 workspace），用于 git 归因与上报文件路径归一化根；报告文件仍按工作目录解析；缺省 `workspace`                                                                       |

> v1.0.1 起 `report_dir` 重命名为 `report_path`。**旧名仍可用但不推荐**（新名缺省时自动兜底并打印弃用警告），将于下个 major 版本移除，请尽快迁移：
>
> ```yaml
> # 旧写法（已弃用）        →  新写法
> report_dir: ./coverage/   →  report_path: ./coverage/
> ```
>
> 两者都未配置时启动报错，错误提示指向 `report_path`。

## 输出

| 输出         | 说明                                               |
| ------------ | -------------------------------------------------- |
| `result`     | 上报结果：`success` / `failed`                     |
| `report_url` | 本次扫描记录的结果链接；后端未返回时为空（不输出） |

## 前置条件

工作流需要声明 OIDC 权限，用于华为云凭证换取（GitCode / GitHub 相同）：

```yaml
permissions:
  id-token: write # 必需
```

GitHub Actions 还需满足：

- Action 已发布到 GitHub 仓库，工作流通过 `<owner>/upload-ut-action@<tag>` 引用；
- 华为云 IAM 已注册 `GitHubActions` 身份提供商与 `github-actions` 信任委托（由平台运维配置）。

## 快速开始

### GitCode Actions

在 GitCode 项目的 `.gitcode/workflows/` 目录下创建工作流文件，例如 `ut-coverage.yml`：

```yaml
name: UT Coverage
on:
  pull_request:
    types: [open, update]

permissions:
  id-token: write

jobs:
  test:
    name: Test with coverage
    runs-on: [ubuntu-latest, x64, small]
    steps:
      - name: Checkout
        uses: checkout
      - name: Run tests with coverage
        run: |
          go test ./... -coverprofile=coverage.out
      - name: Upload UT coverage
        uses: openlibing/upload-ut-action@v1.0.3
        with:
          report_path: ./coverage.out
```

### GitHub Actions

在 GitHub 项目的 `.github/workflows/` 目录下创建工作流文件，例如 `ut-coverage.yml`：

```yaml
name: UT Coverage
on:
  push:
    branches: [main]

permissions:
  contents: read
  id-token: write # 必需：OIDC 换证

jobs:
  test:
    name: Test with coverage
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Run tests with coverage
        run: |
          go test ./... -coverprofile=coverage.out
      - name: Upload UT coverage
        uses: openlibing/upload-ut-action@v1.0.3 # 按 GitHub 实际发布地址替换
        with:
          report_path: ./coverage.out
```

说明：

- `report_path` 指向报告生成位置即可，仓库、分支、流水线等信息由平台自动注入，无需手动传入
- PR 事件按源分支归属数据：GitHub 取 `GITHUB_HEAD_REF` + `pull_request.head.sha`，GitCode 取 `ATOMGIT_HEAD_REF`，两个平台口径一致
- GitHub 上报到 `openlibing-github-action` 桶，GitCode 上报到 `openlibing-gitcode-action` 桶，对象 key 结构一致
- 未识别到任何报告时 step 仍以成功结束（仅记录告警），不影响流水线通过

### 支持的报告格式

| 工具                  | 报告文件                                            |
| --------------------- | --------------------------------------------------- |
| Java JaCoCo           | `jacoco.xml`                                        |
| Python coverage.py    | `coverage.json`                                     |
| Go test               | `coverage.out`（`go test -coverprofile` 产物）      |
| C/C++ gcov / llvm-cov | `*.gcov`、`*.lcov` / `*.info`                       |
| JS c8                 | `coverage-final.json`                               |
| Rust cargo-llvm-cov   | lcov（`--lcov`）或 llvm-cov export JSON（`--json`） |

`coverage.json` 等歧义文件会自动按内容识别归属工具，无需手动区分。

## 统一 CI 仓多仓模式（v1.0.3+）

默认用法是「一个目标仓、一条流水线」。v1.0.3 起多了第二种用法：**在一个 CI 仓配置一条流水线，用 `strategy.matrix` 并发上报多个目标仓的 UT 覆盖率**——每个 job 的 `gitUrl` / `branchName` / `commitId` 与 OBS 路径仓名都归因到它自己的目标仓，而不是 CI 仓。

什么时候用：目标仓很多、希望集中管理上报入口。
什么时候不用：只有一两个仓，直接在各仓流水线里上报更简单（单仓模式零改动）。

### 三个输入

三个输入都**可选**；单仓自扫时全不传，行为与 v1.0.2 完全一致。

| 输入         | 一句话说明                                                                      |
| ------------ | ------------------------------------------------------------------------------- |
| `repository` | 目标仓：完整 `.git` URL 或 `owner/name` 短写；缺省时目标仓模式下取扫描根 remote |
| `ref`        | 目标仓引用：分支 / tag / commitId                                               |
| `path`       | 扫描根，缺省 `workspace`；一般不用传，检出到子目录时才写                        |

### 两种形态

| 形态     | 覆盖率报告从哪来                          | 是否 checkout 目标仓 | commitId 来源               |
| -------- | ----------------------------------------- | -------------------- | --------------------------- |
| 源码模式 | CI 仓 checkout 目标仓后跑测试生成报告     | 是                   | 目标仓 HEAD                 |
| 产物模式 | 各仓自己跑测试并上传报告，CI 仓只下载上报 | 否                   | `ref` 的 sha / 平台触发 sha |

> 源码模式要在 job 里跑测试框架，需要 runner 自带对应语言环境（Node/Java/Python/Go）；GitCode slim runner 只有 bash/git/curl，建议用 `self-hosted` 或带工具链的镜像。

### 源码模式

GitCode 完整示例（`repository` 存完整 `.git` URL）：

```yaml
name: multi-repo-ut-upload

on:
  workflow_dispatch:

permissions:
  repository: read # 私有目标仓需另配 PAT（token: ${{ secrets.GC_TOKEN }}）
  id-token: write # OIDC 免密上报必需

jobs:
  ut-upload:
    runs-on: ["self-hosted", "default"] # 需要目标仓的测试工具链
    strategy:
      fail-fast: false # 单仓失败不中断其余仓
      matrix:
        include: # 扫描范围在此维护
          - repository: https://gitcode.com/openlibing/repo-a.git
            ref: master
          - repository: https://gitcode.com/openlibing/repo-b.git
            ref: release/2026.11
    steps:
      - name: checkout-target
        uses: checkout
        with:
          repository: ${{ matrix.repository }} # GitCode checkout 吃完整 URL
          ref: ${{ matrix.ref }}

      - name: run-tests
        run: |
          # 换成目标仓自己的测试命令，产出受支持的覆盖率报告
          npm test -- --coverage

      - name: upload-ut
        uses: openlibing/upload-ut-action@v1.0.3
        with:
          report_path: coverage/coverage-final.json
          repository: ${{ matrix.repository }}
          ref: ${{ matrix.ref }}
```

GitHub 侧只有两处不同：`repository` 用 `owner/name` 短写（`actions/checkout` 只接受短写），其余步骤一致。

### 产物模式

各目标仓自己跑测试、把覆盖率报告上传 OBS，CI 仓只下载再上报：

```yaml
jobs:
  ut-upload:
    runs-on: ["codearts-hosted", "ubuntu-latest", "x64", "slim"]
    strategy:
      fail-fast: false
      matrix:
        include:
          - repository: https://gitcode.com/openlibing/repo-a.git
            ref: master
            report-url: https://obs.cn-north-4.myhuaweicloud.com/openlibing-artifacts/repo-a/coverage-final.json
            report-file: coverage-final.json
    steps:
      - name: download-report
        id: download
        run: |
          mkdir -p reports
          curl -fSL --retry 3 -o "reports/${{ matrix.report-file }}" "${{ matrix.report-url }}"
          echo "report_path=reports/${{ matrix.report-file }}" >> "$ATOMGIT_OUTPUT"

      - name: upload-ut
        uses: openlibing/upload-ut-action@v1.0.3
        with:
          report_path: ${{ steps.download.outputs.report_path }}
          repository: ${{ matrix.repository }}
          ref: ${{ matrix.ref }}
```

- 产物模式 `ref` 优先填**分支名**（平台按分支注册记录）；填 40 位 sha 时 `commitId` 准确，但 `branchName` 会上报该 sha，可能被平台判为非分支。
- 报告链接需要鉴权时，在下载步骤自行带预签名/带时效链接；插件不接触下载凭证。

### GitHub 动态矩阵（改范围只动一个 JSON）

```yaml
jobs:
  setup:
    runs-on: ubuntu-latest
    outputs:
      matrix: ${{ steps.parse.outputs.matrix }}
    steps:
      - uses: actions/checkout@v4
      - id: parse
        run: |
          echo "matrix=$(node -e "process.stdout.write(JSON.stringify(require('./scan-config/repos.json').repos))")" >> "$GITHUB_OUTPUT"

  ut-upload:
    needs: setup
    runs-on: ubuntu-latest
    name: ut-${{ matrix.repo_name }}
    strategy:
      fail-fast: false
      matrix:
        include: ${{ fromJSON(needs.setup.outputs.matrix) }}
    steps:
      # 这里复用上面「源码模式」或「产物模式」的 steps
```

配套 `scan-config/repos.json`（`repository` 存 `owner/name` 短写）：

```json
{
  "repos": [
    { "repository": "openlibing/repo-a", "ref": "master" },
    { "repository": "openlibing/repo-b", "ref": "release/2026.11" }
  ]
}
```

### 归因规则

平台按**分支**注册覆盖率记录，所以 `branchName` 上报的一定是分支名。行为取决于**扫描根是不是目标仓工作副本**：

- **有目标仓工作副本**（源码模式、单仓自扫）：显式 `ref` 时——分支名原样上报；tag / commitId 先解析为所属分支（规则：分支顶端命中 → 默认分支 → 字典序首个，`[branch]` 日志列出候选），解析不到先回落目标仓默认分支、再回落平台分支并告警。`ref` 缺省时单仓仍走平台上下文（与 v1.0.2 一致），多仓按扫描根 git 推断。
- **产物模式**（CI 仓自己被 checkout、目标仓未 checkout）：不做本地解析，按 `ref` 声明值上报；未传 `ref` 时 `branchName` / `commitId` 取自流水线仓上下文，日志会给出明确告警（这些值可能不属于目标仓）。

`commitId` 按三级取：目标仓 HEAD（仅扫描根就是目标仓时）→ `ref` 的 40 位 sha → 平台触发 sha，日志 `[commit]` 标注来源。单仓显式传 40 位 sha 时同样取该 sha（不被平台事件 sha 覆盖）。

> 仓库身份按「主机 + 完整 `owner/repo`」比较：`repository` 指向 GitHub 而同路径工作副本来自 GitCode 时，两者不被视为同一仓，不会借用另一平台的 HEAD。

### OBS 路径规则

```
ut-coverage-action/{repoName}[/{owner}]/{yyyyMMdd}.{HH}/{runId|manual}/ut-coverage.json
```

- `repoName`：目标仓名（`owner/name` 末段，净化后）；单仓模式取平台仓名
- `owner`：**仅多仓模式追加**。不同 owner 的同名仓在同一次矩阵运行里会算出相同的仓名 / 时间片 / runId / 文件名（对象名固定 `ut-coverage.json`），不加该段就会写入同一个对象键（后写覆盖先写，两次回调拿到同一份结果）
- 后端只校验桶名 + `ut-coverage-action/` 前缀、不解析键内仓库段，故 owner 作为新增段是兼容的；单仓模式不追加，键格式与 v1.0.2 完全一致

### 约束

- 检出 tag / 单个 commit 通常是浅克隆，插件会补一次 `git fetch --unshallow` 后重查；嫌慢可在 `checkout` 设 `fetch-depth: 0`。
- `ref` 必须是合法 git 引用名，非法值不会进入 git 参数。
- 单仓自扫（remote = 平台仓）在 `ref` 缺省时仍走平台上下文，行为与 v1.0.2 一致；显式传 `ref` 时按上述「有目标仓工作副本」规则解析。

## 工作原理

1. 按 `GITHUB_ACTIONS` 识别运行平台，读取对应平台（GitHub / GitCode）的仓库、分支、运行 ID 等上下文
2. 扫描 `report_path` 定位报告并识别格式
3. 解析报告、转换为平台标准 JSON：行覆盖率必报，分支/方法/类覆盖率在工具支持时才上报
4. 使用 OIDC 临时凭证上传到平台对应 OBS 桶，并回调 OpenLibing 入库

## 本地开发

```bash
npm install        # 安装依赖
npm test           # 运行单元测试
npm run build      # ncc 打包到 dist/
```

修改源码后需重新构建 `dist`，`action.yml` 中 `runs.main` 指向 `dist/index.js`。

## 版本发布

发布新版本时必须遵守：

- **版本号**：递增语义化版本，`action.yml` 与 `package.json` 保持一致
- **Tag 格式**：`v` + 版本号，如 `v1.0.0`。工作流通过 `uses: openlibing/upload-ut-action@v1.0.0` 引用，依赖该 tag 存在
- **发布明细**：创建 Release 时必须填写发布明细（变更内容、新增/修改的输入输出、兼容性说明等），不允许空明细发布

## 项目结构

```
upload-ut-action/
├── action.yml       # Action 元数据：输入、输出、运行入口
├── package.json     # 构建编排
├── src/
│   ├── index.js     # 主流程：扫描 → 解析 → 转换 → 上报
│   ├── parser/      # 各工具报告的解析器
│   ├── normalizer/  # 标准 JSON 转换
│   ├── util/        # 平台判定等通用工具
│   └── obs/         # OBS 上传与平台回调
├── dist/
│   └── index.js     # ncc 打包产物，Action 实际运行此文件
└── README.md
```

## 参考文档

- [AtomGit Action 产品总览](https://docs.gitcode.com/docs/help/home/org_project/pipeline/overview)
- [工作流、任务、步骤和 Action](https://docs.gitcode.com/docs/help/home/org_project/pipeline/core-concepts/workflow-job-step-action)
- [触发事件](https://docs.gitcode.com/docs/help/home/org_project/pipeline/syntax-reference/trigger-events/)
- [变量（ATOMGIT_* 系统变量）](https://docs.gitcode.com/docs/help/home/org_project/pipeline/syntax-reference/variables)
- [Runner 镜像与预装工具](https://docs.gitcode.com/docs/help/home/org_project/pipeline/syntax-reference/runner-images-tools)
- [GitHub Actions 文档](https://docs.github.com/en/actions)
- [GitHub Actions OIDC 权限](https://docs.github.com/en/actions/deployment/security-hardening-your-deployments/about-security-hardening-with-openid-connect)
