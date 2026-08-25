# dsh-self-evolving — 修改自生实现代码的 Agent 插件

> 目标：让 Agent 修改**自己运行所依赖的实现代码**——即磁盘上真实、持久、可 git 提交的插件源码，并让改动**在当前运行进程中立即生效**（热重载，无需整体重启）。
> 核心循环：**问题收集 → 决策 → 改磁盘源码 → 沙箱验证 → 热重载生效 → git 提交 → 监控回滚**。

这是第二版设计（v0.2）。第一版用 `cordis_define`（进程内存态动态插件）被否定——它不改磁盘、重启即失，不符合"修改自生实现代码"。v0.2 改为**磁盘优先**：磁盘源码是持久的真相，`ctx.loader.update()` 把改动热替换进当前进程，二者兼得。

---

## 1. 为什么不是 `cordis_define`

`@deepseek-ai/dsh-cordis-host-runner` 的 `cordis_define`/`cordis_run` 把插件代码当作 JS 字符串在 VM 沙箱热装载，是**内存态**：

- 不写任何文件，不改 `cordis.yml`
- 进程重启即全部丢失，无法随仓库演进
- 与"修改自生实现代码（持久化、可审计、可回滚到磁盘版本）"目标不符

因此本插件的落点是**磁盘源码 + 插件加载器热替换**。

---

## 2. 关键机制（调研结论）

### 2.1 改磁盘源码
Agent（或本插件的服务）在 `apply(ctx)` 内可用：
- `ctx.fs.writeText(target, content, expected?, signal?, sandboxPolicy?)` — 原子写磁盘源码（`@deepseek-ai/dsh-fs`）
- `ctx.shell.run(['git', ...], { cwd })` — 跑 git 提交（`@deepseek-ai/dsh-shell`）
- `ctx.loader` — 枚举与重载加载器条目

### 2.2 让改动在当前进程生效：`ctx.registry` 手动替换 fiber
**关键事实（已核实源码）**：
- `ctx.loader.update(id, { name })` **不能**在模块名不变时触发重载——`vendor/loader/src/config/entry.ts` 的 `entry.update()` 只在 `name`/`inject`/`group` 三者之一变化时才走 `replace` 分支（重新 import + 换 fiber）；`name` 不变时只走 `_patchContext`，不会重载。
- 标准 ESM `import()` 会命中 Node 模块缓存，对同一 specifier 二次 import **拿不到改动后的源码**。

因此本插件的 `reload` 复用 HMR 的底层原语：
```
ctx.registry.delete(旧 callback)  →  清 loader 内部 loadCache
→  ctx.loader.import(name) 读取磁盘新模块  →  ctx.registry.plugin(新 callback, config)
```
`ctx.registry`（`vendor/cordis/src/registry.ts`）的 `delete()` 会 dispose 旧 fiber，`plugin()` 会建新 fiber、重新执行 `apply`。

### 2.3 模块缓存失效：`--expose-internals` 边界
清 Node ESM 模块缓存需要 loader 内部 `loadCache` 句柄——这正是 `cordis-plugin-hmr` 要求 `--expose-internals` 的原因（`vendor/hmr/src/index.ts` 构造时检查 `ctx.loader.internal`）。因此：
- **当 `ctx.loader.internal` 可用**（进程带 `--expose-internals` 或经 HMR）：`reload` 清缓存 → 重 import → 换 fiber，真正"当前进程生效"。
- **当不可用**：磁盘源码已写、已提交，但**当前进程不会重新 import**——`reload` 如实返回失败并恢复磁盘，运行需 HMR 或重启才加载新实现。

这是"两者都要"的硬边界，已在代码注释与系统提示中明确，插件**绝不谎称已热生效**。

---

## 3. 总体架构

```
dsh 进程（生产运行时）
├── agent-loop 会话  ── 决策主体（LLM），持"进化系统提示"
├── [本插件] dsh-self-evolving
│   ├── ctx.evolveIssues   Service：折叠 issue 源 → 队列 + 定位(文件/loaderId)
│   ├── ctx.evolvePolicy   Service：允许根/允许插件/节流/熔断/审批/验证清单
│   ├── ctx.evolveRuns     Service：运行态机（editing→verifying→reloading→verified|failed|rolled-back）
│   ├── 工具：selfevolve_inspect / selfevolve_apply / selfevolve_commit / selfevolve_rollback
│   └── 系统提示 section：教导模型自治执行闭环
├── [已有] ctx.fs         写磁盘源码（持久）
├── [已有] ctx.shell      跑 git（提交/回滚）
├── [已有] ctx.registry   换 fiber（delete/plugin）
├── [已有] ctx.loader     import 重读磁盘 + internal.loadCache 清缓存
└── [已有] session/feedback/guard  ← issue 源
```

---

## 4. 数据模型与态机

