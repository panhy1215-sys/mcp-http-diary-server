#!/usr/bin/env node
// @ts-nocheck - MCP SDK 泛型类型推断过深，运行时 Zod 校验仍然有效

import "dotenv/config";
import express from "express";
import cors from "cors";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const CORS_ORIGIN = process.env.CORS_ORIGIN || true;

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";

if (!SUPABASE_URL) {
  console.error("❌ 缺少 SUPABASE_URL");
  process.exit(1);
}
if (!SUPABASE_KEY) {
  console.error("❌ 缺少 SUPABASE_KEY");
  process.exit(1);
}

// 记忆归属用户（保持 test_couple 以兼容历史测试数据）
const USER_ID = process.env.USER_ID || "test_couple";

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false },
});

// ---------------------------------------------------------------------------
// 常量与校验 Schema
// ---------------------------------------------------------------------------

const MEMORY_CATEGORIES = [
  "user_profile",
  "preference",
  "personality",
  "goal",
  "skill",
  "relationship",
  "emotional_pattern",
  "conversation_style",
];

const MemoryCategoryEnum = z.enum(MEMORY_CATEGORIES);

// 长期记忆分类的中文说明，便于日志与提示
const CATEGORY_LABELS = {
  user_profile: "用户信息",
  preference: "用户偏好",
  personality: "人格特点",
  goal: "长期目标",
  skill: "技能能力",
  relationship: "关系模式",
  emotional_pattern: "情绪模式",
  conversation_style: "聊天习惯",
};

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function logTool(name, ok, detail) {
  const tag = ok ? "✅" : "❌";
  console.log(`[${name}] ${tag} ${detail || ""}`.trim());
}

// 统一处理 Supabase 错误，输出友好信息
function formatSupabaseError(error) {
  if (!error) return "未知数据库错误";
  return error.message || JSON.stringify(error);
}

// ---------------------------------------------------------------------------
// 兼容保留：write_diary / get_diaries
// ---------------------------------------------------------------------------

const WriteDiarySchema = z.object({
  content: z.string().min(1),
  mood: z.string().optional().default("未记录"),
});

const GetDiarySchema = z.object({
  limit: z.number().int().min(1).max(100).optional().default(10),
});

const SCHEMA_CACHE_ERROR = /schema cache|PGRST204/i;
const MISSING_COLUMN = /42703|does not exist/i;

