/** 전체 스키마 (v1). 이후 변경은 migrations 배열에 추가한다. */
export const schemaV1 = /* sql */ `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  handle TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT,
  role TEXT NOT NULL DEFAULT 'member',          -- owner|admin|member|guest|bot
  title TEXT,
  department TEXT,
  phone TEXT,
  avatar_color TEXT,
  avatar_file_id TEXT,
  status_emoji TEXT,
  status_text TEXT,
  timezone TEXT NOT NULL DEFAULT 'Asia/Seoul',
  active INTEGER NOT NULL DEFAULT 1,
  slack_id TEXT UNIQUE,
  ics_token TEXT UNIQUE,
  manager_id TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS invites (
  token TEXT PRIMARY KEY,
  email TEXT,
  role TEXT NOT NULL DEFAULT 'member',
  created_by TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_by TEXT
);

-- ───────── 메신저 ─────────
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT,
  kind TEXT NOT NULL,                            -- public|private|dm|group
  topic TEXT,
  description TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  dm_key TEXT UNIQUE,
  slack_id TEXT UNIQUE,
  last_message_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_channels_name ON channels(name) WHERE kind IN ('public','private');

CREATE TABLE IF NOT EXISTS channel_members (
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at INTEGER NOT NULL,
  last_read_at INTEGER NOT NULL DEFAULT 0,
  muted INTEGER NOT NULL DEFAULT 0,
  starred INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_cm_user ON channel_members(user_id);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  parent_id TEXT,
  text TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'user',             -- user|system|bot
  meta TEXT,                                     -- JSON {files:[...], meetingId, card:{...}}
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  deleted INTEGER NOT NULL DEFAULT 0,
  reply_count INTEGER NOT NULL DEFAULT 0,
  last_reply_at INTEGER,
  reply_users TEXT,                              -- JSON array of user ids (max 5)
  also_channel INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  slack_ts TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_slack ON messages(channel_id, slack_ts) WHERE slack_ts IS NOT NULL;

CREATE TABLE IF NOT EXISTS reactions (
  message_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);

CREATE TABLE IF NOT EXISTS saved_items (
  user_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, message_id)
);

-- ───────── 파일 / NAS ─────────
-- DB는 저장소(파일시스템) 위의 인덱스다. 실제 파일은 storage root 아래에 사람이 읽을 수 있는 경로로 저장된다.
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  space TEXT NOT NULL,                           -- user|shared|channel|meeting|import
  space_id TEXT,
  path TEXT NOT NULL UNIQUE,                     -- storage root 기준 상대경로
  parent_path TEXT NOT NULL,
  name TEXT NOT NULL,
  is_dir INTEGER NOT NULL DEFAULT 0,
  mime TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER,
  kind TEXT NOT NULL DEFAULT 'other',            -- dir|image|video|audio|text|pdf|doc|archive|other
  owner_id TEXT,
  message_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  media TEXT,                                    -- JSON {width,height,duration,hls,thumb,poster,audio}
  proc_status TEXT NOT NULL DEFAULT 'none',      -- none|pending|processing|ready|error
  proc_progress REAL,
  index_status TEXT NOT NULL DEFAULT 'none',     -- none|pending|done|error|skipped
  trashed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_files_parent ON files(parent_path);
CREATE INDEX IF NOT EXISTS idx_files_space ON files(space, space_id);
CREATE INDEX IF NOT EXISTS idx_files_message ON files(message_id);

CREATE TABLE IF NOT EXISTS file_shares (
  file_id TEXT NOT NULL,
  target_type TEXT NOT NULL,                     -- user|all
  target_id TEXT NOT NULL DEFAULT '',
  permission TEXT NOT NULL DEFAULT 'read',       -- read|write
  created_by TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (file_id, target_type, target_id)
);

CREATE TABLE IF NOT EXISTS share_links (
  token TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  target TEXT NOT NULL,                          -- JSON {kind:'drive'|'channel'|'import', ...}
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  received INTEGER NOT NULL DEFAULT 0,
  tmp_path TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- ───────── 검색 인덱스 ─────────
CREATE TABLE IF NOT EXISTS index_items (
  id INTEGER PRIMARY KEY,
  source_type TEXT NOT NULL,                     -- message|file|meeting|task|event
  source_id TEXT NOT NULL,
  scope_type TEXT NOT NULL,                      -- channel|user|all|meeting|project
  scope_id TEXT,
  title TEXT,
  author_id TEXT,
  created_at INTEGER,
  indexed_at INTEGER,
  UNIQUE (source_type, source_id)
);
CREATE INDEX IF NOT EXISTS idx_items_scope ON index_items(scope_type, scope_id);

CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL,
  modality TEXT NOT NULL,                        -- text|image|audio
  content TEXT,                                  -- 텍스트 청크 / 자막(전사) / 캡션
  start_ms INTEGER,
  end_ms INTEGER,
  meta TEXT,
  embedded INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_chunks_item ON chunks(item_id);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(content, content='chunks', content_rowid='id', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, content) VALUES (new.id, coalesce(new.content, ''));
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, content) VALUES ('delete', old.id, coalesce(old.content, ''));
END;
CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE OF content ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, content) VALUES ('delete', old.id, coalesce(old.content, ''));
  INSERT INTO chunks_fts(rowid, content) VALUES (new.id, coalesce(new.content, ''));
END;

-- ───────── 작업 큐 ─────────
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',         -- queued|running|done|error
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  progress REAL,
  dedupe_key TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  run_after INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, type, run_after);
CREATE INDEX IF NOT EXISTS idx_jobs_dedupe ON jobs(dedupe_key, status);

-- ───────── 화상회의 ─────────
CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  channel_id TEXT,
  message_id TEXT,
  host_id TEXT NOT NULL,
  record_mode TEXT NOT NULL DEFAULT 'none',      -- none|minutes|audio|video
  status TEXT NOT NULL DEFAULT 'scheduled',      -- scheduled|live|processing|ended
  scheduled_at INTEGER,
  started_at INTEGER,
  ended_at INTEGER,
  event_id TEXT,
  transcript TEXT,                               -- JSON [{start,end,userId,name,text}]
  minutes TEXT,                                  -- markdown
  recording_file_id TEXT,
  audio_file_id TEXT,
  process_log TEXT,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meeting_participants (
  meeting_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  left_at INTEGER,
  PRIMARY KEY (meeting_id, user_id)
);
CREATE TABLE IF NOT EXISTS meeting_tracks (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,                            -- audio|video
  source TEXT NOT NULL,                          -- mic|cam|screen
  path TEXT NOT NULL,                            -- 절대경로 (임시 녹화 파일)
  start_ms INTEGER NOT NULL,                     -- 회의 시작 기준 오프셋
  end_ms INTEGER
);

-- ───────── 캘린더 ─────────
CREATE TABLE IF NOT EXISTS calendars (
  id TEXT PRIMARY KEY,
  owner_id TEXT,                                 -- NULL이면 회사 공용 캘린더
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#4f46e5',
  kind TEXT NOT NULL DEFAULT 'personal',         -- personal|team|ics|google|leave
  visibility TEXT NOT NULL DEFAULT 'public',     -- private|busy|public (다른 직원에게 보이는 방식)
  ics_url TEXT,
  google_calendar_id TEXT,
  sync_state TEXT,
  last_synced_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  calendar_id TEXT NOT NULL,
  owner_id TEXT,
  title TEXT NOT NULL,
  description TEXT,
  location TEXT,
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  all_day INTEGER NOT NULL DEFAULT 0,
  rrule TEXT,
  visibility TEXT,                               -- NULL이면 캘린더 설정을 따름
  meeting_id TEXT,
  source TEXT NOT NULL DEFAULT 'local',          -- local|ics|google|leave|task
  external_id TEXT,
  external_etag TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_events_range ON events(calendar_id, start_at, end_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_ext ON events(calendar_id, external_id) WHERE external_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS event_attendees (
  event_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'needs',          -- needs|accepted|declined|tentative
  PRIMARY KEY (event_id, user_id)
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  access_token TEXT,
  refresh_token TEXT,
  expires_at INTEGER,
  scope TEXT,
  account_email TEXT,
  PRIMARY KEY (user_id, provider)
);

-- ───────── 프로젝트 관리 ─────────
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  color TEXT NOT NULL DEFAULT '#0ea5e9',
  channel_id TEXT,
  owner_id TEXT,
  private INTEGER NOT NULL DEFAULT 0,
  task_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  PRIMARY KEY (project_id, user_id)
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'todo',           -- todo|doing|review|done
  priority TEXT NOT NULL DEFAULT 'medium',       -- low|medium|high|urgent
  assignee_id TEXT,
  reporter_id TEXT,
  start_date TEXT,
  due_date TEXT,
  position REAL NOT NULL DEFAULT 0,
  labels TEXT,
  meeting_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, status, position);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee_id, status);
CREATE TABLE IF NOT EXISTS task_comments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- ───────── 근태 / 휴가 ─────────
CREATE TABLE IF NOT EXISTS leave_types (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  deducts INTEGER NOT NULL DEFAULT 1,            -- 연차에서 차감 여부
  paid INTEGER NOT NULL DEFAULT 1,
  color TEXT NOT NULL DEFAULT '#10b981',
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS leave_grants (
  user_id TEXT NOT NULL,
  year INTEGER NOT NULL,
  days REAL NOT NULL,
  note TEXT,
  PRIMARY KEY (user_id, year)
);
CREATE TABLE IF NOT EXISTS leave_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type_id TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  half TEXT,                                     -- am|pm|NULL
  days REAL NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',        -- pending|approved|rejected|cancelled
  approver_id TEXT,
  decided_at INTEGER,
  decision_note TEXT,
  event_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_leave_user ON leave_requests(user_id, start_date);
CREATE TABLE IF NOT EXISTS attendance (
  user_id TEXT NOT NULL,
  date TEXT NOT NULL,                            -- YYYY-MM-DD (로컬)
  check_in INTEGER,
  check_out INTEGER,
  mode TEXT NOT NULL DEFAULT 'office',           -- office|remote|field
  note TEXT,
  PRIMARY KEY (user_id, date)
);

-- ───────── 알림 / 감사 / 가져오기 ─────────
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  link TEXT,
  read_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read_at, created_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  user_id TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS imports (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                            -- slack
  status TEXT NOT NULL DEFAULT 'queued',         -- queued|running|done|error
  source_path TEXT,
  options TEXT,
  progress TEXT,                                 -- JSON
  log TEXT,
  error TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
`

