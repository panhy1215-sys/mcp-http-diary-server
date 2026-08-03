#!/usr/bin/env node
/**
 * V1.1 记忆生命周期闭环测试（真实 MCP Streamable HTTP 链路）
 *
 * 覆盖：
 *   1) MCP tools/list 返回全部工具（含 V1.1 新增）
 *   2) save_shared_memory + get_shared_memories（含 event 返回、title 精确、keyword 模糊）
 *   3) daily_logs 状态流转：pending -> processing -> processed / failed、并发防重、retry 阈值
 *   4) extraction task 查询 + memory_extraction_results 幂等
 *
 * 前置条件：
 *   - 已应用 supabase/migrations/004_lifecycle_v1.1.sql
 *   - .env 已配置 SUPABASE_URL / SUPABASE_KEY，且服务正在运行
 * 运行：
 *   npm run dev          # 另开终端启动服务
 *   npm run test:v11     # 运行本测试
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const BASE = `http://${process.env.HOST || "localhost"}:${process.env.PORT || 3000}/mcp`;
const HEALTH = `http://${process.env.HOST || "localhost"}:${process.env.PORT || 3000}/health`;

async function waitForServer() {
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(HEALTH);
      if (res.ok) return;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("等待服务就绪超时（30s）");
}

function assert(cond, msg) {
  if (!cond) {
    console.error("  ❌ 断言失败:", msg);
    throw new Error(msg);
  }
  console.log("  ✅", msg);
}

async function call(client, name, args) {
  const r = await client.callTool({ name, arguments: args });
  return JSON.parse(r.content[0].text);
}

await waitForServer();

const transport = new StreamableHTTPClientTransport(new URL(BASE));
const client = new Client({ name: "v11-lifecycle-self-test", version: "1.0.0" });
await client.connect(transport);
console.log("✅ MCP 连接成功:", BASE);

// 使用不会与真实数据冲突的未来日期，避免 (user_id, log_date) 唯一约束复用同一行
const day = (n) => `2099-01-${String(n).padStart(2, "0")}`;

// ---------------------------------------------------------------------------
// 测试 1：MCP tools/list 含全部（含 V1.1 新增）工具
// ---------------------------------------------------------------------------
console.log("\n[测试1] MCP tools/list");
const { tools } = await client.listTools();
const names = tools.map((t) => t.name);
const required = [
  "save_daily_log",
  "update_log_status",
  "get_unprocessed_logs",
  "delete_logs",
  "record_extraction_task",
  "claim_daily_log",
  "mark_log_processed",
  "mark_log_failed",
  "recover_stuck_logs",
  "reconcile_log_statuses",
  "record_extraction_result",
  "get_shared_memories",
  "get_extraction_tasks",
];
for (const r of required) assert(names.includes(r), `tools/list 含 ${r}`);
console.log(`  ✅ 共注册 ${names.length} 个工具`);

// ---------------------------------------------------------------------------
// 测试 2：save_shared_memory + get_shared_memories
// ---------------------------------------------------------------------------
console.log("\n[测试2] save_shared_memory + get_shared_memories");
const title = `共同经历_v11_${Date.now()}`;
const event = "两人一起完成了一次长途旅行，去了很多城市";
await call(client, "save_shared_memory", { title, event, importance: 5 });

const got = await call(client, "get_shared_memories", { title });
assert(got.memories.length === 1, "按 title 精确查询命中 1 条");
assert(got.memories[0].event === event, "返回字段含 event 且与写入一致");

const byKw = await call(client, "get_shared_memories", { keyword: "长途旅行" });
assert(byKw.memories.some((m) => m.title === title), "keyword 模糊匹配 event 命中");

// ---------------------------------------------------------------------------
// 测试 3：daily_logs 状态流转
// ---------------------------------------------------------------------------
console.log("\n[测试3] daily_logs 状态流转");

// 3a) 写入 pending
const log = await call(client, "save_daily_log", { log_date: day(10), events: "测试流转", topics: "x" });
const logId = log.id;
assert(!!logId, "save_daily_log 写入 pending 日志");

// 3b) 领取 -> processing, retry_count=1
const c1 = await call(client, "claim_daily_log", { id: logId });
assert(c1.claimed === true && c1.log.processing_status === "processing", "领取成功 -> processing");
assert(c1.log.retry_count === 1, "retry_count 自增为 1");

// 3c) 并发防重：再次领取应失败
const c2 = await call(client, "claim_daily_log", { id: logId });
assert(c2.claimed === false, "并发重复领取被拒绝（claimed=false，防重复消费）");

// 3d) 标记成功 -> processed, processed_at 写入
const mp = await call(client, "mark_log_processed", { id: logId, extract_task_id: "task_demo" });
assert(mp.processing_status === "processed", "标记成功 -> processed");
assert(!!mp.processed_at, "processed_at 已写入");

// 3e) 失败路径 + retry 阈值（retry_count 达 3 -> failed，且不可再领取）
const log2 = await call(client, "save_daily_log", { log_date: day(11), events: "重试测试", topics: "y" });
const id2 = log2.id;
await call(client, "claim_daily_log", { id: id2 });
await call(client, "mark_log_failed", { id: id2, error_reason: "err1" }); // retry=1 -> pending
await call(client, "claim_daily_log", { id: id2 });
await call(client, "mark_log_failed", { id: id2, error_reason: "err2" }); // retry=2 -> pending
await call(client, "claim_daily_log", { id: id2 });
const f3 = await call(client, "mark_log_failed", { id: id2, error_reason: "err3" }); // retry=3 -> failed
assert(f3.processing_status === "failed", "retry_count>=3 -> failed");
const c3 = await call(client, "claim_daily_log", { id: id2 });
assert(c3.claimed === false, "failed 日志不可再领取");
const un = await call(client, "get_unprocessed_logs", { include_failed: true });
assert(un.logs.some((l) => l.id === id2 && l.processing_status === "failed"), "failed 日志可被 get_unprocessed_logs 拉取");

// 3f) 超时恢复函数可调用（返回数字）
const rec = await call(client, "recover_stuck_logs", { timeout_minutes: 30 });
assert(typeof rec.recovered_count === "number", "recover_stuck_logs 返回 recovered_count 数字");

// 3g) 历史修复函数可调用（返回数字）
const recon = await call(client, "reconcile_log_statuses", {});
assert(typeof recon.reconciled_count === "number", "reconcile_log_statuses 返回 reconciled_count 数字");

// ---------------------------------------------------------------------------
// 测试 4：extraction task 查询 + 结果幂等
// ---------------------------------------------------------------------------
console.log("\n[测试4] extraction task 查询 + 结果幂等");
const task = await call(client, "record_extraction_task", { task_id: "t_v11", log_ids: [id2] });
assert(task.success, "record_extraction_task 创建任务");

const tasks = await call(client, "get_extraction_tasks", { task_id: "t_v11" });
assert(tasks.tasks.length === 1 && tasks.tasks[0].task_id === "t_v11", "按 task_id 查询命中");
assert(Array.isArray(tasks.tasks[0].log_ids), "log_ids 以数组返回");
assert(tasks.tasks[0].status === "pending", "新任务 status=pending");

const byStatus = await call(client, "get_extraction_tasks", { status: "pending" });
assert(byStatus.tasks.some((t) => t.task_id === "t_v11"), "按 status 过滤命中");

// 结果幂等：同一 (log_id, task_id) 写入两次，第二次覆盖而非新增
const r1 = await call(client, "record_extraction_result", { task_id: "t_v11", log_id: id2, memory_id: "mem_a" });
assert(r1.success && r1.result.memory_id === "mem_a", "首次写入提炼结果");
const r2 = await call(client, "record_extraction_result", { task_id: "t_v11", log_id: id2, memory_id: "mem_b" });
assert(r2.success && r2.result.memory_id === "mem_b", "重复写入（幂等）返回最新 memory_id=mem_b");
// 若非先删后插，会残留 mem_a；唯一约束 + DELETE..INSERT 保证仅 1 条（可在 Supabase 控制台验证）

console.log("\n🎉 V1.1 生命周期测试全部通过！");
await client.close();
process.exit(0);
