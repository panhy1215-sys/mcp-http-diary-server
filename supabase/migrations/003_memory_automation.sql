-- 003: AI 长期记忆自动化维护升级
-- 对应方案：memories(=companion_memories) / daily_logs(=companion_daily_logs) / shared_memories / memory_extraction_logs
--
-- 设计说明：本仓库历史表名为 companion_memories / companion_daily_logs / shared_memories，
-- 为保证已有数据与全部旧接口兼容，不重命名表，仅按方案在现有表上做结构升级。
-- 本迁移幂等，可重复执行（所有变更均带 IF NOT EXISTS / 存在性判断）。

BEGIN;

-- ============================================================
-- 一、companion_memories（方案中的 memories 表）
-- ============================================================

-- 1) 新增 memory_key（先可空，回填后改为 NOT NULL + 唯一）
ALTER TABLE public.companion_memories
  ADD COLUMN IF NOT EXISTS memory_key TEXT;

-- 2) 回填已有行：命名空间来自 category 映射，topic 用 legacy_<id> 保证全局唯一
--    user_profile -> profile，其余 category 名称即命名空间
UPDATE public.companion_memories
SET memory_key = (
  CASE category
    WHEN 'user_profile' THEN 'profile'
    ELSE category
  END
) || '.legacy_' || replace(id::text, '-', '')
WHERE memory_key IS NULL;

-- 3) memory_key 设为 NOT NULL（回填完成后）
ALTER TABLE public.companion_memories
  ALTER COLUMN memory_key SET NOT NULL;

-- 4) 唯一约束 (user_id, memory_key) —— 幂等定位记忆的基石
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'companion_memories_user_id_memory_key_key'
  ) THEN
    ALTER TABLE public.companion_memories
      ADD CONSTRAINT companion_memories_user_id_memory_key_key
      UNIQUE (user_id, memory_key);
  END IF;
END $$;

-- 5) content 长度限制（方案要求限制长度，避免超大文本写入）
ALTER TABLE public.companion_memories
  ADD CONSTRAINT companion_memories_content_len
  CHECK (char_length(content) <= 4000);

-- 6) 保留 (category, importance) 索引，支撑按分类/重要度查询
CREATE INDEX IF NOT EXISTS idx_companion_memories_user_category
  ON public.companion_memories (user_id, category);
CREATE INDEX IF NOT EXISTS idx_companion_memories_user_importance
  ON public.companion_memories (user_id, importance);
CREATE INDEX IF NOT EXISTS idx_companion_memories_user_memory_key
  ON public.companion_memories (user_id, memory_key);

-- ============================================================
-- 二、companion_daily_logs（方案中的 daily_logs 表）
-- ============================================================

-- 处理状态三态：pending(待提炼) / processed(已提炼) / failed(失败可重试)
ALTER TABLE public.companion_daily_logs
  ADD COLUMN IF NOT EXISTS processing_status TEXT NOT NULL DEFAULT 'pending'
  CHECK (processing_status IN ('pending', 'processed', 'failed'));

-- 失败原因
ALTER TABLE public.companion_daily_logs
  ADD COLUMN IF NOT EXISTS error_reason TEXT;

-- 更新时间
ALTER TABLE public.companion_daily_logs
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- 心情范围 -2 ~ 2
ALTER TABLE public.companion_daily_logs
  ADD COLUMN IF NOT EXISTS mood INTEGER CHECK (mood >= -2 AND mood <= 2);

-- 确保 user_id 非空（兼容历史数据）
UPDATE public.companion_daily_logs SET user_id = 'test_couple' WHERE user_id IS NULL;
ALTER TABLE public.companion_daily_logs ALTER COLUMN user_id SET NOT NULL;

-- 唯一约束 (user_id, log_date)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'companion_daily_logs_user_id_log_date_key'
  ) THEN
    ALTER TABLE public.companion_daily_logs
      ADD CONSTRAINT companion_daily_logs_user_id_log_date_key
      UNIQUE (user_id, log_date);
  END IF;
END $$;

-- updated_at 在更新时自动刷新（可选增强，便于保留期计算）
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_companion_daily_logs_updated_at
  ON public.companion_daily_logs;
CREATE TRIGGER trg_companion_daily_logs_updated_at
  BEFORE UPDATE ON public.companion_daily_logs
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================
-- 三、shared_memories
-- ============================================================

ALTER TABLE public.shared_memories
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

-- importance 设为 NOT NULL（先回填默认 3）
UPDATE public.shared_memories SET importance = 3 WHERE importance IS NULL;
ALTER TABLE public.shared_memories ALTER COLUMN importance SET NOT NULL;

-- 幂等：同一用户相同标题不重复（支撑工作流重复执行无重复共同经历）
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'shared_memories_user_id_title_key'
  ) THEN
    ALTER TABLE public.shared_memories
      ADD CONSTRAINT shared_memories_user_id_title_key
      UNIQUE (user_id, title);
  END IF;
END $$;

-- ============================================================
-- 四、memory_extraction_logs（新增：记录每次提炼任务）
-- 仅保存任务元数据，不保存 AI 提炼全文。
-- ============================================================

CREATE TABLE IF NOT EXISTS public.memory_extraction_logs (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id    TEXT,
  log_ids    TEXT[],
  status     TEXT NOT NULL DEFAULT 'pending'
             CHECK (status IN ('pending', 'running', 'success', 'failed')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_memory_extraction_logs_status
  ON public.memory_extraction_logs (status);

-- ============================================================
-- 刷新 PostgREST schema cache，使新增列/表立即生效
-- ============================================================
NOTIFY pgrst, 'reload schema';

COMMIT;
