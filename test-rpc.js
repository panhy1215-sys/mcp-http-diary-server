// 测试 RPC 函数
const BASE_URL = "https://orzivgfntudnsbjkvutg.supabase.co/rest/v1";
const KEY = "sb_publishable_2lv7-ZZDwUnLiBuetLAGJg_rIsCAorE";

async function test() {
  // 测试 RPC write_diary_rpc
  console.log("=== 测试 RPC write_diary_rpc ===");
  const writeRes = await fetch(`${BASE_URL}/rpc/write_diary_rpc`, {
    method: "POST",
    headers: {
      "apikey": KEY,
      "Authorization": `Bearer ${KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      p_content: "RPC测试日记：绕过schema cache",
      p_mood: "激动",
    }),
  });

  const writeText = await writeRes.text();
  console.log("Status:", writeRes.status);
  console.log("Response:", writeText);
  console.log();

  // 测试 RPC get_diaries_rpc
  console.log("=== 测试 RPC get_diaries_rpc ===");
  const getRes = await fetch(`${BASE_URL}/rpc/get_diaries_rpc`, {
    method: "POST",
    headers: {
      "apikey": KEY,
      "Authorization": `Bearer ${KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      p_user_id: "test_couple",
      p_limit: 10,
    }),
  });

  const getText = await getRes.text();
  console.log("Status:", getRes.status);
  console.log("Response:", getText);
}

test().catch(console.error);
