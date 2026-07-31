// 直接测试 Supabase 客户端
import "dotenv/config";
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const USER_ID = "test_couple";

async function main() {
  console.log("=== 测试 1: select ===");
  const { data: diaries, error: selectError } = await supabase
    .from("diaries")
    .select("*")
    .eq("user_id", USER_ID)
    .limit(5);

  if (selectError) {
    console.log("Select 错误:", selectError.message);
  } else {
    console.log("Select 成功，条数:", diaries?.length || 0);
  }
  console.log();

  console.log("=== 测试 2: insert ===");
  const { data: insertData, error: insertError } = await supabase
    .from("diaries")
    .insert({
      user_id: USER_ID,
      content: "直接 Supabase 测试",
      mood: "测试",
    });

  if (insertError) {
    console.log("Insert 错误:", insertError.message);
  } else {
    console.log("Insert 成功");
  }
  console.log();

  console.log("=== 测试 3: 再次 select ===");
  const { data: diaries2, error: selectError2 } = await supabase
    .from("diaries")
    .select("*")
    .eq("user_id", USER_ID)
    .limit(5);

  if (selectError2) {
    console.log("Select 错误:", selectError2.message);
  } else {
    console.log("Select 成功，条数:", diaries2?.length || 0);
  }
}

main().catch(console.error);