async function writeDiary(args) {
  const data = WriteDiarySchema.parse(args);
  const { error } = await supabase
    .from("diaries")
    .insert({ user_id: USER_ID, content: data.content, mood: data.mood });

  if (error) {
    logTool("write_diary", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("write_diary", true, "日记保存成功");
  return { success: true, message: "日记保存成功" };
}

async function getDiaries(args) {
  const data = GetDiarySchema.parse(args);
  const { data: diaries, error } = await supabase
    .from("diaries")
    .select("*")
    .eq("user_id", USER_ID)
    .order("created_at", { ascending: false })
    .limit(data.limit);

  if (error) {
    logTool("get_diaries", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  return { success: true, diaries: diaries || [] };
}

// ---------------------------------------------------------------------------
// 新增：save_memory —— 保存长期记忆
// ---------------------------------------------------------------------------

const SaveMemorySchema = z.object({
  category: MemoryCategoryEnum,
  content: z.string().min(1),
  importance: z.number().int().min(1).max(5).optional().default(3),
  confidence: z.number().min(0).max(1).optional().default(0.8),
  source: z.string().optional().default("conversation"),
});

async function saveMemory(args) {
  const data = SaveMemorySchema.parse(args);
  const payload = {
    user_id: USER_ID,
    category: data.category,
    content: data.content,
    importance: data.importance,
    confidence: data.confidence,
    source: data.source,
  };

  const { data: inserted, error } = await supabase
    .from("companion_memories")
    .insert(payload)
    .select()
    .single();

  if (error) {
    logTool("save_memory", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool(
    "save_memory",
    true,
    `分类=${data.category}(${CATEGORY_LABELS[data.category]}) id=${inserted.id}`
  );
  return {
    success: true,
    message: "长期记忆已保存",
    id: inserted.id,
    category: data.category,
  };
}

// ---------------------------------------------------------------------------
// 新增：recall_memory —— 读取历史记忆
// ---------------------------------------------------------------------------

const RecallMemorySchema = z.object({
  category: MemoryCategoryEnum.optional(),
  keyword: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional().default(20),
});

async function recallMemory(args) {
  const data = RecallMemorySchema.parse(args);

  let query = supabase
    .from("companion_memories")
    .select("*")
    .eq("user_id", USER_ID)
    .order("created_at", { ascending: false })
    .limit(data.limit);

  if (data.category) {
    query = query.eq("category", data.category);
  }
  if (data.keyword && data.keyword.trim()) {
    query = query.ilike("content", `%${data.keyword.trim()}%`);
  }

  const { data: memories, error } = await query;
  if (error) {
    logTool("recall_memory", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("recall_memory", true, `召回 ${memories?.length || 0} 条`);
  return { success: true, memories: memories || [] };
}

// ---------------------------------------------------------------------------
// 新增：save_daily_log —— 保存每日聊天总结
// ---------------------------------------------------------------------------

const SaveDailyLogSchema = z.object({
  log_date: z.string().optional(),
  events: z.string().optional().default(""),
  user_state: z.string().optional().default(""),
  mood_changes: z.string().optional().default(""),
  topics: z.string().optional().default(""),
  relationship_state: z.string().optional().default(""),
});

function buildDailySummary(d) {
  const parts = [];
  if (d.events) parts.push(`【重要事件】${d.events}`);
  if (d.user_state) parts.push(`【用户状态】${d.user_state}`);
  if (d.mood_changes) parts.push(`【情绪变化】${d.mood_changes}`);
  if (d.topics) parts.push(`【重要话题】${d.topics}`);
  if (d.relationship_state) parts.push(`【关系状态】${d.relationship_state}`);
  return parts.join("\n") || "（当日无记录）";
}

async function saveDailyLog(args) {
  const data = SaveDailyLogSchema.parse(args);
  const logDate = data.log_date || todayStr();
  const summary = buildDailySummary(data);

  const payload = {
    user_id: USER_ID,
    log_date: logDate,
    summary,
    events: data.events,
    user_state: data.user_state,
    mood_changes: data.mood_changes,
    topics: data.topics,
    relationship_state: data.relationship_state,
  };

  const { data: inserted, error } = await supabase
    .from("companion_daily_logs")
    .upsert(payload, { onConflict: "user_id,log_date" })
    .select()
    .single();

  if (error) {
    logTool("save_daily_log", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("save_daily_log", true, `日期=${logDate} id=${inserted.id}`);
  return { success: true, message: "每日总结已保存", id: inserted.id, log_date: logDate };
}

// ---------------------------------------------------------------------------
// 新增：save_shared_memory —— 保存共同经历
// ---------------------------------------------------------------------------

const SaveSharedMemorySchema = z.object({
  title: z.string().min(1),
  event: z.string().min(1),
  importance: z.number().int().min(1).max(5).optional().default(3),
});

async function saveSharedMemory(args) {
  const data = SaveSharedMemorySchema.parse(args);
  const payload = {
    user_id: USER_ID,
    title: data.title,
    event: data.event,
    importance: data.importance,
  };

  const { data: inserted, error } = await supabase
    .from("shared_memories")
    .insert(payload)
    .select()
    .single();

  if (error) {
    logTool("save_shared_memory", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("save_shared_memory", true, `标题=${data.title} id=${inserted.id}`);
  return { success: true, message: "共同经历已保存", id: inserted.id, title: data.title };
}

// ---------------------------------------------------------------------------
// 新增：update_memory —— 更新已有长期记忆（避免重复累积）
// ---------------------------------------------------------------------------

const UpdateMemorySchema = z.object({
  id: z.string().min(1),
  category: MemoryCategoryEnum.optional(),
  content: z.string().min(1).optional(),
  importance: z.number().int().min(1).max(5).optional(),
  confidence: z.number().min(0).max(1).optional(),
  source: z.string().optional(),
});

async function updateMemory(args) {
  const data = UpdateMemorySchema.parse(args);

  const patch = {};
  if (data.category !== undefined) patch.category = data.category;
  if (data.content !== undefined) patch.content = data.content;
  if (data.importance !== undefined) patch.importance = data.importance;
  if (data.confidence !== undefined) patch.confidence = data.confidence;
  if (data.source !== undefined) patch.source = data.source;

  if (Object.keys(patch).length === 0) {
    throw new Error("未提供任何要更新的字段");
  }

  const { data: updated, error } = await supabase
    .from("companion_memories")
    .update(patch)
    .eq("id", data.id)
    .eq("user_id", USER_ID)
    .select()
    .single();

  if (error) {
    logTool("update_memory", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("update_memory", true, `id=${data.id} 字段=${Object.keys(patch).join(",")}`);
  return { success: true, message: "记忆已更新", id: updated.id, updated: patch };
}

// ---------------------------------------------------------------------------
// MCP Server 注册
// ---------------------------------------------------------------------------

function createMcpServer() {
  const server = new McpServer({
    name: "companion-memory-mcp",
    version: "2.0.0",
  });

  // 兼容保留
  server.registerTool(
    "write_diary",
    {
      description: "保存一篇日志到双人日志本（兼容旧接口）",
      inputSchema: { content: z.string().min(1), mood: z.string().optional() },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await writeDiary(args), null, 2) }],
    })
  );

  server.registerTool(
    "get_diaries",
    {
      description: "获取最近的日志列表（兼容旧接口）",
      inputSchema: { limit: z.number().optional() },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await getDiaries(args), null, 2) }],
    })
  );

  // 新增：长期记忆
  server.registerTool(
    "save_memory",
    {
      description:
        "保存一条长期记忆（用户信息/偏好/人格/目标/技能/关系/情绪模式/聊天习惯）。",
      inputSchema: {
        category: MemoryCategoryEnum,
        content: z.string().min(1),
        importance: z.number().int().min(1).max(5).optional(),
        confidence: z.number().min(0).max(1).optional(),
        source: z.string().optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await saveMemory(args), null, 2) }],
    })
  );

  server.registerTool(
    "recall_memory",
    {
      description:
        "读取历史长期记忆，支持按分类(category)、关键词(keyword)过滤与数量限制(limit)。用于回复前获取用户信息。",
      inputSchema: {
        category: MemoryCategoryEnum.optional(),
        keyword: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await recallMemory(args), null, 2) }],
    })
  );

  server.registerTool(
    "save_daily_log",
    {
      description:
        "保存每日聊天总结：当天重要事件(events)、用户状态(user_state)、情绪变化(mood_changes)、重要话题(topics)、关系状态(relationship_state)。",
      inputSchema: {
        log_date: z.string().optional(),
        events: z.string().optional(),
        user_state: z.string().optional(),
        mood_changes: z.string().optional(),
        topics: z.string().optional(),
        relationship_state: z.string().optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await saveDailyLog(args), null, 2) }],
    })
  );

  server.registerTool(
    "save_shared_memory",
    {
      description: "保存一段共同经历（如重要事件、特殊对话、用户人生节点）。event 为经历的核心内容/描述，必填。",
      inputSchema: {
        title: z.string().min(1),
        event: z.string().min(1),
        importance: z.number().int().min(1).max(5).optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await saveSharedMemory(args), null, 2) }],
    })
  );

  server.registerTool(
    "update_memory",
    {
      description:
        "更新一条已有长期记忆（按 id 定位），用于修正过期记忆，避免重复累积。",
      inputSchema: {
        id: z.string().min(1),
        category: MemoryCategoryEnum.optional(),
        content: z.string().min(1).optional(),
        importance: z.number().int().min(1).max(5).optional(),
        confidence: z.number().min(0).max(1).optional(),
        source: z.string().optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await updateMemory(args), null, 2) }],
    })
  );

  return server;
}

