// PM2 进程配置文件（仅用于 ECS 后台运行，不修改任何业务代码）
module.exports = {
  apps: [
    {
      name: "mcp-http-diary-server",
      script: "dist/index.js",
      // dotenv 从 cwd 加载 .env，必须指向项目目录
      cwd: "/root/mcp-http-diary-server",
      instances: 1,
      exec_mode: "fork",
      env: {
        NODE_ENV: "production",
        HOST: "0.0.0.0",
        PORT: 3000,
        USER_ID: "test_couple",
      },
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
