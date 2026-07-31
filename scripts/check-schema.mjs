import "dotenv/config";
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

const { error } = await supabase.from("diaries").select("content").limit(1);

if (error) {
  console.error("❌ content 列不可用:", error.message);
  console.error("请运行: npm run db:setup  或在 Supabase SQL Editor 执行 supabase/migrations/001_add_content_column.sql");
  process.exit(1);
}

console.log("✅ content 列可用");
