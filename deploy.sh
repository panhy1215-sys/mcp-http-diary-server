#!/usr/bin/env bash
# =============================================================================
#  MCP Server 一键部署脚本  —  目标：Alibaba Cloud Linux 3 (root)
#  用途：在 ECS 上完成「检查环境 → 拉代码 → 安装构建 → 配 .env → PM2 启动 → 开机自启」
#  说明：本脚本不修改任何业务代码、不触碰 Supabase 数据库。
#        敏感密钥（SUPABASE_URL / SUPABASE_KEY）需你手动填写，脚本绝不内置。
# =============================================================================
set -euo pipefail

APP_NAME="mcp-http-diary-server"
REPO="https://github.com/panhy1215-sys/mcp-http-diary-server.git"
INSTALL_DIR="/root/${APP_NAME}"
PORT=3000

echo "============================================================"
echo "  ${APP_NAME} 部署脚本"
echo "  目标系统: Alibaba Cloud Linux 3"
echo "============================================================"

# ---------------------------------------------------------------------------
# 第一阶段：检查环境
# ---------------------------------------------------------------------------
echo "[1/6] 检查系统环境 ..."
grep -E '^(NAME|VERSION)=' /etc/os-release 2>/dev/null || true
echo "Node: $(node -v 2>/dev/null || echo 未安装) | npm: $(npm -v 2>/dev/null || echo 未安装)"

if ! command -v git >/dev/null 2>&1; then
  echo "未检测到 git，正在通过 yum 安装 ..."
  yum install -y git
else
  echo "git 已安装: $(git --version)"
fi

# ---------------------------------------------------------------------------
# 第二阶段：获取项目
# ---------------------------------------------------------------------------
echo "[2/6] 获取项目代码 ..."
if [ -d "${INSTALL_DIR}/.git" ]; then
  echo "目录已存在，执行 git pull ..."
  git -C "${INSTALL_DIR}" pull --ff-only
else
  git clone "${REPO}" "${INSTALL_DIR}"
fi
cd "${INSTALL_DIR}"

# 确保 PM2 配置文件存在：仓库里若没有则就地生成（内容固定，不依赖任何密钥）
if [ ! -f ecosystem.config.js ]; then
  cat > ecosystem.config.js <<'PM2EOF'
// PM2 进程配置（由 deploy.sh 自动生成，不依赖任何密钥）
module.exports = {
  apps: [
    {
      name: "mcp-http-diary-server",
      script: "dist/index.js",
      cwd: "/root/mcp-http-diary-server",
      instances: 1,
      exec_mode: "fork",
      env: { NODE_ENV: "production", HOST: "0.0.0.0", PORT: 3000, USER_ID: "test_couple" },
      error_file: "/root/.pm2/logs/mcp-error.log",
      out_file: "/root/.pm2/logs/mcp-out.log",
      log_date_format: "YYYY-MM-DD HH:mm:ss Z",
      autorestart: true,
      max_restarts: 10,
      restart_delay: 1000,
      watch: false,
    },
  ],
};
PM2EOF
  echo "  [+] 已生成 ecosystem.config.js"
fi

echo "检查关键文件 ..."
for f in package.json src/index.ts ecosystem.config.js; do
  if [ -f "$f" ]; then echo "  [✔] $f"; else echo "  [✘] 缺少 $f"; exit 1; fi
done

# ---------------------------------------------------------------------------
# 第三阶段：安装和构建
# ---------------------------------------------------------------------------
echo "[3/6] 安装依赖并构建 ..."
npm install
npm run build
echo "构建产物检查:"
ls -l dist/index.js

# ---------------------------------------------------------------------------
# 第四阶段：环境变量（敏感信息必须由你手动填写）
# ---------------------------------------------------------------------------
echo "[4/6] 配置环境变量 ..."
if [ ! -f .env ]; then
  cp .env.example .env
  echo "已根据 .env.example 生成 .env"
fi

# 校验必填敏感变量是否已填写（占位符或未填写则暂停，绝不自动填密钥）
need_fill=0
if grep -qE '^SUPABASE_URL=https://[^ ]+\.supabase\.co' .env; then
  echo "  [✔] SUPABASE_URL 已填写"
else
  echo "  [!] SUPABASE_URL 未填写或使用占位符"; need_fill=1
fi
if grep -qE '^SUPABASE_KEY=.+' .env && ! grep -qE '^SUPABASE_KEY=(你的|your_|$)' .env; then
  echo "  [✔] SUPABASE_KEY 已填写"
else
  echo "  [!] SUPABASE_KEY 未填写或使用占位符"; need_fill=1
fi

if [ "$need_fill" -eq 1 ]; then
  echo ""
  echo "⚠️  请先手动编辑 ${INSTALL_DIR}/.env 填写敏感变量（切勿提交、切勿外泄）："
  echo "      SUPABASE_URL=https://你的项目.supabase.co"
  echo "      SUPABASE_KEY=你的_supabase_anon_key"
  echo "   编辑命令:  vi ${INSTALL_DIR}/.env"
  echo "   填写保存后，重新执行本脚本即可继续启动。"
  exit 0
fi

# ---------------------------------------------------------------------------
# 第五阶段：启动服务（PM2）
# ---------------------------------------------------------------------------
echo "[5/6] 启动服务 (PM2) ..."
command -v pm2 >/dev/null 2>&1 || npm install -g pm2
# 若已存在同名进程则先删掉，避免重复
pm2 describe "${APP_NAME}" >/dev/null 2>&1 && pm2 delete "${APP_NAME}"
pm2 start ecosystem.config.js
sleep 3

echo "健康检查 (curl http://localhost:${PORT}/health):"
HEALTH=$(curl -s "http://localhost:${PORT}/health" || echo '{"status":"error"}')
echo "${HEALTH}"

# ---------------------------------------------------------------------------
# 第六阶段：后台运行 + 开机自启
# ---------------------------------------------------------------------------
echo "[6/6] 设置开机自启 ..."
pm2 startup systemd -u root --hp /root
pm2 save
echo ""
echo "============================================================"
echo " 部署完成 ✅"
echo " 本地健康检查: ${HEALTH}"
echo " 若 HEALTH 显示 database:ok，说明服务与 Supabase 连通正常。"
echo " 别忘了：在阿里云控制台「安全组」放行 ${PORT}/tcp 入方向，"
echo " 橘瓣才能通过 http://<公网IP>:${PORT}/mcp 访问。"
echo "============================================================"
