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

// 自动化维护相关环境变量
const LOG_RETENTION_DAYS = Number(process.env.LOG_RETENTION_DAYS || 14); // 提炼成功后保留天数
const MAX_CONTENT_LEN = 4000; // companion_memories.content 长度上限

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

// category -> memory_key 命名空间映射（方案强制，禁止自由创建）
const CATEGORY_NAMESPACE = {
  user_profile: "profile",
  preference: "preference",
  personality: "personality",
  goal: "goal",
  skill: "skill",
  relationship: "relationship",
  emotional_pattern: "emotional_pattern",
  conversation_style: "conversation_style",
};

// 日志处理状态（四态）：pending -> processing -> processed，异常 processing -> pending/failed
const PROCESSING_STATUSES = ["pending", "processing", "processed", "failed"];
const ProcessingStatusEnum = z.enum(PROCESSING_STATUSES);

// 提炼任务状态（四态）
const EXTRACTION_STATUSES = ["pending", "running", "success", "failed"];
const ExtractionStatusEnum = z.enum(EXTRACTION_STATUSES);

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

// 由 category 推导 memory_key 命名空间
function namespaceOf(category) {
  return CATEGORY_NAMESPACE[category] || category;
}

// 校验 / 生成 memory_key：
// - 未提供时自动生成唯一 key（向后兼容旧调用）
// - 提供时必须符合 `<namespace>.<topic>` 且命名空间匹配 category
function resolveMemoryKey(category, memoryKey) {
  if (!memoryKey) {
    const suffix = Math.random().toString(36).slice(2, 10);
    return `${namespaceOf(category)}.auto_${suffix}`;
  }
  const ns = namespaceOf(category);
  const [keyNs, topic] = memoryKey.split(".", 2);
  if (keyNs !== ns) {
    throw new Error(`memory_key 命名空间必须是 "${ns}"（来自 category=${category}），收到 "${keyNs}"。`);
  }
  if (!topic || !/^[a-zA-Z0-9_]+$/.test(topic)) {
    throw new Error(`memory_key 格式应为 "${ns}.<topic>"，topic 仅含字母/数字/下划线。`);
  }
  return memoryKey;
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
// 新增：save_memory —— 保存长期记忆（支持 memory_key 幂等定位）
// ---------------------------------------------------------------------------

const SaveMemorySchema = z.object({
  category: MemoryCategoryEnum,
  content: z.string().min(1).max(MAX_CONTENT_LEN),
  importance: z.number().int().min(1).max(5).optional().default(3),
  confidence: z.number().min(0).max(1).optional().default(0.8),
  source: z.string().optional().default("conversation"),
  memory_key: z.string().optional(),
});

async function saveMemory(args) {
  const data = SaveMemorySchema.parse(args);
  const memoryKey = resolveMemoryKey(data.category, data.memory_key);
  const payload = {
    user_id: USER_ID,
    category: data.category,
    content: data.content,
    importance: data.importance,
    confidence: data.confidence,
    source: data.source,
    memory_key: memoryKey,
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
    `分类=${data.category}(${CATEGORY_LABELS[data.category]}) key=${memoryKey} id=${inserted.id}`
  );
  return {
    success: true,
    message: "长期记忆已保存",
    id: inserted.id,
    category: data.category,
    memory_key: memoryKey,
  };
}

// ---------------------------------------------------------------------------
// 新增：get_memory_by_key —— 按 user_id + memory_key 查询已有记忆
// ---------------------------------------------------------------------------

const GetMemoryByKeySchema = z.object({
  memory_key: z.string().min(1),
  user_id: z.string().optional(),
});

async function getMemoryByKey(args) {
  const data = GetMemoryByKeySchema.parse(args);
  const uid = data.user_id || USER_ID;

  const { data: mem, error } = await supabase
    .from("companion_memories")
    .select("*")
    .eq("user_id", uid)
    .eq("memory_key", data.memory_key)
    .maybeSingle();

  if (error) {
    logTool("get_memory_by_key", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("get_memory_by_key", true, `key=${data.memory_key} found=${!!mem}`);
  return { success: true, found: !!mem, memory: mem || null };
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
// 新增：save_daily_log —— 保存每日聊天总结（进入待提炼队列）
// ---------------------------------------------------------------------------

const SaveDailyLogSchema = z.object({
  log_date: z.string().optional(),
  events: z.string().optional().default(""),
  user_state: z.string().optional().default(""),
  mood_changes: z.string().optional().default(""),
  topics: z.string().optional().default(""),
  relationship_state: z.string().optional().default(""),
  mood: z.number().int().min(-2).max(2).optional(),
});

function buildDailySummary(d) {
  const parts = [];
  if (d.events) parts.push(`【重要事件】${d.events}`);
  if (d.user_state) parts.push(`【用户状态】${d.user_state}`);
  if (d.mood_changes) parts.push(`【情绪变化】${d.mood_changes}`);
  if (d.topics) parts.push(`【重要话题】${d.topics}`);
  if (d.relationship_state) parts.push(`【关系状态】${d.relationship_state}`);
  if (d.mood !== undefined && d.mood !== null) parts.push(`【心情】${d.mood}`);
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
    mood: data.mood ?? null,
  };

  // 同一天已存在 -> 仅更新结构化字段，保留 processing_status（不重新入队）
  const { data: existing } = await supabase
    .from("companion_daily_logs")
    .select("id")
    .eq("user_id", USER_ID)
    .eq("log_date", logDate)
    .maybeSingle();

  let result;
  if (existing) {
    const { data: updated, error } = await supabase
      .from("companion_daily_logs")
      .update(payload)
      .eq("id", existing.id)
      .select()
      .single();
    if (error) {
      logTool("save_daily_log", false, formatSupabaseError(error));
      throw new Error(formatSupabaseError(error));
    }
    result = updated;
    logTool("save_daily_log", true, `更新当日记录 id=${result.id}`);
  } else {
    const { data: inserted, error } = await supabase
      .from("companion_daily_logs")
      .insert({ ...payload, processing_status: "pending" })
      .select()
      .single();
    if (error) {
      logTool("save_daily_log", false, formatSupabaseError(error));
      throw new Error(formatSupabaseError(error));
    }
    result = inserted;
    logTool("save_daily_log", true, `新增待提炼日志 id=${result.id}`);
  }

  return { success: true, message: "每日总结已保存", id: result.id, log_date: logDate };
}

// ---------------------------------------------------------------------------
// 新增：save_shared_memory —— 保存共同经历（按 user_id,title 幂等 upsert）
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

  // upsert on (user_id, title)：工作流重复执行不会产生重复共同经历
  const { data: row, error } = await supabase
    .from("shared_memories")
    .upsert(payload, { onConflict: "user_id,title" })
    .select()
    .single();

  if (error) {
    logTool("save_shared_memory", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("save_shared_memory", true, `标题=${data.title} id=${row.id}`);
  return { success: true, message: "共同经历已保存", id: row.id, title: data.title };
}

// ---------------------------------------------------------------------------
// 升级：update_memory —— 支持 id 或 memory_key 定位（兼容旧调用）
// ---------------------------------------------------------------------------

const UpdateMemorySchema = z.object({
  id: z.string().min(1).optional(),
  memory_key: z.string().min(1).optional(),
  category: MemoryCategoryEnum.optional(),
  content: z.string().min(1).max(MAX_CONTENT_LEN).optional(),
  importance: z.number().int().min(1).max(5).optional(),
  confidence: z.number().min(0).max(1).optional(),
  source: z.string().optional(),
});

async function updateMemory(args) {
  const data = UpdateMemorySchema.parse(args);

  // 优先用 memory_key 定位（先 get_memory_by_key 取 id，再更新），兼容旧 id 方式
  let memoryId = data.id;
  if (!memoryId && data.memory_key) {
    const found = await getMemoryByKey({ memory_key: data.memory_key });
    if (!found.found) {
      throw new Error(`未找到 memory_key=${data.memory_key} 的记忆，无法更新`);
    }
    memoryId = found.memory.id;
  }
  if (!memoryId) {
    throw new Error("必须提供 id 或 memory_key 之一");
  }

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
    .eq("id", memoryId)
    .eq("user_id", USER_ID)
    .select()
    .single();

  if (error) {
    logTool("update_memory", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("update_memory", true, `id=${memoryId} 字段=${Object.keys(patch).join(",")}`);
  return { success: true, message: "记忆已更新", id: updated.id, updated: patch };
}

// ---------------------------------------------------------------------------
// 新增：get_unprocessed_logs —— 获取 pending / failed 状态日志
// ---------------------------------------------------------------------------

const GetUnprocessedLogsSchema = z.object({
  limit: z.number().int().min(1).max(200).optional().default(50),
  include_failed: z.boolean().optional().default(true),
});

async function getUnprocessedLogs(args) {
  const data = GetUnprocessedLogsSchema.parse(args);

  let query = supabase
    .from("companion_daily_logs")
    .select("*")
    .eq("user_id", USER_ID)
    .order("log_date", { ascending: true })
    .limit(data.limit);

  query = data.include_failed
    ? query.in("processing_status", ["pending", "failed"])
    : query.eq("processing_status", "pending");

  const { data: logs, error } = await query;
  if (error) {
    logTool("get_unprocessed_logs", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("get_unprocessed_logs", true, `返回 ${logs?.length || 0} 条`);
  return { success: true, logs: logs || [] };
}

// ---------------------------------------------------------------------------
// 新增：update_log_status —— 更新 processing_status 与 error_reason
// ---------------------------------------------------------------------------

const UpdateLogStatusSchema = z.object({
  id: z.string().min(1),
  processing_status: ProcessingStatusEnum,
  error_reason: z.string().optional(),
});

async function updateLogStatus(args) {
  const data = UpdateLogStatusSchema.parse(args);

  // 规则：存在 error_reason 时不允许标记为 processed（失败不能标记成功）
  if (data.processing_status === "processed" && data.error_reason && data.error_reason.trim()) {
    throw new Error("存在 error_reason 时不能将日志标记为 processed，请先修复或清除 error_reason");
  }

  const patch = { processing_status: data.processing_status };
  if (data.processing_status === "processed") {
    patch.error_reason = null; // 成功则清除失败原因
  } else if (data.error_reason !== undefined) {
    patch.error_reason = data.error_reason;
  }

  const { data: updated, error } = await supabase
    .from("companion_daily_logs")
    .update(patch)
    .eq("id", data.id)
    .eq("user_id", USER_ID)
    .select()
    .single();

  if (error) {
    logTool("update_log_status", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("update_log_status", true, `id=${data.id} -> ${data.processing_status}`);
  return { success: true, message: "日志状态已更新", id: updated.id, processing_status: updated.processing_status };
}

// ---------------------------------------------------------------------------
// 新增：delete_logs —— 删除超过保留周期的已处理日志
// ---------------------------------------------------------------------------

const DeleteLogsSchema = z.object({
  retention_days: z.number().int().min(1).optional().default(LOG_RETENTION_DAYS),
  older_than: z.string().optional(), // 覆盖截止日期 YYYY-MM-DD
});

async function deleteLogs(args) {
  const data = DeleteLogsSchema.parse(args);
  const cutoff =
    data.older_than ||
    new Date(Date.now() - data.retention_days * 86400000).toISOString().slice(0, 10);

  // 仅删除 processed 且 updated_at 早于 cutoff 的日志（失败日志保留以便重试）
  const { data: deleted, error } = await supabase
    .from("companion_daily_logs")
    .delete()
    .eq("user_id", USER_ID)
    .eq("processing_status", "processed")
    .lt("updated_at", cutoff + "T00:00:00Z")
    .select();

  if (error) {
    logTool("delete_logs", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("delete_logs", true, `删除 ${deleted?.length || 0} 条 (cutoff=${cutoff})`);
  return { success: true, deleted_count: deleted?.length || 0, cutoff };
}

// ---------------------------------------------------------------------------
// 新增：record_extraction_task —— 记录/更新一次提炼任务（不存 AI 全文）
// ---------------------------------------------------------------------------

const RecordExtractionTaskSchema = z.object({
  id: z.string().optional(),
  task_id: z.string().optional(),
  log_ids: z.array(z.string()).optional(),
  status: ExtractionStatusEnum.optional().default("pending"),
});

async function recordExtractionTask(args) {
  const data = RecordExtractionTaskSchema.parse(args);

  if (data.id) {
    const { data: updated, error } = await supabase
      .from("memory_extraction_logs")
      .update({ status: data.status, updated_at: new Date().toISOString() })
      .eq("id", data.id)
      .select()
      .single();
    if (error) {
      logTool("record_extraction_task", false, formatSupabaseError(error));
      throw new Error(formatSupabaseError(error));
    }
    logTool("record_extraction_task", true, `更新任务 id=${updated.id} -> ${updated.status}`);
    return { success: true, id: updated.id, status: updated.status };
  }

  const { data: inserted, error } = await supabase
    .from("memory_extraction_logs")
    .insert({
      user_id: USER_ID,
      task_id: data.task_id || null,
      log_ids: data.log_ids || [],
      status: data.status,
    })
    .select()
    .single();
  if (error) {
    logTool("record_extraction_task", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("record_extraction_task", true, `创建任务 id=${inserted.id} status=${inserted.status}`);
  return { success: true, id: inserted.id, status: inserted.status };
}

// ---------------------------------------------------------------------------
// V1.1：daily_logs 状态机（P0）
// ---------------------------------------------------------------------------

const ClaimDailyLogSchema = z.object({ id: z.string().min(1) });

async function claimDailyLog(args) {
  const data = ClaimDailyLogSchema.parse(args);
  // 原子条件更新：仅 pending 可被领取，并自增 retry_count（防并发重复消费）
  const { data: rows, error } = await supabase.rpc("claim_pending_daily_log", { p_id: data.id });
  if (error) {
    logTool("claim_daily_log", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  const claimed = Array.isArray(rows) && rows.length > 0;
  logTool("claim_daily_log", true, `id=${data.id} claimed=${claimed}`);
  return { success: true, claimed, log: claimed ? rows[0] : null };
}

const MarkLogProcessedSchema = z.object({
  id: z.string().min(1),
  extract_task_id: z.string().optional(),
});

async function markLogProcessed(args) {
  const data = MarkLogProcessedSchema.parse(args);
  const now = new Date().toISOString();
  const { data: updated, error } = await supabase
    .from("companion_daily_logs")
    .update({
      processing_status: "processed",
      retry_count: 0,
      processed_at: now,
      processing_started_at: null,
      extract_task_id: data.extract_task_id ?? null,
      error_reason: null,
      updated_at: now,
    })
    .eq("id", data.id)
    .eq("processing_status", "processing")
    .select()
    .single();
  if (error) {
    logTool("mark_log_processed", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("mark_log_processed", true, `id=${data.id} processed_at=${now}`);
  return {
    success: true,
    id: updated.id,
    processing_status: updated.processing_status,
    processed_at: updated.processed_at,
  };
}

const MarkLogFailedSchema = z.object({
  id: z.string().min(1),
  error_reason: z.string().optional(),
});

async function markLogFailed(args) {
  const data = MarkLogFailedSchema.parse(args);
  // 读取当前 retry_count 与状态，决定回滚 pending 还是标记 failed
  const { data: cur, error: e1 } = await supabase
    .from("companion_daily_logs")
    .select("retry_count, processing_status")
    .eq("id", data.id)
    .maybeSingle();
  if (e1) {
    logTool("mark_log_failed", false, formatSupabaseError(e1));
    throw new Error(formatSupabaseError(e1));
  }
  if (!cur || cur.processing_status !== "processing") {
    logTool("mark_log_failed", true, `跳过：当前状态=${cur?.processing_status}`);
    return { success: true, skipped: true, current_status: cur?.processing_status ?? null };
  }
  const now = new Date().toISOString();
  const giveUp = (cur.retry_count ?? 0) >= 3;
  const patch = {
    processing_status: giveUp ? "failed" : "pending",
    error_reason: data.error_reason ?? null,
    updated_at: now,
  };
  if (giveUp) patch.processing_started_at = null;
  const { data: updated, error } = await supabase
    .from("companion_daily_logs")
    .update(patch)
    .eq("id", data.id)
    .eq("processing_status", "processing")
    .select()
    .single();
  if (error) {
    logTool("mark_log_failed", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("mark_log_failed", true, `id=${data.id} -> ${updated.processing_status} (retry=${cur.retry_count})`);
  return {
    success: true,
    id: updated.id,
    processing_status: updated.processing_status,
    retry_count: cur.retry_count,
  };
}

const RecoverStuckLogsSchema = z.object({
  timeout_minutes: z.number().int().min(1).max(1440).optional().default(30),
});

async function recoverStuckLogs(args) {
  const data = RecoverStuckLogsSchema.parse(args);
  const { data: n, error } = await supabase.rpc("recover_stuck_daily_logs", {
    timeout_minutes: data.timeout_minutes,
  });
  if (error) {
    logTool("recover_stuck_logs", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("recover_stuck_logs", true, `恢复 ${n} 条（timeout=${data.timeout_minutes}min）`);
  return { success: true, recovered_count: n, timeout_minutes: data.timeout_minutes };
}

async function reconcileLogStatuses() {
  const { data: n, error } = await supabase.rpc("reconcile_daily_log_statuses");
  if (error) {
    logTool("reconcile_log_statuses", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("reconcile_log_statuses", true, `回滚 ${n} 条未验证的 processed 日志`);
  return { success: true, reconciled_count: n };
}

// ---------------------------------------------------------------------------
// V1.1：提炼结果写入（P1 幂等）+ 查询工具
// ---------------------------------------------------------------------------

const RecordExtractionResultSchema = z.object({
  task_id: z.string().min(1),
  log_id: z.string().min(1),
  memory_id: z.string().min(1),
  user_id: z.string().optional(),
});

async function recordExtractionResult(args) {
  const data = RecordExtractionResultSchema.parse(args);
  const uid = data.user_id || USER_ID;
  // 先清旧 (log_id, task_id) 结果，再插入 -> 同一组合仅一条（不删 memory 本身）
  const { data: rows, error } = await supabase.rpc("record_extraction_result", {
    p_user_id: uid,
    p_task_id: data.task_id,
    p_log_id: data.log_id,
    p_memory_id: data.memory_id,
  });
  if (error) {
    logTool("record_extraction_result", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("record_extraction_result", true, `task=${data.task_id} log=${data.log_id} memory=${data.memory_id}`);
  return { success: true, result: rows?.[0] ?? null };
}

const GetSharedMemoriesSchema = z.object({
  user_id: z.string().optional(),
  title: z.string().optional(),
  keyword: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional().default(20),
});

async function getSharedMemories(args) {
  const data = GetSharedMemoriesSchema.parse(args);
  const uid = data.user_id || USER_ID;
  let query = supabase
    .from("shared_memories")
    .select("*")
    .eq("user_id", uid)
    .order("created_at", { ascending: false })
    .limit(data.limit);
  if (data.title && data.title.trim()) {
    query = query.eq("title", data.title.trim()); // 标题精确查询
  } else if (data.keyword && data.keyword.trim()) {
    query = query.ilike("event", `%${data.keyword.trim()}%`); // 关键词模糊匹配事件内容
  }
  const { data: rows, error } = await query;
  if (error) {
    logTool("get_shared_memories", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("get_shared_memories", true, `返回 ${rows?.length || 0} 条`);
  return { success: true, memories: rows || [] };
}

const GetExtractionTasksSchema = z.object({
  user_id: z.string().optional(),
  status: ExtractionStatusEnum.optional(),
  task_id: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional().default(50),
});

async function getExtractionTasks(args) {
  const data = GetExtractionTasksSchema.parse(args);
  let query = supabase
    .from("memory_extraction_logs")
    .select("task_id, log_ids, status, created_at, updated_at")
    .order("created_at", { ascending: false })
    .limit(data.limit);
  if (data.user_id) query = query.eq("user_id", data.user_id);
  if (data.status) query = query.eq("status", data.status);
  if (data.task_id) query = query.eq("task_id", data.task_id);
  const { data: rows, error } = await query;
  if (error) {
    logTool("get_extraction_tasks", false, formatSupabaseError(error));
    throw new Error(formatSupabaseError(error));
  }
  logTool("get_extraction_tasks", true, `返回 ${rows?.length || 0} 条`);
  return { success: true, tasks: rows || [] };
}

// ---------------------------------------------------------------------------
// MCP Server 注册
// ---------------------------------------------------------------------------

function createMcpServer() {
  const server = new McpServer({
    name: "companion-memory-mcp",
    version: "3.1.0",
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
        "保存一条长期记忆（用户信息/偏好/人格/目标/技能/关系/情绪模式/聊天习惯）。可选 memory_key(格式 namespace.topic) 用于幂等定位，省略时自动生成。",
      inputSchema: {
        category: MemoryCategoryEnum,
        content: z.string().min(1).max(MAX_CONTENT_LEN),
        importance: z.number().int().min(1).max(5).optional(),
        confidence: z.number().min(0).max(1).optional(),
        source: z.string().optional(),
        memory_key: z.string().optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await saveMemory(args), null, 2) }],
    })
  );

  server.registerTool(
    "get_memory_by_key",
    {
      description: "按 user_id + memory_key 查询已有长期记忆（幂等定位用）。",
      inputSchema: { memory_key: z.string().min(1), user_id: z.string().optional() },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await getMemoryByKey(args), null, 2) }],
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
        "保存每日聊天总结（进入待提炼队列 processing_status=pending）：events/user_state/mood_changes/topics/relationship_state/mood。同日重复保存仅更新字段、不重置处理状态。",
      inputSchema: {
        log_date: z.string().optional(),
        events: z.string().optional(),
        user_state: z.string().optional(),
        mood_changes: z.string().optional(),
        topics: z.string().optional(),
        relationship_state: z.string().optional(),
        mood: z.number().int().min(-2).max(2).optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await saveDailyLog(args), null, 2) }],
    })
  );

  server.registerTool(
    "save_shared_memory",
    {
      description: "保存一段共同经历（如重要事件、特殊对话、用户人生节点）。按 (user_id,title) 幂等 upsert，重复保存不新增。",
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
        "更新已有长期记忆。支持按 id（旧方式）或 memory_key（先 get_memory_by_key 取 id 再更新）定位。用于修正过期记忆，避免重复累积。",
      inputSchema: {
        id: z.string().min(1).optional(),
        memory_key: z.string().min(1).optional(),
        category: MemoryCategoryEnum.optional(),
        content: z.string().min(1).max(MAX_CONTENT_LEN).optional(),
        importance: z.number().int().min(1).max(5).optional(),
        confidence: z.number().min(0).max(1).optional(),
        source: z.string().optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await updateMemory(args), null, 2) }],
    })
  );

  server.registerTool(
    "get_unprocessed_logs",
    {
      description:
        "获取待处理日志：默认返回 pending 与 failed（可重试）状态；include_failed=false 时仅返回 pending。供自动化提炼工作流拉取。",
      inputSchema: {
        limit: z.number().int().min(1).max(200).optional(),
        include_failed: z.boolean().optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await getUnprocessedLogs(args), null, 2) }],
    })
  );

  server.registerTool(
    "update_log_status",
    {
      description:
        "更新日志处理状态 processing_status(pending/processed/failed) 与 error_reason。存在 error_reason 时拒绝标记为 processed。",
      inputSchema: {
        id: z.string().min(1),
        processing_status: ProcessingStatusEnum,
        error_reason: z.string().optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await updateLogStatus(args), null, 2) }],
    })
  );

  server.registerTool(
    "delete_logs",
    {
      description:
        "删除超过保留周期的已处理日志（默认保留 LOG_RETENTION_DAYS=14 天）。仅删除 processed 且 updated_at 早于截止日的日志，failed 日志保留以便重试。",
      inputSchema: {
        retention_days: z.number().int().min(1).optional(),
        older_than: z.string().optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await deleteLogs(args), null, 2) }],
    })
  );

  server.registerTool(
    "record_extraction_task",
    {
      description:
        "记录或更新一次提炼任务到 memory_extraction_logs（仅元数据，不存 AI 全文）。不传 id 为创建；传 id 为更新 status。",
      inputSchema: {
        id: z.string().optional(),
        task_id: z.string().optional(),
        log_ids: z.array(z.string()).optional(),
        status: ExtractionStatusEnum.optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await recordExtractionTask(args), null, 2) }],
    })
  );

  // -------------------------------------------------------------------------
  // V1.1 新增工具
  // -------------------------------------------------------------------------

  // 领取待提炼日志（原子条件更新，防并发重复消费）
  server.registerTool(
    "claim_daily_log",
    {
      description:
        "领取一条 pending 日志进入 processing（原子条件更新 WHERE processing_status='pending'，并自增 retry_count）。返回 claimed=true 表示领取成功；false 表示已被其他worker领取。",
      inputSchema: { id: z.string().min(1) },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await claimDailyLog(args), null, 2) }],
    })
  );

  // 标记提炼成功
  server.registerTool(
    "mark_log_processed",
    {
      description:
        "标记日志提炼成功：processing_status='processed'，retry_count 归零，记录 processed_at 与 extract_task_id（条件更新仅对 processing 生效）。",
      inputSchema: {
        id: z.string().min(1),
        extract_task_id: z.string().optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await markLogProcessed(args), null, 2) }],
    })
  );

  // 标记提炼失败（按 retry_count 决定回滚 pending 或标记 failed）
  server.registerTool(
    "mark_log_failed",
    {
      description:
        "标记提炼失败：读取 retry_count，<3 回滚 pending（可重试），>=3 标记 failed 并记录 error_reason。条件更新仅对 processing 生效。",
      inputSchema: {
        id: z.string().min(1),
        error_reason: z.string().optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await markLogFailed(args), null, 2) }],
    })
  );

  // 超时恢复
  server.registerTool(
    "recover_stuck_logs",
    {
      description:
        "超时恢复：将 processing 且超过 timeout_minutes（默认30）分钟的日志，retry_count<3 回滚 pending，>=3 标记 failed。返回恢复条数。",
      inputSchema: { timeout_minutes: z.number().int().min(1).max(1440).optional() },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await recoverStuckLogs(args), null, 2) }],
    })
  );

  // 历史数据修复
  server.registerTool(
    "reconcile_log_statuses",
    {
      description:
        "历史数据修复：不盲目“summary 存在即 processed”。仅将 processing_status='processed' 但无任何 memory_extraction_results 关联的日志回滚为 pending，交由真实提炼生成结果。返回回滚条数。",
      inputSchema: {},
    },
    async () => ({
      content: [{ type: "text", text: JSON.stringify(await reconcileLogStatuses(), null, 2) }],
    })
  );

  // 写入提炼结果（P1 幂等）
  server.registerTool(
    "record_extraction_result",
    {
      description:
        "记录一条提炼结果关联（log->memory），按 (log_id, task_id) 幂等：先清旧结果再插入，不删除 companion_memories 中的 memory 本身。",
      inputSchema: {
        task_id: z.string().min(1),
        log_id: z.string().min(1),
        memory_id: z.string().min(1),
        user_id: z.string().optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await recordExtractionResult(args), null, 2) }],
    })
  );

  // 读取共同经历（支持 user_id / title 精确 / keyword 模糊 + limit）
  server.registerTool(
    "get_shared_memories",
    {
      description:
        "读取共同经历（shared_memories）。支持 user_id、title 精确查询、keyword 模糊匹配 event，返回字段与数据库一致（含 event）。",
      inputSchema: {
        user_id: z.string().optional(),
        title: z.string().optional(),
        keyword: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await getSharedMemories(args), null, 2) }],
    })
  );

  // 查询提炼任务
  server.registerTool(
    "get_extraction_tasks",
    {
      description:
        "查询提炼任务（memory_extraction_logs），支持 user_id / status / task_id / limit 过滤。返回 task_id, log_ids, status, created_at, updated_at。",
      inputSchema: {
        user_id: z.string().optional(),
        status: ExtractionStatusEnum.optional(),
        task_id: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await getExtractionTasks(args), null, 2) }],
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
  res.json({ status: "ok", server: "companion-memory-mcp", version: "3.0.0" });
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
💞 AI 长期记忆 MCP Server（自动化维护）

地址:
http://${HOST}:${PORT}

MCP:
http://${HOST}:${PORT}/mcp

状态:
running
`);
});
