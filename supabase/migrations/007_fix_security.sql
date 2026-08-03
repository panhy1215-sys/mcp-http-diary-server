-- 007: memory_extraction_results RLS 安全方案
--
-- 问题根因：
--   memory_extraction_results 开启了 RLS，但没有允许写入的 policy。
--   MCP Server 使用 anon key，record_extraction_result 函数（INVOKER 权限）内的 INSERT 被拦截 → 42501。
--
-- 安全设计：
--   1. 保留 RLS，不关闭（满足安全要求）
--   2. 不给 anon role 添加任何 policy —— anon key 无法直接读写此表
--   3. MCP Server 通过环境变量 SUPABASE_SERVICE_ROLE_KEY 使用 service_role key
--      service_role 天然绕过 RLS（PostgreSQL BYPASSRLS 属性），无需额外 policy
--   4. service_role key 只存在于 ECS 环境变量中，不提交代码仓库
--
-- 架构：
--   橘瓣 AI → MCP Server (ECS, service_role key) → Supabase
--   service_role key 不暴露给终端用户，MCP Server 是唯一数据库入口
--   多用户隔离通过 MCP handler 的 user_id 过滤实现（应用层）

-- 1) 确保 RLS 已开启（幂等）
ALTER TABLE public.memory_extraction_results ENABLE ROW LEVEL SECURITY;

-- 2) 不添加 anon policy —— anon key 被完全限制
--    如果将来需要 anon 读访问（如前端直接查询），再单独添加 SELECT policy

-- 3) 记录安全设计意图
COMMENT ON TABLE public.memory_extraction_results IS
  '日志↔memory 关联表。RLS 已开启，仅 service_role (ECS MCP Server) 可写。anon key 受限。';

-- 4) 刷新 PostgREST schema cache
NOTIFY pgrst, 'reload schema';