/** v2: 회의 기록 보관 기간, 외부 참가자(계정 없는) 링크, 파일 공개 링크 접근 기록 */
export const schemaV2 = /* sql */ `
ALTER TABLE meetings ADD COLUMN keep_forever INTEGER NOT NULL DEFAULT 0;
ALTER TABLE meetings ADD COLUMN media_purged_at INTEGER;

CREATE TABLE IF NOT EXISTS meeting_links (
  token TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER,
  require_approval INTEGER NOT NULL DEFAULT 1,
  uses INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_meeting_links_meeting ON meeting_links(meeting_id);

-- 외부 참가자: users 에 role='visitor', active=0 으로 만들고(이름 표시·화자 전사용) 이 표로 회의 하나에 묶는다
CREATE TABLE IF NOT EXISTS meeting_visitors (
  user_id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  link_token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting',        -- waiting|admitted|denied|kicked
  ip TEXT,
  created_at INTEGER NOT NULL,
  decided_by TEXT,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_meeting_visitors_meeting ON meeting_visitors(meeting_id);

ALTER TABLE share_links ADD COLUMN downloads INTEGER NOT NULL DEFAULT 0;
ALTER TABLE share_links ADD COLUMN last_access_at INTEGER;
`

/** v3: S3 호환 API 키, 멀티파트 업로드, 파일 MD5/메타데이터 */
export const schemaV3 = `
-- API 키: S3 서명(SigV4) 검증에 비밀 키 원문이 필요해 해시 대신 서버 키로 암호화해 둔다
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,                           -- Access Key ID (공개)
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  permission TEXT NOT NULL DEFAULT 'read',       -- read|write
  buckets TEXT,                                  -- JSON 배열, NULL 이면 내가 쓸 수 있는 모든 드라이브
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER,
  revoked_by TEXT,
  last_used_at INTEGER,
  last_ip TEXT,
  requests INTEGER NOT NULL DEFAULT 0,
  bytes_in INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);

CREATE TABLE IF NOT EXISTS s3_uploads (
  id TEXT PRIMARY KEY,                           -- UploadId
  key_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  object_key TEXT NOT NULL,
  rel TEXT NOT NULL,
  content_type TEXT,
  meta TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS s3_upload_parts (
  upload_id TEXT NOT NULL,
  part_number INTEGER NOT NULL,
  etag TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (upload_id, part_number)
);

ALTER TABLE files ADD COLUMN md5 TEXT;
ALTER TABLE files ADD COLUMN s3_meta TEXT;
`

