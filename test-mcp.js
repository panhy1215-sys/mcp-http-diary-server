// MCP 测试脚本
import http from "node:http";

function postRequest(path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const options = {
      hostname: "localhost",
      port: 3000,
      path: path,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(data),
        "Accept": "application/json, text/event-stream",
      },
    };

    const req = http.request(options, (res) => {
      let responseData = "";
      res.on("data", (chunk) => {
        responseData += chunk;
      });
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: responseData,
        });
      });
    });

    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

async function main() {
  console.log("=== 测试 1: initialize ===");
  const initResult = await postRequest("/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    },
  });
  console.log("Status:", initResult.status);
  console.log("Headers:", JSON.stringify(initResult.headers, null, 2));
  console.log("Body:", initResult.body);
  console.log();

  if (initResult.status !== 200) {
    console.log("initialize 失败，停止测试");
    return;
  }

  console.log("=== 测试 2: tools/list ===");
  const toolsResult = await postRequest("/mcp", {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  console.log("Status:", toolsResult.status);
  console.log("Body:", toolsResult.body);
  console.log();

  // 确认日记类工具已下线
  const listedTools = (toolsResult.body.match(/"name":"([a-z_]+)"/g) || []).map((s) =>
    s.replace(/"name":"|"/g, "")
  );
  for (const removed of ["write_diary", "get_diaries"]) {
    console.log(
      `[下线校验] ${removed}: ${listedTools.includes(removed) ? "❌ 仍然存在" : "✅ 已移除"}`
    );
  }
  console.log();

  console.log("=== 测试 3: tools/call save_daily_log ===");
  const writeResult = await postRequest("/mcp", {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "save_daily_log",
      arguments: {
        log_date: new Date().toISOString().slice(0, 10),
        events: "测试聊天记录：MCP SDK 接入测试",
        topics: "MCP 自检",
        mood: 1,
      },
    },
  });
  console.log("Status:", writeResult.status);
  console.log("Body:", writeResult.body);
  console.log();

  console.log("=== 测试 4: tools/call recall_memory ===");
  const getResult = await postRequest("/mcp", {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "recall_memory",
      arguments: { limit: 5 },
    },
  });
  console.log("Status:", getResult.status);
  console.log("Body:", getResult.body);
}

main().catch(console.error);
