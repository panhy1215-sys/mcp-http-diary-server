# AI 长期记忆自动化维护工作流

本文档描述日志如何从「每日聊天」自动沉淀为「长期记忆」，并保证幂等、可重试、可清理。

> 表名说明：方案中 `memories` / `daily_logs` / `shared_memories` 在本仓库对应既有表
> `companion_memories` / `companion_daily_logs` / `shared_memories`（为兼容线上数据与旧接口未重命名）。

---

## 一、日志流程

```
daily_logs (companion_daily_logs)
   │  save_daily_log 写入，processing_status = pending
   ▼
AI 分类
   │  判断信息价值 / 归入 category
   ▼
importance 标签
   │  1~5 重要度
   ▼
weekly extraction（定时提炼）
   │  get_unprocessed_logs 拉取 pending / failed
   ▼
memory_key 匹配
   │  namespace.topic，按 category → namespace 映射
   ▼
insert / update
   │  get_memory_by_key 命中 → update_memory
   │  未命中 → save_memory（带 memory_key）
   ▼
验证成功
   │
   ▼
processed（update_log_status）
```

失败时：

```
提取 / 写入异常
   ▼
failed（update_log_status + error_reason）
   ▼
下一轮重新处理（get_unprocessed_logs 含 failed）
```

---

## 二、幂等要求

重复运行工作流**不能产生**：

- 重复的 `memory`（companion_memories）
- 重复的 `shared_memory`（shared_memories）

实现方式：

1. **memory 定位**：所有提炼结果都带有稳定 `memory_key`（格式 `namespace.topic`）。
   写入前先 `get_memory_by_key(user_id, memory_key)`：
   - 命中 → `update_memory(memory_key=..., ...)`（更新，非新增）
   - 未命中 → `save_memory(memory_key=..., ...)`
2. **shared_memory 定位**：`save_shared_memory` 按 `(user_id, title)` 做 upsert，
   同一标题重复保存不会产生重复行。
3. **唯一约束兜底**：`companion_memories(user_id, memory_key)` 与
   `shared_memories(user_id, title)` 均建立唯一约束，从数据库层杜绝重复。

---

## 三、删除策略

**禁止**提炼成功后立即删除原始日志（需保留以便审计 / 重试）。

```
写入成功
   ▼
processed
   ▼
保留 14 天（LOG_RETENTION_DAYS，可配置）
   ▼
delete_logs 清理（仅删除 processed 且 updated_at 早于保留期）
```

规则：

- `failed` 日志**不删除**，保留以便下一轮重试。
- `delete_logs` 仅删除 `processing_status = 'processed'` 且 `updated_at` 早于截止日的行。
- 截止日 = `now - retention_days`（默认 14），可用 `older_than` 覆盖。

---

## 四、提炼任务记录（memory_extraction_logs）

每次提炼任务通过 `record_extraction_task` 写入 `memory_extraction_logs`：

- `task_id`：业务侧任务标识（可选）
- `log_ids`：本次处理涉及的日志 id 数组
- `status`：`pending` → `running` → `success` / `failed`
- **只保存任务元数据，不保存 AI 提炼全文**

用途：追溯某次提炼覆盖了哪些日志、成功 / 失败状态，便于排查与重跑。

---

## 五、状态机速查

`companion_daily_logs.processing_status`（三态）：

| 状态 | 含义 | 后续 |
|------|------|------|
| `pending` | 等待提炼 | 进入提炼队列 |
| `processed` | 提炼成功 | 保留 14 天后清理 |
| `failed` | 提炼失败 | 下一轮重试（带 error_reason） |

`memory_extraction_logs.status`（四态）：

| 状态 | 含义 |
|------|------|
| `pending` | 任务已创建，待执行 |
| `running` | 执行中 |
| `success` | 成功 |
| `failed` | 失败 |

---

## 六、关键 MCP 接口（工作流使用）

| 工具 | 作用 |
|------|------|
| `save_daily_log` | 写入每日总结，入队 `pending` |
| `get_unprocessed_logs` | 拉取 `pending` / `failed` 日志 |
| `get_memory_by_key` | 幂等定位已有记忆 |
| `save_memory` / `update_memory` | 插入 / 更新记忆（按 memory_key） |
| `save_shared_memory` | 写入共同经历（幂等 upsert） |
| `update_log_status` | 标记 `processed` / `failed` + 错误原因 |
| `delete_logs` | 清理超期 `processed` 日志 |
| `record_extraction_task` | 记录提炼任务状态 |