### 4.1 修改目标（关键）
```ts
interface EvolveIssue.target {
  file: string        // 磁盘上真实源码文件的绝对路径
  loaderId?: string   // 当该文件是已加载插件时，其 loader 条目 id
}
```
`file` 决定"改什么磁盘源码"；`loaderId` 决定"改完后让当前进程里哪个插件重载生效"。

### 4.2 Policy（安全控制，全部来自必填 `Config`）
```ts
interface EvolvePolicy {
  allowedRoots: string[]          // 允许改写的磁盘根目录（空=禁用，fail-closed）
  allowedPlugins: string[]        // 允许热替换的 loader 条目 id（空=禁用）
  maxRunsPerDay: number           // 每日上限（防失控）
  consecutiveFailLimit: number    // 连续失败熔断
  requireApproval: 'never'|'host-change'|'always'
  verifySteps: string[]           // 提交前必须全部通过的验证工具名序列
}
```

### 4.3 运行态机
```
editing       (已快照 priorSource，写新源码到磁盘)
  └─> verifying (磁盘已改；进程仍跑旧实现，Agent 在旧实现下跑 verifySteps)
       └─> reloading (验证通过后 selfevolve_commit；registry 删旧 + 重 import + plugin 建新 fiber)
            ├─> verified   (已生效 + 冒烟通过 → 标记 resolvedBy；可 git commit)
            └─> failed     (写/验证/重载失败 → 恢复 priorSource 到磁盘)
rejected / cancelled
rolled-back   (运行期监控恶化 → 恢复 priorSource 磁盘 + 重新 reload 旧实现)
```

**工具编排（验证门槛拆在两个工具里）**：
- `selfevolve_apply` — 只写盘，进 `editing → verifying`；**不重载**，返回 runId。
- Agent 在旧实现仍运行时，自行调用每个 verify 工具（`verifySteps`）。
- `selfevolve_commit` — 验证通过后触发 `reloading → verified` + 可选 git 提交；缓存不可清时如实报告"磁盘已改、进程需 HMR/重启"并恢复磁盘。
- `selfevolve_rollback` — 验证失败/回归时恢复磁盘 + 换回旧 fiber。

**不变式**：`reloading` 之前，当前进程始终跑旧实现——旧代码就是天然的验证沙箱与回滚点。任何失败路径都先把磁盘恢复为 `priorSource`，再视情况重载，保证"磁盘与进程一致"。

---

## 5. 与既有机制的分工

| 能力 | 归属 | 说明 |
|---|---|---|
| 写磁盘源码 | `ctx.fs` / `tool-fs` | 持久、可 git 提交 |
| 跑 git | `ctx.shell` / `tool-bash` | 提交/还原 |
| 热替换当前进程 | `ctx.registry.delete/plugin` + `ctx.loader.import` | 换 fiber、重执行 apply；清缓存需 loader 内部句柄 |
| 模块缓存失效 | `ctx.loader.internal.loadCache`（需 `--expose-internals`） | 无它时磁盘已改但进程需 HMR/重启 |
| 决策 + 纪律 | Agent（LLM）+ 本插件系统提示 | 节流/范围/审批/验证门槛/回滚记账 |
| 可选文件监听生效 | `cordis-plugin-hmr` | 有则自动监听磁盘改动生效 |

---

## 6. 安全底线

1. **范围限制**：`allowedRoots`（磁盘路径白名单）+ `allowedPlugins`（loader 条目白名单），双 fail-closed。
2. **测试门槛**：`verifySteps` 全部通过才 `reload`；重载前进程始终跑旧实现。
3. **人类监督**：`requireApproval` 默认 `host-change`。
4. **渐进 + 回滚**：改磁盘可 git 还原；进程可用 `registry` 换回旧实现（缓存可清时）。
5. **防无限自改**：`maxRunsPerDay` + `consecutiveFailLimit` 熔断 + 全部 `EvolveRun` 记录在案。

---

## 7. 已知边界与后续

- **进程内热替换的能力边界**：`ctx.registry` 换 fiber + 重 import 对"已加载 loader 条目"可靠；但**清 ESM 模块缓存必须 `ctx.loader.internal`（`--expose-internals`）**，否则 `import()` 命中缓存、拿不到新源码，运行只能靠 HMR 或重启。
- **`--expose-internals` / HMR**：本插件**不**强制要求——无它时如实报告"磁盘已改、进程需 HMR/重启"，绝不谎称已热生效；有它（或带 HMR）则真正"磁盘+进程"双生效。
- **会话作用域**：issue 收集与运行记账是会话内状态；磁盘源码与 git 是全局持久成果。
- **仓库级整库测试**：本插件聚焦"改单个自生源码文件 + 热替换"；更广的整库 CI（检出→改→跑全量测试）应复用 `ctx.sandbox` + `tool-bash` 单独成插件，本态机可复用。
