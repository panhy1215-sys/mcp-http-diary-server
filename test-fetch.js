// 直接用 fetch 调用 Supabase PostgREST API
const BASE_URL = "https://orzivgfntudnsbjkvutg.supabase.co/rest/v1";
const KEY = "sb_publishable_2lv7-ZZDwUnLiBuetLAGJg_rIsCAorE";

async function test() {
  // 测试 insert
  console.log("=== 测试 insert ===");
  const insertRes = await fetch(`${BASE_URL}/diaries`, {
    method: "POST",
    headers: {
      "apikey": KEY,
      "Authorization": `Bearer ${KEY}`,
      "Content-Type": "application/json",
      "Prefer": "return=representation",
    },
    body: JSON.stringify({
      user_id: "test_couple",
      content: "MCP连接测试",
      mood: "开心",
    }),
  });

  const insertText = await insertRes.text();
  console.log("Status:", insertRes.status);
  console.log("Response:", insertText);
  console.log();

  // 测试 select
  console.log("=== 测试 select ===");
  const selectRes = await fetch(
    `${BASE_URL}/diaries?user_id=eq.test_couple&limit=5`,
    {
      headers: {
        "apikey": KEY,
        "Authorization": `Bearer ${KEY}`,
      },
    }
  );
  const selectText = await selectRes.text();
  console.log("Status:", selectRes.status);
  console.log("Response:", selectText);
}

test().catch(console.error);
