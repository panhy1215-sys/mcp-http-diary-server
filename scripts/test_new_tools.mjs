#!/usr/bin/env node
// 18 工具全覆盖测试 —— 通过 MCP Streamable HTTP 客户端走真实链路
//
// 前置条件：
//   1. Supabase 已执行 migration 005 / 006 / 007
//   2. MCP Server 已配置 SUPABASE_SERVICE_ROLE_KEY（否则 record_extraction_result 会 RLS 失败）
//   3. npm run dev 已启动（默认 localhost:3000）
//
// 测试流程按状态机正确顺序执行：
//   save_memory → recall → get_by_key → update
//   save_daily_log → get_unprocessed → claim → mark_processed
//   save_daily_log(2) → claim → mark_failed → update_log_status
//   recover_stuck → reconcile → delete_logs
//   record_extraction_task → get_extraction_tasks → record_extraction_result
//   save_shared_memory → get_shared_memories

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const BASE = `http://${process.env.HOST || "localhost"}:${process.env.PORT || 3000}/mcp`;
const HEALTH = `http://${process.env.HOST || "localhost"}:${process.env.PORT || 3000}/health`;

async function waitForServer() {
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(HEALTH);
      if (res.ok) {
        console.log("✅ 服务已就绪");
        return;
      }
    } catch {
      // 还没起来，继续等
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

function dateOffset(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

// 辅助：调用工具并解析 JSON
async function call(client, name, args) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text;
  if (!text) throw new Error(`${name} 返回空 content`);
  return JSON.parse(text);
}

// 辅助：调用工具，期望 success=true
async function callOk(client, name, args, label) {
  console.log(`\n[${name}]${label ? " " + label : ""}`);
  const data = await call(client, name, args);
  if (data.success !== true) {
    console.error("  返回:", JSON.stringify(data).slice(0, 300));
    throw new Error(`${name} 未返回 success: ${data.message || data.error || JSON.stringify(data).slice(0, 200)}`);
  }
  return data;
}

// ============================================================
// 测试开始
// ============================================================

await waitForServer();

const transport = new StreamableHTTPClientTransport(new URL(BASE));
const client = new Client({ name: "self-test", version: "1.0.0" });
await client.connect(transport);
console.log("✅ MCP 连接成功:", BASE);

// 保留传入的 passed/failed 计数
const passed = [];

function track(name) {
  passed.push(name);
  console.log(`  ✅ ${name} 通过`);
}

// ----------------------------------------------------------
// 1. tools/list — 验证 18 工具 + 2 下线
// ----------------------------------------------------------
console.log("\n══════ 1. tools/list ══════");
const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
console.log("当前工具:", names.join(", "));

const expected18 = [
  "claim_daily_log", "delete_logs", "get_extraction_tasks",
  "get_memory_by_key", "get_shared_memories", "get_unprocessed_logs",
  "mark_log_failed", "mark_log_processed", "recall_memory",
  "reconcile_log_statuses", "record_extraction_result",
  "record_extraction_task", "recover_stuck_logs", "save_daily_log",
  "save_memory", "save_shared_memory", "update_log_status", "update_memory",
];
const removed = ["write_diary", "get_diaries"];

for (const e of expected18) assert(names.includes(e), `工具存在: ${e}`);
for (const r of removed) assert(!names.includes(r), `工具已下线: ${r}`);
console.log(`工具总数: ${names.length} (期望 18)`);
assert(names.length === 18, "工具总数 = 18");
track("tools/list");

// ----------------------------------------------------------
// 2. save_memory
// ----------------------------------------------------------
console.log("\n══════ 2. save_memory ══════");
const mem = await callOk(client, "save_memory", {
  category: "preference",
  content: "测试记忆：用户喜欢狗（V1.2 全量测试）",
  importance: 4,
  confidence: 0.9,
  source: "user_stated",
  memory_key: "preference.test_v12",
});
assert(typeof mem.id === "string" && mem.id.length > 0, "返回 id: " + mem.id);
const memoryId = mem.id;
track("save_memory");

// ----------------------------------------------------------
// 3. recall_memory
// ----------------------------------------------------------
console.log("\n══════ 3. recall_memory ══════");
const rec = await callOk(client, "recall_memory", { category: "preference", limit: 10 });
assert(rec.memories.some((m) => m.id === memoryId), "召回到刚写入的记忆");
track("recall_memory");

// ----------------------------------------------------------
// 4. get_memory_by_key
// ----------------------------------------------------------
console.log("\n══════ 4. get_memory_by_key ══════");
const gmk = await callOk(client, "get_memory_by_key", { memory_key: "preference.test_v12" });
assert(gmk.found === true, "按 key 找到记忆");
track("get_memory_by_key");

// ----------------------------------------------------------
// 5. update_memory
// ----------------------------------------------------------
console.log("\n══════ 5. update_memory ══════");
const upd = await callOk(client, "update_memory", {
  id: memoryId,
  content: "测试记忆：用户喜欢狗（已确认更新）",
  importance: 5,
});
track("update_memory");

// ----------------------------------------------------------
// 6. save_daily_log — 创建两条日志用于状态机测试
// ----------------------------------------------------------
console.log("\n══════ 6. save_daily_log ══════");
const dl1 = await callOk(client, "save_daily_log", {
  log_date: dateOffset(1),
  events: "测试日志1：一起看了电影",
  topics: "状态机测试-pending→processing→processed",
  mood: 1,
});
const logId1 = dl1.id;
track("save_daily_log");

const dl2 = await callOk(client, "save_daily_log", {
  log_date: dateOffset(2),
  events: "测试日志2：一起吃了火锅",
  topics: "状态机测试-pending→processing→failed",
  mood: 2,
}, "(第二条)");
const logId2 = dl2.id;

// ----------------------------------------------------------
// 7. get_unprocessed_logs
// ----------------------------------------------------------
console.log("\n══════ 7. get_unprocessed_logs ══════");
const unproc = await callOk(client, "get_unprocessed_logs", { limit: 50 });
const found1 = unproc.logs.some((l) => l.id === logId1);
const found2 = unproc.logs.some((l) => l.id === logId2);
assert(found1 || found2, "待处理日志中包含刚创建的日志");
track("get_unprocessed_logs");

// ----------------------------------------------------------
// 8. claim_daily_log — logId1: pending → processing
// ----------------------------------------------------------
console.log("\n══════ 8. claim_daily_log ══════");
const claim1 = await call(client, "claim_daily_log", { id: logId1 });
assert(claim1.success === true, "claim 返回 success");
if (!claim1.claimed) {
  // 可能日志已被之前的测试 claim 了，重新 save 一条
  console.log("  日志已被领取，创建新日志重试...");
  const dl1b = await callOk(client, "save_daily_log", {
    log_date: dateOffset(3),
    events: "测试日志1b：重新创建",
    mood: 0,
  }, "(重试)");
  const claim1b = await call(client, "claim_daily_log", { id: dl1b.id });
  assert(claim1b.success === true && claim1b.claimed === true, "claim 新日志成功");
  // 用新 id 继续
  logId1 = dl1b.id;
}
track("claim_daily_log");

// ----------------------------------------------------------
// 9. mark_log_processed — logId1: processing → processed
// ----------------------------------------------------------
console.log("\n══════ 9. mark_log_processed ══════");
const mlp = await callOk(client, "mark_log_processed", {
  id: logId1,
  extract_task_id: "test_task_001",
});
assert(mlp.processing_status === "processed", "状态变为 processed");
track("mark_log_processed");

// ----------------------------------------------------------
// 10. claim_daily_log + mark_log_failed — logId2: pending → processing → failed/pending
// ----------------------------------------------------------
console.log("\n══════ 10. mark_log_failed ══════");
// 先 claim logId2
let claim2 = await call(client, "claim_daily_log", { id: logId2 });
if (!claim2.claimed) {
  console.log("  日志已被领取，创建新日志重试...");
  const dl2b = await callOk(client, "save_daily_log", {
    log_date: dateOffset(4),
    events: "测试日志2b：重新创建",
    mood: 0,
  }, "(重试)");
  claim2 = await call(client, "claim_daily_log", { id: dl2b.id });
  assert(claim2.success === true && claim2.claimed === true, "claim 新日志成功");
}
// mark_log_failed
const mlf = await callOk(client, "mark_log_failed", {
  id: claim2.claimed ? (claim2.log?.id || logId2) : logId2,
  error_reason: "测试失败原因",
});
track("mark_log_failed");

// ----------------------------------------------------------
// 11. update_log_status
// ----------------------------------------------------------
console.log("\n══════ 11. update_log_status ══════");
// 把 logId2 设为 failed（如果 mark_log_failed 回滚为 pending 了）
const targetId = claim2.log?.id || logId2;
const uls = await callOk(client, "update_log_status", {
  id: targetId,
  processing_status: "failed",
  error_reason: "update_log_status 测试",
});
track("update_log_status");

// ----------------------------------------------------------
// 12. recover_stuck_logs
// ----------------------------------------------------------
console.log("\n══════ 12. recover_stuck_logs ══════");
const rsl = await callOk(client, "recover_stuck_logs", { timeout_minutes: 30 });
assert(typeof rsl.recovered_count === "number", "返回 recovered_count: " + rsl.recovered_count);
track("recover_stuck_logs");

// ----------------------------------------------------------
// 13. reconcile_log_statuses
// ----------------------------------------------------------
console.log("\n══════ 13. reconcile_log_statuses ══════");
const rls = await callOk(client, "reconcile_log_statuses", {});
assert(typeof rls.reconciled_count === "number", "返回 reconciled_count: " + rls.reconciled_count);
track("reconcile_log_statuses");

// ----------------------------------------------------------
// 14. delete_logs
// ----------------------------------------------------------
console.log("\n══════ 14. delete_logs ══════");
const dl = await callOk(client, "delete_logs", { retention_days: 365 });
assert(typeof dl.deleted_count === "number", "返回 deleted_count: " + dl.deleted_count);
track("delete_logs");

// ----------------------------------------------------------
// 15. record_extraction_task
// ----------------------------------------------------------
console.log("\n══════ 15. record_extraction_task ══════");
const ret = await callOk(client, "record_extraction_task", {
  task_id: "test_task_v12_" + Date.now(),
  log_ids: [logId1],
  status: "success",
});
const taskId = ret.id;
track("record_extraction_task");

// ----------------------------------------------------------
// 16. get_extraction_tasks
// ----------------------------------------------------------
console.log("\n══════ 16. get_extraction_tasks ══════");
const get_tasks = await callOk(client, "get_extraction_tasks", { limit: 10 });
assert(get_tasks.tasks.some((t) => t.task_id?.includes("test_task_v12")), "找到刚创建的任务");
track("get_extraction_tasks");

// ----------------------------------------------------------
// 17. record_extraction_result — 需要 service_role key
// ----------------------------------------------------------
console.log("\n══════ 17. record_extraction_result ══════");
try {
  const rer = await callOk(client, "record_extraction_result", {
    task_id: "test_task_v12_" + Date.now(),
    log_id: logId1,
    memory_id: memoryId,
  });
  track("record_extraction_result");
} catch (e) {
  if (e.message?.includes("row-level security") || e.message?.includes("42501")) {
    console.error("  ❌ RLS 阻止写入！请在 .env 配置 SUPABASE_SERVICE_ROLE_KEY");
    console.error("     MCP Server 需使用 service_role key 才能写入 memory_extraction_results");
    throw e;
  }
  throw e;
}

// ----------------------------------------------------------
// 18. save_shared_memory
// ----------------------------------------------------------
console.log("\n══════ 18. save_shared_memory ══════");
const ssm = await callOk(client, "save_shared_memory", {
  title: "V1.2全量测试共同经历",
  event: "一起完成了18工具全覆盖测试",
  importance: 3,
});
track("save_shared_memory");

// ----------------------------------------------------------
// 19. get_shared_memories
// ----------------------------------------------------------
console.log("\n══════ 19. get_shared_memories ══════");
const gsm = await callOk(client, "get_shared_memories", { keyword: "全量测试", limit: 10 });
assert(gsm.memories.some((m) => m.title === "V1.2全量测试共同经历"), "找到刚保存的共同经历");
track("get_shared_memories");

// ============================================================
// 汇总
// ============================================================
console.log("\n" + "═".repeat(60));
console.log(`🎉 全部 ${passed.length} 个工具测试通过！`);
console.log("═".repeat(60));
passed.forEach((n, i) => console.log(`  ${String(i + 1).padStart(2)}. ✅ ${n}`));
console.log("═".repeat(60));

await client.close();
process.exit(0);
