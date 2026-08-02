# 部署到阿里云 ECS 操作手册（mcp-http-diary-server）

> 适用：Alibaba Cloud Linux 3.2104 LTS / root / Node v20 / npm 10
> 目标：公网长期运行，橘瓣通过 `http://<公网IP>:3000/mcp` 调用。

---

## 一、前置说明（已确认）

- 代码仓库：`https://github.com/panhy1215-sys/mcp-http-diary-server.git`
- 运行必填环境变量：`SUPABASE_URL`、`SUPABASE_KEY`（代码启动即校验，缺则退出）。
- 其余变量均有默认值，无需修改：`PORT=3000`、`HOST=0.0.0.0`、`USER_ID=test_couple`、`CORS_ORIGIN` 默认允许所有来源。
- **数据库迁移不要在 ECS 上重跑**：本地能跑通说明迁移已应用到 Supabase 项目；ECS 只读取，不改动数据库。
- `.env` / `dist/` / `node_modules/` 已被 `.gitignore` 忽略，密钥不会进仓库。

---

## 二、两种方式（任选）

### 方式 A：用一键脚本（推荐）

1. 把 `deploy.sh` 传到服务器：
   ```bash
   scp deploy.sh root@<你的ECS公网IP>:/root/
   ```
2. 登录服务器并执行：
   ```bash
   ssh root@<你的ECS公网IP>
   bash /root/deploy.sh
   ```
3. 脚本运行到一半会停顿，提示你填写 `.env` 里的 `SUPABASE_URL` / `SUPABASE_KEY`：
   ```bash
   vi /root/mcp-http-diary-server/.env
   ```
   填写保存后，再次执行 `bash /root/deploy.sh` 即可完成启动与开机自启。

### 方式 B：纯手动（不依赖脚本）

```bash
# 1. 环境
cat /etc/os-release | grep -E '^(NAME|VERSION)='
node -v; npm -v
yum install -y git            # 若 git 不存在

# 2. 拉代码
git clone https://github.com/panhy1215-sys/mcp-http-diary-server.git /root/mcp-http-diary-server
cd /root/mcp-http-diary-server

# 3. 安装构建
npm install
npm run build

# 4. 环境变量（手动填写敏感信息）
cp .env.example .env
vi .env                       # 填 SUPABASE_URL / SUPABASE_KEY

# 5. 启动 (PM2)
npm install -g pm2
pm2 start ecosystem.config.js
curl http://localhost:3000/health

# 6. 开机自启
pm2 startup systemd -u root --hp /root
pm2 save
```

---

## 三、第七阶段：公网可达（必须在阿里云控制台做）

1. 登录 **ECS 控制台 → 本实例 → 安全组 → 配置规则 → 入方向**。
2. 新增规则：**协议 TCP / 端口 3000 / 授权对象 0.0.0.0/0**（或限定橘瓣出口 IP）。
3. 测试公网：
   ```bash
   curl http://<公网IP>:3000/health
   ```
   期望：`{"status":"ok","database":"ok"}`

> 若想用域名 / HTTPS，可在前面挂一层 Nginx 反向代理（7000 之类），不在本手册范围内。

---

## 四、最终交付物清单（部署完成后回填）

| 项目 | 内容 |
|------|------|
| 当前服务状态 | `pm2 status` 显示 `online`；`/health` 返回 ok |
| MCP 公网访问地址 | `http://<公网IP>:3000/mcp` |
| 橘瓣需填写的地址 | 同上（Streamable HTTP，端点 `/mcp`） |
| 部署中新增/修改的文件 | `deploy.sh`（新增）、`ecosystem.config.js`（新增）、`.env`（服务器上由 example 复制生成，含你的密钥，**不入库**） |

---

## 五、常用运维命令

```bash
pm2 status                      # 查看状态
pm2 logs mcp-http-diary-server  # 看日志
pm2 restart mcp-http-diary-server
pm2 stop mcp-http-diary-server
```

---

## 六、约束遵守确认

- ✅ 不删除任何文件
- ✅ 不重构代码、不修改 MCP 工具逻辑（仅新增部署辅助文件）
- ✅ 不修改 Supabase 数据库（不在 ECS 跑迁移）
- ✅ 敏感密钥由你手动填写，脚本/手册不内置、不回显
