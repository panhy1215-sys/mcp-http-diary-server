#!/usr/bin/env node
/**
 * 应用 Supabase 数据库迁移
 * 需要 .env 中配置 DATABASE_URL（Supabase Dashboard → Settings → Database → Connection string）
 */
import "dotenv/config";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATABASE_URL = process.env.DATABASE_URL;

const MIGRATIONS_DIR = join(__dirname, "../supabase/migrations");

// 按文件名顺序应用目录内所有 .sql 迁移
const migrationFiles = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort();

async function main() {
  if (!DATABASE_URL) {
    console.error("❌ 缺少 DATABASE_URL");
    console.error("");
    console.error("请在 Supabase Dashboard → Settings → Database → Connection string 获取 URI，");
    console.error("写入 .env 后重新运行: npm run db:setup");
    process.exit(1);
  }

  if (migrationFiles.length === 0) {
    console.error("⚠️  未找到任何迁移文件:", MIGRATIONS_DIR);
    process.exit(1);
  }

  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });

  try {
    await client.connect();
    console.log("✅ 已连接数据库，正在按顺序应用迁移...");
    for (const file of migrationFiles) {
      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      await client.query(sql);
      console.log("  ✅ 已应用:", file);
    }
    console.log("✅ 全部迁移完成，PostgREST schema cache 已刷新");
  } catch (err) {
    console.error("❌ 迁移失败:", err.message);
    process.exit(1);
  } finally {
    await client.end();
  }
}

main();
