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

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const USER_ID = "test_couple";

const WriteDiarySchema = z.object({
  content: z.string().min(1),
  mood: z.string().optional().default("未记录"),
});

const GetDiarySchema = z.object({
  limit: z.number().optional().default(10),
});

const SCHEMA_CACHE_ERROR = /schema cache|PGRST204/i;
const MISSING_CONTENT_COLUMN = /42703|content.*does not exist/i;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatWriteError(error: { message: string; code?: string }) {
  if (MISSING_CONTENT_COLUMN.test(error.message)) {
    return (
      "diaries 表缺少 content 列。请在 Supabase SQL Editor 执行 " +
      "supabase/migrations/001_add_content_column.sql，或运行 npm run db:setup"
    );
  }

  if (SCHEMA_CACHE_ERROR.test(error.message)) {
    return (
      "PostgREST schema cache 尚未识别 content 列。请稍等几秒后重试，" +
      "或在 SQL Editor 执行: NOTIFY pgrst, 'reload schema';"
    );
  }

  return error.message;
}

async function writeDiary(args: unknown) {
  const data = WriteDiarySchema.parse(args);
  const payload = {
    user_id: USER_ID,
    content: data.content,
    mood: data.mood,
  };

  const maxAttempts = 4;
  let lastError: { message: string; code?: string } | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { error } = await supabase.from("diaries").insert(payload);

    if (!error) {
      return {
        success: true,
        message: "日记保存成功",
      };
    }

    lastError = error;

    if (MISSING_CONTENT_COLUMN.test(error.message)) {
      break;
    }

    if (SCHEMA_CACHE_ERROR.test(error.message) && attempt < maxAttempts) {
      console.warn(
        `[write_diary] schema cache 未就绪，${attempt}/${maxAttempts} 次重试...`
      );
      await sleep(attempt * 1500);
      continue;
    }

    break;
  }

  throw new Error(formatWriteError(lastError!));
}

async function getDiaries(args: unknown) {
  const data = GetDiarySchema.parse(args);

  const { data: diaries, error } = await supabase
    .from("diaries")
    .select("*")
    .eq("user_id", USER_ID)
    .order("created_at", { ascending: false })
    .limit(data.limit);

  if (error) {
    throw new Error(error.message);
  }

  return {
    success: true,
    diaries: diaries || [],
  };
}

async function checkContentColumn() {
  const { error } = await supabase.from("diaries").select("content").limit(1);

  if (error) {
    console.warn("⚠️  diaries.content 列不可用:", error.message);
    console.warn("   请运行 npm run db:setup 或在 Supabase SQL Editor 执行迁移 SQL");
    return false;
  }

  console.log("✅ diaries.content 列可用");
  return true;
}

function createMcpServer() {
  const server = new McpServer({
    name: "diary-mcp",
    version: "1.0.0",
  });

  server.registerTool(
    "write_diary",
    {
      description: "保存一篇日志到双人日志本",
      inputSchema: {
        content: z.string().min(1),
        mood: z.string().optional(),
      },
    },
    async (args: any) => {
      const result = await writeDiary(args);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }
  );

  server.registerTool(
    "get_diaries",
    {
      description: "获取最近的日志列表",
      inputSchema: {
        limit: z.number().optional(),
      },
    },
    async (args: any) => {
      const result = await getDiaries(args);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }
  );

  return server;
}

const app = express();

app.use(cors());
app.use(express.json());

app.get("/", (_req, res) => {
  res.json({
    status: "ok",
    server: "couple-diary-mcp",
  });
});

app.get("/health", async (_req, res) => {
  const { error } = await supabase.from("diaries").select("content").limit(1);

  res.json({
    status: error ? "degraded" : "ok",
    contentColumn: !error,
    error: error?.message,
  });
});

app.post("/mcp", async (req, res) => {
  const server = createMcpServer();

  try {
    console.log("[MCP] 请求:", req.method, req.body?.method || "");

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);

    res.on("close", () => {
      transport.close();
      server.close();
    });
  } catch (e: any) {
    console.error("[MCP] 处理错误:", e);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: "Internal server error: " + e.message,
        },
        id: null,
      });
    }
    server.close();
  }
});

app.listen(PORT, HOST, async () => {
  console.log(`
📓 双人日志 MCP Server

地址:
http://${HOST}:${PORT}

MCP:
http://${HOST}:${PORT}/mcp

状态:
running
`);

  await checkContentColumn();
});
