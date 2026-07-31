#!/usr/bin/env node
/**
 * 应用 Supabase 数据库迁移
 * 需要 .env 中配置 DATABASE_URL（Supabase Dashboard → Settings → Database → Connection string）
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATABASE_URL = process.env.DATABASE_URL;

const MIGRATION_SQL = readFileSync(
  join(__dirname, "../supabase/migrations/001_add_content_column.sql"),
  "utf8"
);

async function main() {
  if (!DATABASE_URL) {
    console.error("❌ 缺少 DATABASE_URL");
    console.error("");
    console.error("请在 Supabase Dashboard → Settings → Database → Connection string 获取 URI，");
    console.error("写入 .env 后重新运行: npm run db:setup");
    console.error("");
    console.error("或手动在 SQL Editor 执行以下 SQL:");
    console.error("---");
    console.error(MIGRATION_SQL);
    console.error("---");
    process.exit(1);
  }

  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });

  try {
    await client.connect();
    console.log("✅ 已连接数据库，正在应用迁移...");
    await client.query(MIGRATION_SQL);
    console.log("✅ 迁移完成：content 列已添加，PostgREST schema cache 已刷新");
  } catch (err) {
    console.error("❌ 迁移失败:", err.message);
    process.exit(1);
  } finally {
    await client.end();
  }
}

main();
