-- 004_functions_only: 仅补建 V1.1 状态机与幂等所需的 4 个存储过程
-- 来源：supabase/migrations/004_lifecycle_v1.1.sql 第四部分（逐字提取，逻辑/参数/返回类型未做任何修改）
-- 适用场景：004 的表结构已成功执行（列、memory_extraction_results 已存在），但函数未创建。
--
-- 前置依赖（执行前必须已存在，否则会报 42P01/42703）：
--   1. public.companion_daily_logs      列：id, processing_status, processing_started_at,
--                                            retry_count, updated_at, error_reason
--   2. public.memory_extraction_results 列：id, user_id, task_id, log_id, memory_id, created_at
--
-- 说明：
--   * 本文件不含 BEGIN / COMMIT，可直接整段粘贴进 Supabase SQL Editor 执行
--   * 4 个函数均为 CREATE OR REPLACE，可重复执行（幂等）
--   * 不含任何 DDL 对表的修改，不会影响已有数据

-- ============================================================
-- 四、状态机与幂等所需的存储过程（原子、并发安全）
-- ============================================================

-- 4.1 领取任务：条件更新（仅 pending 可被领取），并自增 retry_count
--     返回被领取的行；若已被他人领取则返回空（claimed=false）
CREATE OR REPLACE FUNCTION public.claim_pending_daily_log(p_id text)
RETURNS SETOF public.companion_daily_logs AS $$
UPDATE public.companion_daily_logs
SET processing_status    = 'processing',
    processing_started_at = NOW(),
    retry_count           = retry_count + 1,
    updated_at            = NOW()
WHERE id::text = p_id
  AND processing_status = 'pending'
RETURNING *;
$$ LANGUAGE sql;

-- 4.2 超时恢复：processing 超过 timeout_minutes 分钟
--     retry_count < 3  -> 回滚 pending；retry_count >= 3 -> 标记 failed
CREATE OR REPLACE FUNCTION public.recover_stuck_daily_logs(timeout_minutes int DEFAULT 30)
RETURNS int AS $$
DECLARE n int;
BEGIN
  UPDATE public.companion_daily_logs
  SET processing_status = CASE WHEN retry_count >= 3 THEN 'failed' ELSE 'pending' END,
      error_reason       = CASE WHEN retry_count >= 3 THEN 'timeout_after_retries' ELSE 'timeout_recovered' END,
      processing_started_at = CASE WHEN retry_count >= 3 THEN processing_started_at ELSE NULL END,
      updated_at        = NOW()
  WHERE processing_status = 'processing'
    AND processing_started_at < NOW() - (timeout_minutes || ' minutes')::interval;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$ LANGUAGE plpgsql;

-- 4.3 历史数据修复：不要“summary 存在即 processed”
--     仅当 processing_status='processed' 且无 extraction_results 关联时才回滚为 pending，
--     让其经真实提炼生成结果；不删除任何数据。
CREATE OR REPLACE FUNCTION public.reconcile_daily_log_statuses()
RETURNS int AS $$
DECLARE n int;
BEGIN
  UPDATE public.companion_daily_logs
  SET processing_status = 'pending',
      error_reason       = 'reconciled: no extraction_results',
      updated_at         = NOW()
  WHERE processing_status = 'processed'
    AND id::text NOT IN (
      SELECT log_id FROM public.memory_extraction_results WHERE log_id IS NOT NULL
    );
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$ LANGUAGE plpgsql;

-- 4.4 记录提炼结果（P1 幂等）：先清旧 (log_id, task_id) 结果，再插入新结果。
--     仅删除结果关联行；不删除 companion_memories 中的 memory 本身
--     （若旧 memory 被其他任务引用，保留）。
CREATE OR REPLACE FUNCTION public.record_extraction_result(
  p_user_id   text,
  p_task_id   text,
  p_log_id    text,
  p_memory_id text
)
RETURNS SETOF public.memory_extraction_results AS $$
DELETE FROM public.memory_extraction_results
WHERE log_id = p_log_id AND task_id = p_task_id;
INSERT INTO public.memory_extraction_results (user_id, task_id, log_id, memory_id)
VALUES (p_user_id, p_task_id, p_log_id, p_memory_id)
RETURNING *;
$$ LANGUAGE sql;

-- ============================================================
-- 刷新 PostgREST schema cache，使新建函数立即可被 supabase.rpc() 调用
-- （Supabase 通常有 DDL 事件触发器自动刷新；此行为兜底，执行无副作用）
-- ============================================================
NOTIFY pgrst, 'reload schema';
