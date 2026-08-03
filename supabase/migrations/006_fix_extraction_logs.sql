-- 006: 给 memory_extraction_logs 补 user_id 列
--
-- 问题根因：
--   003 创建 memory_extraction_logs 时无 user_id 列。
--   004 迁移的 ALTER TABLE ADD user_id 位于 DO $$ 块之后，受执行中断影响未生效。
--   record_extraction_task handler 写入 user_id 时报 42703。
--
-- 修复方式：
--   直接 ALTER TABLE ADD COLUMN IF NOT EXISTS，幂等可重跑。

-- 1) 补 user_id 列（多用户隔离基础）
ALTER TABLE public.memory_extraction_logs
  ADD COLUMN IF NOT EXISTS user_id TEXT;

-- 2) 索引：支撑 get_extraction_tasks 按用户查询
CREATE INDEX IF NOT EXISTS idx_memory_extraction_logs_user_id
  ON public.memory_extraction_logs (user_id);

-- 3) 刷新 PostgREST schema cache
NOTIFY pgrst, 'reload schema';
