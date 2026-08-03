#!/usr/bin/env node
// 通过 MCP Streamable HTTP 客户端走真实链路测试新增工具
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

await waitForServer();

const transport = new StreamableHTTPClientTransport(new URL(BASE));
const client = new Client({ name: "self-test", version: "1.0.0" });

await client.connect(transport);
console.log("✅ MCP 连接成功:", BASE);

// 1) tools/list
const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
console.log("\n[tools/list] 当前工具:", names.join(", "));
const expected = [
  "recall_memory",
  "save_daily_log",
  "save_memory",
  "save_shared_memory",
  "update_memory",
];
// 已下线的日记类工具，必须不存在
const removed = ["write_diary", "get_diaries"];
for (const e of expected) {
  assert(names.includes(e), `工具存在: ${e}`);
}
for (const r of removed) {
  assert(!names.includes(r), `工具已下线: ${r}`);
}

// 2) save_memory
console.log("\n[save_memory]");
let r = await client.callTool({
  name: "save_memory",
  arguments: {
    category: "preference",
    content: "用户现在喜欢狗（之前喜欢猫）",
    importance: 4,
    confidence: 0.9,
    source: "user_stated",
  },
});
let mem = JSON.parse(r.content[0].text);
assert(mem.success === true, "save_memory 返回 success");
assert(typeof mem.id === "string" && mem.id.length > 0, "save_memory 返回 id(uuid): " + mem.id);
const memoryId = mem.id;

// 3) recall_memory (category)
console.log("\n[recall_memory] by category=preference");
r = await client.callTool({
  name: "recall_memory",
  arguments: { category: "preference", limit: 10 },
});
let rec = JSON.parse(r.content[0].text);
assert(rec.success === true, "recall_memory 返回 success");
assert(rec.memories.some((m) => m.id === memoryId), "召回到刚写入的记忆 id=" + memoryId);

// 4) recall_memory (keyword)
console.log("\n[recall_memory] by keyword=狗");
r = await client.callTool({ name: "recall_memory", arguments: { keyword: "狗" } });
rec = JSON.parse(r.content[0].text);
assert(rec.memories.length > 0, "关键词召回命中 " + rec.memories.length + " 条");

// 5) update_memory
console.log("\n[update_memory]");
r = await client.callTool({
  name: "update_memory",
  arguments: { id: memoryId, content: "用户现在喜欢狗（已确认）", importance: 5 },
});
let upd = JSON.parse(r.content[0].text);
assert(upd.success === true, "update_memory 返回 success");

// 6) save_daily_log
console.log("\n[save_daily_log]");
r = await client.callTool({
  name: "save_daily_log",
  arguments: {
    events: "今天一起看了电影",
    user_state: "状态轻松愉快",
    mood_changes: "从疲惫转为开心",
    topics: "周末计划、喜欢的电影类型",
    relationship_state: "更亲密了",
  },
});
let dl = JSON.parse(r.content[0].text);
assert(dl.success === true, "save_daily_log 返回 success, id=" + dl.id);

// 7) save_shared_memory
console.log("\n[save_shared_memory]");
r = await client.callTool({
  name: "save_shared_memory",
  arguments: { title: "第一次一起旅行", event: "去了海边，度过了一个放松的周末", importance: 5 },
});
let sm = JSON.parse(r.content[0].text);
assert(sm.success === true, "save_shared_memory 返回 success, id=" + sm.id);

console.log("\n🎉 全部测试通过！");
await client.close();
process.exit(0);
