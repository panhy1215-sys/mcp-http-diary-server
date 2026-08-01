-- 002: 虚拟恋人长期记忆扩展列
-- 注意：shared_memories 表在 Supabase 控制台建表时已自带 `event` 列（NOT NULL，存共同经历内容），
--       无需新增 content 列，save_shared_memory 工具直接写入 event。
-- companion_daily_logs 增加细分列（每日总结的结构化字段）
ALTER TABLE public.companion_daily_logs
  ADD COLUMN IF NOT EXISTS events TEXT,
  ADD COLUMN IF NOT EXISTS user_state TEXT,
  ADD COLUMN IF NOT EXISTS mood_changes TEXT,
  ADD COLUMN IF NOT EXISTS topics TEXT;

-- 刷新 PostgREST schema cache，使新增列立即生效
NOTIFY pgrst, 'reload schema';