/** v4: 웹 푸시 알림 (설치형 웹앱) */
export const schemaV4 = `
-- 기기(브라우저)마다 하나. endpoint 는 애플/구글/모질라 푸시 서비스가 브라우저에 준 주소
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  label TEXT,
  created_at INTEGER NOT NULL,
  last_success_at INTEGER,
  last_error TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);

ALTER TABLE users ADD COLUMN notify_prefs TEXT;
`

/** v5: 메신저 보강 (링크 미리보기, 사이드바 섹션, 채널별 알림 수준, 상태 자동 해제) */
export const schemaV5 = `
-- 링크 미리보기 캐시. data 가 NULL 이면 가져오기 실패 (짧게 캐시)
CREATE TABLE IF NOT EXISTS link_previews (
  url TEXT PRIMARY KEY,
  data TEXT,
  fetched_at INTEGER NOT NULL
);

-- 사용자별 사이드바 섹션
CREATE TABLE IF NOT EXISTS sidebar_sections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sections_user ON sidebar_sections(user_id);

ALTER TABLE channel_members ADD COLUMN section_id TEXT;
-- all | mentions | none (NULL = 기본: 채널은 멘션만, DM 은 전부)
ALTER TABLE channel_members ADD COLUMN notify_level TEXT;
ALTER TABLE users ADD COLUMN status_expires_at INTEGER;
`

