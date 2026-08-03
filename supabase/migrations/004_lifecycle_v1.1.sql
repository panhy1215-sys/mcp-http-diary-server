-- 004: V1.1 记忆生命周期闭环修复
-- 目标：不改整体架构，仅修复 daily_logs 状态流转 + 增加日志↔memory 关联 + 提炼幂等。
-- 设计约束：
--   1. 沿用历史表名 companion_daily_logs / companion_memories / shared_memories / memory_extraction_logs
--   2. 所有变更幂等（IF NOT EXISTS / 存在性判断），可重复执行
--   3. 仅新增列、函数、表与索引，不改变已有列语义

BEGIN;

-- ============================================================
-- 一、companion_daily_logs —— P0 状态流转升级
-- ============================================================

-- 1) 防御性补列：002 未加 relationship_state，但 save_daily_log 已写入该字段
ALTER TABLE public.companion_daily_logs
  ADD COLUMN IF NOT EXISTS relationship_state TEXT;

-- 2) 新增 P0 字段
ALTER TABLE public.companion_daily_logs
  ADD COLUMN IF NOT EXISTS retry_count INT NOT NULL DEFAULT 0;

ALTER TABLE public.companion_daily_logs
  ADD COLUMN IF NOT EXISTS processing_started_at TIMESTAMPTZ;

ALTER TABLE public.companion_daily_logs
  ADD COLUMN IF NOT EXISTS processed_at TIMESTAMPTZ;

ALTER TABLE public.companion_daily_logs
  ADD COLUMN IF NOT EXISTS extract_task_id TEXT;

-- 3) 扩展状态机：pending -> processing -> processed，异常 processing -> pending/failed
--    003 的 CHECK 约束名为 companion_daily_logs_processing_status_check，先删后建
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'companion_daily_logs_processing_status_check'
  ) THEN
    ALTER TABLE public.companion_daily_logs
      DROP CONSTRAINT companion_daily_logs_processing_status_check;
  END IF;
END $$;

ALTER TABLE public.companion_daily_logs
  ADD CONSTRAINT companion_daily_logs_processing_status_check
  CHECK (processing_status IN ('pending', 'processing', 'processed', 'failed'));

-- 4) 索引：支撑按状态/领取时间扫描与超时恢复
CREATE INDEX IF NOT EXISTS idx_companion_daily_logs_status
  ON public.companion_daily_logs (processing_status);
CREATE INDEX IF NOT EXISTS idx_companion_daily_logs_processing_started
  ON public.companion_daily_logs (processing_started_at);

-- ============================================================
-- 二、memory_extraction_logs —— 补 user_id 以支持按用户查询
-- ============================================================

ALTER TABLE public.memory_extraction_logs
  ADD COLUMN IF NOT EXISTS user_id TEXT;

CREATE INDEX IF NOT EXISTS idx_memory_extraction_logs_user_id
  ON public.memory_extraction_logs (user_id);

-- ============================================================
-- 三、memory_extraction_results（P1 新增：日志↔memory 关联 + 幂等）
-- ============================================================

CREATE TABLE IF NOT EXISTS public.memory_extraction_results (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    TEXT NOT NULL,
  task_id    TEXT NOT NULL,
  log_id     TEXT NOT NULL,
  memory_id  TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 同一 (log_id, task_id) 只能存在一次结果 —— 提炼幂等的基石
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'memory_extraction_results_log_id_task_id_key'
  ) THEN
    ALTER TABLE public.memory_extraction_results
      ADD CONSTRAINT memory_extraction_results_log_id_task_id_key
      UNIQUE (log_id, task_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_memory_extraction_results_log_id
  ON public.memory_extraction_results (log_id);
CREATE INDEX IF NOT EXISTS idx_memory_extraction_results_task_id
  ON public.memory_extraction_results (task_id);
CREATE INDEX IF NOT EXISTS idx_memory_extraction_results_user_id
  ON public.memory_extraction_results (user_id);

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
-- 刷新 PostgREST schema cache，使新增列/表/函数立即生效
-- ============================================================
NOTIFY pgrst, 'reload schema';

COMMIT;