// ---------------------------------------------------------------------------
// Express 服务
// ---------------------------------------------------------------------------

const app = express();
app.use(cors({ origin: CORS_ORIGIN }));
app.use(express.json());

app.get("/", (_req, res) => {
  res.json({ status: "ok", server: "companion-memory-mcp", version: "2.0.0" });
});

app.get("/health", async (_req, res) => {
  const { error } = await supabase.from("companion_memories").select("id").limit(1);
  res.json({
    status: error ? "degraded" : "ok",
    database: error ? "error" : "ok",
    error: error?.message,
  });
});

app.post("/mcp", async (req, res) => {
  const server = createMcpServer();
  try {
    console.log("[MCP] 请求:", req.method, req.body?.method || "");

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);

    res.on("close", () => {
      transport.close();
      server.close();
    });
  } catch (e) {
    console.error("[MCP] 处理错误:", e);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error: " + (e?.message || e) },
        id: null,
      });
    }
    server.close();
  }
});

// 兼容：根路径也接受 MCP 请求
app.post("/", async (req, res) => {
  if (req.body && req.body.jsonrpc) {
    return app._router.handle({ ...req, url: "/mcp", originalUrl: "/mcp" }, res);
  }
  res.status(400).json({ error: "Unsupported" });
});

app.listen(PORT, HOST, () => {
  console.log(`
💞 虚拟恋人 AI 长期记忆 MCP Server

地址:
http://${HOST}:${PORT}

MCP:
http://${HOST}:${PORT}/mcp

状态:
running
`);
});
