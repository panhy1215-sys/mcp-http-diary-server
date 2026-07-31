-- 添加 content 列（日记正文）
ALTER TABLE public.diaries
  ADD COLUMN IF NOT EXISTS content TEXT;

-- 刷新 PostgREST schema cache
NOTIFY pgrst, 'reload schema';

-- 允许 anon/authenticated 读写（与现有 diaries 表策略一致）
-- 若已有 RLS 策略，通常会自动继承；如需单独授权可取消注释：
-- GRANT SELECT, INSERT, UPDATE ON public.diaries TO anon, authenticated;
