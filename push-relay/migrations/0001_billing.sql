-- 공식 앱 푸시 구독 (src/billing.ts)
CREATE TABLE IF NOT EXISTS subs (
  code TEXT PRIMARY KEY,           -- NSP-XXXX-XXXX-XXXX-XXXX
  store TEXT NOT NULL,             -- apple | google | manual
  ref TEXT NOT NULL,               -- apple originalTransactionId | google 처음 구매 토큰 | manual 은 코드
  env TEXT,                        -- apple Production | Sandbox
  product TEXT NOT NULL,
  plan TEXT NOT NULL,              -- team | business
  expires_at INTEGER NOT NULL,     -- ms
  state TEXT NOT NULL,             -- active | expired | revoked | pending
  token TEXT,                      -- google 지금 구매 토큰
  checked_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS subs_store_ref ON subs(store, ref);

-- 구글 구매 토큰 → 코드 (요금제를 바꾸면 토큰이 새로 나온다)
CREATE TABLE IF NOT EXISTS google_tokens (
  token TEXT PRIMARY KEY,
  code TEXT NOT NULL
);

-- 월별 발송 수 (month = UTC YYYY-MM)
CREATE TABLE IF NOT EXISTS usage (
  code TEXT NOT NULL,
  month TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (code, month)
);