/** v6: 메신저 2차 (예약 전송, 리마인더, 사용자 그룹, 커스텀 이모지, 투표) */
export const schemaV6 = `
CREATE TABLE IF NOT EXISTS scheduled_messages (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  parent_id TEXT,
  text TEXT NOT NULL DEFAULT '',
  file_ids TEXT,                                 -- JSON array
  send_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  sent_message_id TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_sched_due ON scheduled_messages(sent_at, send_at);
CREATE INDEX IF NOT EXISTS idx_sched_user ON scheduled_messages(user_id, sent_at);

-- 리마인더 (/remind, 메시지 "나중에 알림")
CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  message_id TEXT,
  remind_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  fired_at INTEGER,
  done_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_rem_due ON reminders(fired_at, remind_at);
CREATE INDEX IF NOT EXISTS idx_rem_user ON reminders(user_id, done_at);

-- 사용자 그룹 (@디자인팀 멘션 → <!subteam^ID>)
CREATE TABLE IF NOT EXISTS user_groups (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_group_members (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_ugm_user ON user_group_members(user_id);

-- 커스텀 이모지 (:name:)
CREATE TABLE IF NOT EXISTS custom_emoji (
  name TEXT PRIMARY KEY,
  file TEXT NOT NULL,                            -- data/emoji 아래 파일 이름
  created_by TEXT,
  created_at INTEGER NOT NULL
);

-- 투표 (messages.meta.poll 에 질문·보기, 표는 여기)
CREATE TABLE IF NOT EXISTS poll_votes (
  message_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  option_idx INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, option_idx)
);
`

/** v7: 보안·관리 (2단계 인증, SSO, 게시 권한, 보관 기간) + 캔버스·리스트·워크플로 */
export const schemaV7 = `
ALTER TABLE users ADD COLUMN totp_secret TEXT;             -- encryptSecret() 로 암호화
ALTER TABLE users ADD COLUMN totp_enabled_at INTEGER;
ALTER TABLE users ADD COLUMN totp_backup TEXT;             -- JSON: 백업 코드 sha256 목록 (쓰면 지움)
ALTER TABLE users ADD COLUMN sso_sub TEXT;                 -- OIDC issuer|sub
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_sso ON users(sso_sub) WHERE sso_sub IS NOT NULL;

-- 비밀번호는 맞고 2단계 코드를 기다리는 로그인
CREATE TABLE IF NOT EXISTS login_challenges (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

-- OIDC 로그인 진행 중 상태 (state, nonce, PKCE)
CREATE TABLE IF NOT EXISTS sso_states (
  state TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  verifier TEXT NOT NULL,
  return_to TEXT,
  created_at INTEGER NOT NULL
);

-- everyone | admins (관리자만 글쓰기) | admins_threads (관리자만 글쓰기, 스레드 답글은 누구나)
ALTER TABLE channels ADD COLUMN posting TEXT NOT NULL DEFAULT 'everyone';
-- 채널별 메시지 보관 일수 (NULL = 전사 설정, 0 = 무기한)
ALTER TABLE channels ADD COLUMN retention_days INTEGER;

-- 채널 캔버스 (채널마다 문서 하나)
CREATE TABLE IF NOT EXISTS canvases (
  channel_id TEXT PRIMARY KEY,
  content TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);

-- 채널 리스트 (할 일·요청 목록)
CREATE TABLE IF NOT EXISTS list_items (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  title TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'todo',               -- todo | doing | done
  assignee_id TEXT,
  due_date TEXT,                                     -- YYYY-MM-DD
  position REAL NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  done_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_list_channel ON list_items(channel_id, position);

-- 워크플로 (트리거 → 단계들)
CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  trigger TEXT NOT NULL,                             -- JSON
  steps TEXT NOT NULL,                               -- JSON 배열
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_run_at INTEGER,
  run_count INTEGER NOT NULL DEFAULT 0,
  next_run_at INTEGER                                -- 예약 트리거
);
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL,                              -- ok | error
  log TEXT
);
CREATE INDEX IF NOT EXISTS idx_wfruns ON workflow_runs(workflow_id, started_at);
`

