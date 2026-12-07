-- 003_app_users.sql
-- 補齊帳密登入、訪客裝置同步與 KNN 偏好欄位，並解除 google_sub / email 必填限制

CREATE TABLE IF NOT EXISTS public.app_users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  google_sub    text UNIQUE,
  email         text,
  display_name  text,
  avatar_url    text,
  user_key      text,
  password_hash text,
  auth_provider text NOT NULL DEFAULT 'local',
  knn_prefs     jsonb NOT NULL DEFAULT '{}'::jsonb,
  swipe_count   int NOT NULL DEFAULT 0,
  visit_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_login_at timestamptz DEFAULT now(),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- 若資料表原本就存在，解除早期 NOT NULL 限制並補齊缺少的欄位
ALTER TABLE public.app_users
  ALTER COLUMN google_sub DROP NOT NULL,
  ALTER COLUMN email DROP NOT NULL;

ALTER TABLE public.app_users
  ADD COLUMN IF NOT EXISTS user_key      text,
  ADD COLUMN IF NOT EXISTS password_hash text,
  ADD COLUMN IF NOT EXISTS auth_provider text DEFAULT 'local',
  ADD COLUMN IF NOT EXISTS display_name  text,
  ADD COLUMN IF NOT EXISTS avatar_url    text,
  ADD COLUMN IF NOT EXISTS knn_prefs     jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS swipe_count   int DEFAULT 0,
  ADD COLUMN IF NOT EXISTS visit_history jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS last_login_at timestamptz DEFAULT now();

-- 防止相同帳號重複註冊
CREATE UNIQUE INDEX IF NOT EXISTS app_users_user_key_unique
  ON public.app_users (user_key)
  WHERE user_key IS NOT NULL;

-- 關閉 RLS（確保後端無論用 anon 或 service_role key 都能正常讀寫）
ALTER TABLE public.app_users DISABLE ROW LEVEL SECURITY;

NOTIFY pgrst, 'reload schema';
