# dsh-self-evolving

让 Agent **修改自生实现代码**的插件：改写磁盘上真实、持久、可 git 提交的插件源码，并通过 `ctx.registry` 换 fiber + `ctx.loader.import` 重载（缓存可清时）**让改动在当前运行进程生效**；运行期出现回归时自动恢复磁盘源码并换回旧实现。

> 这版（v0.2）是"磁盘优先"，区别于第一版的 `cordis_define` 内存动态插件（不改磁盘、重启即失）。

核心闭环：**问题收集 → 决策 → 改磁盘源码 → 沙箱验证 → 热重载生效 → git 提交 → 监控回滚**。设计文档见 [`DESIGN.md`](DESIGN.md)。

## 组成

| 服务 | ctx key | 职责 |
|---|---|---|
| Issue 收集器 | `ctx.evolveIssues` | 折叠会话事件/工具错误/guard 告警为去重 issue，定位到磁盘文件 + loader 条目 |
| 策略 + 节流 | `ctx.evolvePolicy` | 允许根/允许插件、每日上限、连续失败熔断、审批档位、验证清单 |
| 进化运行态机 | `ctx.evolveRuns` | `editing → verifying → reloading → verified | failed | rejected | rolled-back` |

模型级工具：
- `selfevolve_inspect` — 读折叠的 issue 与策略
- `selfevolve_apply` — 只改磁盘源码（**不重载**，进程仍跑旧实现）
- `selfevolve_commit` — 验证通过后热重载生效 + 可选 git 提交
- `selfevolve_rollback` — 验证失败/回归时恢复磁盘 + 换回旧实现

## 配置

所有安全栏位都是必填 `Config` 字段（无隐藏默认值）：

```yaml
self-evolving:
  allowedRoots: []          # 允许改写的磁盘根目录绝对路径；空 = 禁用进化
  allowedPlugins: []        # 允许热替换的 loader 条目 id；空 = 禁用
  maxRunsPerDay: 1          # 每日进化次数上限
  consecutiveFailLimit: 3   # 连续失败熔断阈值
  requireApproval: host-change  # never | host-change | always
  verifySteps: []           # 热重载前必须全部通过的验证工具名序列
```

## 机制说明

- **改磁盘**：`ctx.fs.writeText` 原子写源码文件（持久、可 git 提交）。
- **当前进程生效**：复用 HMR 底层——`ctx.registry.delete(旧)` 释放旧 fiber → 清 loader 内部模块缓存 → `ctx.loader.import(name)` 读磁盘新源码 → `ctx.registry.plugin(新, config)` 建新 fiber、重新执行 `apply`。
- **缓存边界**：清 ESM 模块缓存必须 `ctx.loader.internal`（`--expose-internals`）。有它才真正"当前进程生效"；无它则磁盘已改、进程需 HMR 或重启，插件如实报告、绝不谎称已热生效。
- **验证门槛**：重载前进程始终跑旧实现，旧代码即验证沙箱与回滚点；`verifySteps` 全过才热替换。
- **回滚**：恢复 `priorSource` 到磁盘 + 换回旧 fiber，磁盘与进程一致。

## 已知边界

- 进程内热替换对"已加载 loader 条目"可靠；**真正的内存热生效依赖 `--expose-internals`（或 HMR）**，否则需重启加载新实现。
- 若部署带 `cordis-plugin-hmr`，磁盘改动还会被自动监听生效（HMR 自身已清缓存）。
- 构建依赖本仓库 `packages/` 的 peer 依赖；`lib/` 需按 dsh 的 ESM 约定编译（`"type": "module"`，本地相对导入用 `.ts`）。

## 类型检查

`tsconfig.json` 已接线仓库的解析门面（`extends` base + `baseUrl` 指向仓库根），可直接对本插件做类型检查（已验证 **MyPlugin 自身 0 错误**；测试文件已在 tsconfig 中排除）：

```sh
node <repo>/MyPlugin/oBs/node_modules/typescript/bin/tsc \
  -p MyPlugin/Plugin/self-evolving/tsconfig.json 2>&1 \
  | Select-String "MyPlugin"
```

> 说明：因解析整个 `@deepseek-ai` 源码树，输出还会含 vendor/ 与 packages/ 自身的严格模式噪音——那些是仓库用 project references 各自编译的、与本插件无关的既有噪音；本插件的诊断以 `MyPlugin/` 开头的行即可。纳入仓库 workspace 后可免此噪音。

## 测试

核心安全逻辑（`src/policy.ts` 的策略/节流/熔断、`src/issues.ts` 的 issue 去重）不依赖 Cordis 运行时，用 Node 内置测试（`node:test`）即可跑，无需额外依赖：

```sh
node --test MyPlugin/Plugin/self-evolving/src/policy.test.ts MyPlugin/Plugin/self-evolving/src/issues.test.ts
```

覆盖：allowedRoots 路径包含/规范化/fail-closed、allowedPlugins 白名单、每日上限、连续失败熔断、issue 签名去重与 resolve。
- 构建依赖本仓库 `packages/` 的 peer 依赖；`lib/` 需按 dsh 的 ESM 约定编译（`"type": "module"`，本地相对导入用 `.ts`）。