export const schemaV8 = `
CREATE TABLE goals (
  id TEXT PRIMARY KEY,
  ownerId TEXT NOT NULL,
  title TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  horizon TEXT NOT NULL,
  date TEXT NOT NULL,
  parentId TEXT,
  done INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_goals_owner ON goals(ownerId);
`

export const schemaV9 = `
ALTER TABLE goals ADD COLUMN onCalendar INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_goals_calendar ON goals(ownerId,date) WHERE horizon='day' AND onCalendar=1;
`

export const schemaV10 = `
ALTER TABLE goals ADD COLUMN startTime TEXT;
ALTER TABLE goals ADD COLUMN endTime TEXT;
ALTER TABLE goals ADD COLUMN repeatRule TEXT NOT NULL DEFAULT 'none';
ALTER TABLE goals ADD COLUMN repeatUntil TEXT;
ALTER TABLE goals ADD COLUMN boardId TEXT;
ALTER TABLE goals ADD COLUMN channelId TEXT;
ALTER TABLE goals ADD COLUMN threadId TEXT;
CREATE TABLE goal_boards (id TEXT PRIMARY KEY, ownerId TEXT NOT NULL, name TEXT NOT NULL, UNIQUE(ownerId,name));
CREATE TABLE goal_preferences (ownerId TEXT PRIMARY KEY, calendarDefault INTEGER NOT NULL DEFAULT 0);
CREATE TABLE goal_completions (goalId TEXT NOT NULL, date TEXT NOT NULL, PRIMARY KEY(goalId,date));
CREATE INDEX idx_goals_channel ON goals(channelId) WHERE channelId IS NOT NULL;
`

export const schemaV11 = `
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, blocks TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1, resolved INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL
);
CREATE TABLE artifact_channels (
  artifact TEXT NOT NULL, channel TEXT NOT NULL, PRIMARY KEY (artifact,channel)
);
CREATE INDEX artifact_channels_channel ON artifact_channels(channel,artifact);
CREATE TABLE artifact_comments (
  id TEXT PRIMARY KEY, artifact TEXT NOT NULL, block TEXT, author TEXT NOT NULL,
  text TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
);
CREATE INDEX artifact_comments_doc ON artifact_comments(artifact,created);
`

/** v12: 네이티브 앱 푸시 기기 (중계 서버 naslack-push 를 거쳐 APNs/FCM 으로). 웹 푸시의 push_subscriptions 와 따로 */
export const schemaV12 = `
-- 앱이 로그인 세션으로 등록한다. key 는 앱이 이 서버용으로 만든 32바이트 기기 키 (base64url) — 알림 내용을 이 키로 암호화한다
-- origin 은 앱이 등록할 때 접속한 서버 주소 (암호문의 o). env 는 APNs production/sandbox
CREATE TABLE IF NOT EXISTS push_devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  key TEXT NOT NULL,
  platform TEXT NOT NULL,
  env TEXT NOT NULL DEFAULT 'production',
  app_version TEXT,
  label TEXT,
  origin TEXT,
  created_at INTEGER NOT NULL,
  last_success_at INTEGER,
  fail_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_push_devices_user ON push_devices(user_id);
`
