-- 005: 修复 companion_daily_logs processing_status CHECK 约束
--
-- 问题根因：
--   003 迁移创建的内联 CHECK 只允许 ('pending', 'processed', 'failed')，不含 'processing'。
--   004 迁移用 DO $$ ... $$; 块做 DROP + ADD 替换，但 $$ 块在按分号切分的执行器中被切断，
--   约束从未被替换。导致 claim_pending_daily_log / update_log_status 写入 'processing' 时报 23514。
--
-- 修复方式：
--   用不带 $$ 的直接 ALTER TABLE DROP + ADD，可在任何 SQL 执行器中安全运行。
--   幂等：可重复执行。

-- 1) 删除旧约束（无论是否存在都安全执行）
ALTER TABLE public.companion_daily_logs
  DROP CONSTRAINT IF EXISTS companion_daily_logs_processing_status_check;

-- 2) 创建新约束：四态状态机 pending -> processing -> processed，异常 -> failed
ALTER TABLE public.companion_daily_logs
  ADD CONSTRAINT companion_daily_logs_processing_status_check
  CHECK (processing_status IN ('pending', 'processing', 'processed', 'failed'));

-- 3) 刷新 PostgREST schema cache
NOTIFY pgrst, 'reload schema';
