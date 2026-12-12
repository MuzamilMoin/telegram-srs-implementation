-- Telegram re-engineering: PostgreSQL schema (Design tab D3).
-- Business rules live in CHECK / UNIQUE / FK constraints so no service can break them.
-- Users, basic groups, channels and private chats share one id sequence, so a peer id is unique across kinds.

CREATE SEQUENCE IF NOT EXISTS peer_seq START 1000;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT PRIMARY KEY DEFAULT nextval('peer_seq'),
  phone VARCHAR(16) UNIQUE,
  first_name VARCHAR(64) NOT NULL CHECK (length(first_name) >= 1),
  last_name VARCHAR(64),
  bio VARCHAR(140),
  birthday DATE,
  country VARCHAR(2),
  is_bot BOOLEAN NOT NULL DEFAULT false,
  premium_until TIMESTAMPTZ,
  emoji_status BIGINT,
  account_ttl_days INT NOT NULL DEFAULT 365 CHECK (account_ttl_days IN (30, 90, 180, 365)),
  personal_channel_id BIGINT,
  last_seen TIMESTAMPTZ,
  default_history_ttl INT NOT NULL DEFAULT 0 CHECK (default_history_ttl IN (0, 86400, 604800, 2678400)),
  hide_sponsored BOOLEAN NOT NULL DEFAULT false,
  archive_non_contacts BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL,
  CHECK (is_bot OR phone IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS sessions (
  token VARCHAR(64) PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  device VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL,
  last_active TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS login_codes (
  code_hash VARCHAR(32) PRIMARY KEY,
  phone VARCHAR(16) NOT NULL,
  code VARCHAR(5) NOT NULL,
  attempts INT NOT NULL DEFAULT 0 CHECK (attempts <= 5),
  verified BOOLEAN NOT NULL DEFAULT false,
  used BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_logins (
  token VARCHAR(64) PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  srp_server_secret TEXT,
  srp_server_public TEXT,
  recovery_code VARCHAR(6),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS password_settings (
  user_id BIGINT PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  srp_salt TEXT NOT NULL,
  srp_verifier TEXT NOT NULL,
  hint VARCHAR(64),
  recovery_email VARCHAR(255)
);

CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  public_key TEXT NOT NULL,
  sign_count BIGINT NOT NULL DEFAULT 0,
  name VARCHAR(64)
);

CREATE TABLE IF NOT EXISTS passkey_challenges (
  challenge TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL,
  used BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS usernames (
  username VARCHAR(32) PRIMARY KEY CHECK (username ~ '^[a-z][a-z0-9_]{4,31}$'),
  peer_id BIGINT NOT NULL,
  collectible BOOLEAN NOT NULL DEFAULT false,
  active BOOLEAN NOT NULL DEFAULT true,
  sort_order INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS profile_photos (
  id BIGSERIAL PRIMARY KEY,
  peer_id BIGINT NOT NULL,
  storage_key TEXT NOT NULL,
  is_video BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS contacts (
  user_id BIGINT REFERENCES users ON DELETE CASCADE,
  contact_id BIGINT REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY (user_id, contact_id)
);

CREATE TABLE IF NOT EXISTS blocks (
  user_id BIGINT REFERENCES users ON DELETE CASCADE,
  blocked_id BIGINT REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY (user_id, blocked_id)
);

CREATE TABLE IF NOT EXISTS privacy_rules (
  user_id BIGINT REFERENCES users ON DELETE CASCADE,
  key VARCHAR(24) CHECK (key IN ('phone','last_seen','photo','forwards','calls','p2p','chat_invite','voice','messages','bio','birthday','gifts')),
  base VARCHAR(10) NOT NULL CHECK (base IN ('everybody','contacts','nobody')),
  always_ids BIGINT[] NOT NULL DEFAULT '{}',
  never_ids BIGINT[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (user_id, key)
);

-- Private chat between two users (user_a <= user_b; a = b is Saved Messages).
CREATE TABLE IF NOT EXISTS private_chats (
  id BIGINT PRIMARY KEY DEFAULT nextval('peer_seq'),
  user_a BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  user_b BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  ttl_period INT NOT NULL DEFAULT 0,
  UNIQUE (user_a, user_b),
  CHECK (user_a <= user_b)
);

CREATE TABLE IF NOT EXISTS chats (
  id BIGINT PRIMARY KEY DEFAULT nextval('peer_seq'),
  title VARCHAR(128) NOT NULL CHECK (length(title) >= 1),
  creator_id BIGINT REFERENCES users ON DELETE SET NULL,
  participants_count INT NOT NULL DEFAULT 0 CHECK (participants_count <= 200),
  default_banned_rights INT NOT NULL DEFAULT 0,
  ttl_period INT NOT NULL DEFAULT 0,
  migrated_to BIGINT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS channels (
  id BIGINT PRIMARY KEY DEFAULT nextval('peer_seq'),
  title VARCHAR(128) NOT NULL CHECK (length(title) >= 1),
  about VARCHAR(255),
  creator_id BIGINT REFERENCES users ON DELETE SET NULL,
  broadcast BOOLEAN NOT NULL,
  megagroup BOOLEAN NOT NULL,
  forum BOOLEAN NOT NULL DEFAULT false,
  slowmode_seconds INT NOT NULL DEFAULT 0 CHECK (slowmode_seconds IN (0, 10, 30, 60, 300, 900, 3600)),
  antispam BOOLEAN NOT NULL DEFAULT false,
  signatures BOOLEAN NOT NULL DEFAULT false,
  noforwards BOOLEAN NOT NULL DEFAULT false,
  linked_chat_id BIGINT REFERENCES channels,
  default_banned_rights INT NOT NULL DEFAULT 0,
  available_reactions TEXT[],
  boost_level INT NOT NULL DEFAULT 0,
  ttl_period INT NOT NULL DEFAULT 0,
  participants_count INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL,
  CHECK (broadcast <> megagroup),
  CHECK (NOT (forum AND broadcast)),
  CHECK (megagroup = false OR participants_count <= 200000)
);

CREATE TABLE IF NOT EXISTS participants (
  peer_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  role VARCHAR(10) NOT NULL CHECK (role IN ('creator','admin','member','restricted','banned','left')),
  admin_rights INT NOT NULL DEFAULT 0,
  banned_rights INT NOT NULL DEFAULT 0,
  banned_until TIMESTAMPTZ,
  promoted_by BIGINT,
  rank VARCHAR(16),
  anonymous BOOLEAN NOT NULL DEFAULT false,
  last_send_at TIMESTAMPTZ,
  joined_at TIMESTAMPTZ NOT NULL,
  invite_link VARCHAR(64),
  PRIMARY KEY (peer_id, user_id)
);

CREATE TABLE IF NOT EXISTS forum_topics (
  channel_id BIGINT REFERENCES channels ON DELETE CASCADE,
  id INT,
  title VARCHAR(128) NOT NULL,
  icon_emoji_id BIGINT,
  closed BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (channel_id, id)
);

CREATE TABLE IF NOT EXISTS invite_links (
  link VARCHAR(64) PRIMARY KEY,
  peer_id BIGINT NOT NULL,
  admin_id BIGINT REFERENCES users ON DELETE SET NULL,
  title VARCHAR(32),
  expire_at TIMESTAMPTZ,
  usage_limit INT CHECK (usage_limit BETWEEN 1 AND 99999),
  usage INT NOT NULL DEFAULT 0,
  request_needed BOOLEAN NOT NULL DEFAULT false,
  revoked BOOLEAN NOT NULL DEFAULT false,
  CHECK (usage_limit IS NULL OR usage <= usage_limit),
  CHECK (NOT (request_needed AND usage_limit IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS join_requests (
  peer_id BIGINT,
  user_id BIGINT REFERENCES users ON DELETE CASCADE,
  link VARCHAR(64) REFERENCES invite_links,
  requested_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (peer_id, user_id)
);

CREATE TABLE IF NOT EXISTS media (
  id BIGSERIAL PRIMARY KEY,
  owner_id BIGINT,
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('photo','video','document','voice','round','sticker','gif','geo','geo_live','contact','poll','paid')),
  storage_key TEXT,
  mime VARCHAR(64),
  file_name VARCHAR(255),
  size_bytes BIGINT CHECK (size_bytes <= 4294967296),
  duration INT,
  width INT,
  height INT,
  fps SMALLINT,
  waveform TEXT,
  spoiler BOOLEAN NOT NULL DEFAULT false,
  compressed BOOLEAN NOT NULL DEFAULT false,
  premium BOOLEAN NOT NULL DEFAULT false,
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  live_until TIMESTAMPTZ,
  vcard TEXT,
  contact JSONB,
  stars_price INT CHECK (stars_price IS NULL OR stars_price BETWEEN 1 AND 2500),
  paid_items BIGINT[],
  transcription TEXT,
  CHECK (kind <> 'paid' OR stars_price IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS messages (
  peer_id BIGINT NOT NULL,
  id INT NOT NULL,
  from_id BIGINT NOT NULL,
  random_id BIGINT,
  text VARCHAR(4096) NOT NULL DEFAULT '',
  entities JSONB NOT NULL DEFAULT '[]',
  media_id BIGINT REFERENCES media,
  action JSONB,
  reply_to_id INT,
  quote_text TEXT,
  fwd_from_peer BIGINT,
  fwd_from_msg INT,
  fwd_hidden BOOLEAN NOT NULL DEFAULT false,
  via_bot_id BIGINT,
  reply_markup JSONB,
  topic_id INT,
  silent BOOLEAN NOT NULL DEFAULT false,
  schedule_date TIMESTAMPTZ,
  published BOOLEAN NOT NULL DEFAULT true,
  edit_date TIMESTAMPTZ,
  ttl_period INT NOT NULL DEFAULT 0,
  views INT NOT NULL DEFAULT 0,
  forwards INT NOT NULL DEFAULT 0,
  post_author VARCHAR(64),
  anonymous BOOLEAN NOT NULL DEFAULT false,
  pinned BOOLEAN NOT NULL DEFAULT false,
  deleted BOOLEAN NOT NULL DEFAULT false,
  hidden_for BIGINT[] NOT NULL DEFAULT '{}',
  date TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (peer_id, id),
  UNIQUE (from_id, random_id)
);

CREATE TABLE IF NOT EXISTS dialogs (
  user_id BIGINT REFERENCES users ON DELETE CASCADE,
  peer_id BIGINT,
  folder_id INT NOT NULL DEFAULT 0 CHECK (folder_id IN (0, 1)),
  pinned BOOLEAN NOT NULL DEFAULT false,
  muted_until TIMESTAMPTZ,
  read_inbox_max_id INT NOT NULL DEFAULT 0,
  read_outbox_max_id INT NOT NULL DEFAULT 0,
  unread_count INT NOT NULL DEFAULT 0,
  top_message INT NOT NULL DEFAULT 0,
  last_message_at TIMESTAMPTZ,
  last_away_at TIMESTAMPTZ,
  PRIMARY KEY (user_id, peer_id)
);

CREATE TABLE IF NOT EXISTS reactions (
  peer_id BIGINT,
  msg_id INT,
  user_id BIGINT,
  reaction VARCHAR(64),
  stars INT NOT NULL DEFAULT 0 CHECK (stars >= 0),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (peer_id, msg_id, user_id, reaction)
);

CREATE TABLE IF NOT EXISTS saved_tags (
  user_id BIGINT,
  reaction VARCHAR(64),
  title VARCHAR(12),
  PRIMARY KEY (user_id, reaction)
);

CREATE TABLE IF NOT EXISTS polls (
  media_id BIGINT PRIMARY KEY REFERENCES media,
  question VARCHAR(255) NOT NULL,
  anonymous BOOLEAN NOT NULL DEFAULT true,
  multiple BOOLEAN NOT NULL DEFAULT false,
  quiz BOOLEAN NOT NULL DEFAULT false,
  solution TEXT,
  closed BOOLEAN NOT NULL DEFAULT false,
  close_date TIMESTAMPTZ,
  CHECK (NOT (quiz AND multiple))
);

CREATE TABLE IF NOT EXISTS poll_answers (
  poll_id BIGINT REFERENCES polls,
  option SMALLINT CHECK (option BETWEEN 0 AND 11),
  text VARCHAR(100) NOT NULL,
  correct BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (poll_id, option)
);

CREATE TABLE IF NOT EXISTS poll_votes (
  poll_id BIGINT,
  user_id BIGINT,
  option SMALLINT,
  PRIMARY KEY (poll_id, user_id, option)
);

CREATE TABLE IF NOT EXISTS sticker_sets (
  id BIGSERIAL PRIMARY KEY,
  short_name VARCHAR(64) UNIQUE NOT NULL,
  title VARCHAR(64) NOT NULL,
  owner_id BIGINT REFERENCES users ON DELETE SET NULL,
  kind VARCHAR(8) NOT NULL CHECK (kind IN ('static','animated','video','emoji')),
  premium BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS stickers (
  set_id BIGINT REFERENCES sticker_sets ON DELETE CASCADE,
  media_id BIGINT REFERENCES media,
  emoji VARCHAR(16) NOT NULL,
  PRIMARY KEY (set_id, media_id)
);

CREATE TABLE IF NOT EXISTS saved_gifs (
  user_id BIGINT,
  media_id BIGINT REFERENCES media,
  saved_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, media_id)
);

CREATE TABLE IF NOT EXISTS upload_files (
  file_id VARCHAR(64) PRIMARY KEY,
  owner_id BIGINT NOT NULL,
  total_parts INT NOT NULL CHECK (total_parts BETWEEN 1 AND 8000),
  received INT[] NOT NULL DEFAULT '{}',
  size_bytes BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS transcriptions (
  user_id BIGINT,
  media_id BIGINT,
  at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, media_id)
);

CREATE TABLE IF NOT EXISTS secret_chats (
  id SERIAL PRIMARY KEY,
  admin_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  participant_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  admin_device VARCHAR(64) NOT NULL,
  participant_device VARCHAR(64),
  state VARCHAR(10) NOT NULL CHECK (state IN ('requested','ready','rekeying','discarded')),
  g_a TEXT NOT NULL,
  g_b TEXT,
  key_fingerprint VARCHAR(32),
  ttl_seconds INT NOT NULL DEFAULT 0 CHECK (ttl_seconds BETWEEN 0 AND 604800),
  msg_count INT NOT NULL DEFAULT 0,
  keyed_at TIMESTAMPTZ,
  rekey_g TEXT
);

CREATE TABLE IF NOT EXISTS encrypted_queue (
  qts SERIAL PRIMARY KEY,
  chat_id INT NOT NULL REFERENCES secret_chats ON DELETE CASCADE,
  recipient_id BIGINT NOT NULL,
  bytes TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS phone_calls (
  id BIGSERIAL PRIMARY KEY,
  caller_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  callee_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  video BOOLEAN NOT NULL DEFAULT false,
  state VARCHAR(10) NOT NULL CHECK (state IN ('waiting','exchanging','active','discarded')),
  g_a_hash TEXT NOT NULL,
  reason VARCHAR(10) CHECK (reason IN ('missed','busy','hangup','disconnect')),
  created_at TIMESTAMPTZ NOT NULL,
  started_at TIMESTAMPTZ,
  duration INT,
  p2p_allowed BOOLEAN,
  last_heartbeat TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS group_calls (
  id BIGSERIAL PRIMARY KEY,
  peer_id BIGINT NOT NULL,
  title VARCHAR(64),
  rtmp BOOLEAN NOT NULL DEFAULT false,
  stream_key VARCHAR(64) UNIQUE,
  live BOOLEAN NOT NULL DEFAULT false,
  schedule_date TIMESTAMPTZ,
  join_muted BOOLEAN NOT NULL DEFAULT false,
  active BOOLEAN NOT NULL DEFAULT true,
  participants INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS group_call_participants (
  call_id BIGINT REFERENCES group_calls ON DELETE CASCADE,
  user_id BIGINT,
  muted BOOLEAN NOT NULL,
  video BOOLEAN NOT NULL,
  presenting BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (call_id, user_id)
);

CREATE TABLE IF NOT EXISTS dialog_filters (
  user_id BIGINT REFERENCES users ON DELETE CASCADE,
  id INT CHECK (id BETWEEN 2 AND 255),
  title VARCHAR(12) NOT NULL CHECK (length(title) >= 1),
  emoticon VARCHAR(8),
  flags INT NOT NULL DEFAULT 0,
  include_peers BIGINT[] NOT NULL DEFAULT '{}',
  exclude_peers BIGINT[] NOT NULL DEFAULT '{}',
  pinned_peers BIGINT[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (user_id, id)
);

CREATE TABLE IF NOT EXISTS chatlist_invites (
  slug VARCHAR(32) PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  filter_id INT NOT NULL,
  title VARCHAR(12) NOT NULL,
  peers BIGINT[] NOT NULL
);

CREATE TABLE IF NOT EXISTS stories (
  id BIGSERIAL PRIMARY KEY,
  peer_id BIGINT NOT NULL,
  author_id BIGINT NOT NULL,
  media_id BIGINT REFERENCES media,
  caption TEXT,
  privacy VARCHAR(10) NOT NULL DEFAULT 'everybody',
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS boosts (
  user_id BIGINT NOT NULL,
  slot INT NOT NULL CHECK (slot BETWEEN 1 AND 4),
  peer_id BIGINT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  from_giveaway BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, slot)
);

CREATE TABLE IF NOT EXISTS giveaways (
  id BIGSERIAL PRIMARY KEY,
  peer_id BIGINT NOT NULL,
  prize VARCHAR(16) NOT NULL CHECK (prize IN ('premium','stars')),
  months INT,
  stars INT,
  quantity INT NOT NULL CHECK (quantity > 0),
  countries VARCHAR(2)[] NOT NULL DEFAULT '{}',
  only_new BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL,
  until_date TIMESTAMPTZ NOT NULL,
  drawn BOOLEAN NOT NULL DEFAULT false,
  winners BIGINT[] NOT NULL DEFAULT '{}',
  CHECK ((prize = 'premium' AND months IN (3, 6, 12)) OR (prize = 'stars' AND stars > 0))
);

CREATE TABLE IF NOT EXISTS bots (
  user_id BIGINT PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  owner_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  token_hash VARCHAR(64) UNIQUE NOT NULL,
  webhook_url TEXT,
  webhook_secret VARCHAR(256),
  inline_placeholder VARCHAR(64),
  commands JSONB NOT NULL DEFAULT '{}',
  menu_button JSONB,
  privacy_mode BOOLEAN NOT NULL DEFAULT true,
  next_update_id BIGINT NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS bot_updates (
  bot_id BIGINT REFERENCES bots ON DELETE CASCADE,
  update_id BIGINT,
  payload JSONB NOT NULL,
  delivered BOOLEAN NOT NULL DEFAULT false,
  attempts INT NOT NULL DEFAULT 0 CHECK (attempts <= 5),
  next_attempt_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (bot_id, update_id)
);

CREATE TABLE IF NOT EXISTS invoices (
  slug VARCHAR(32) PRIMARY KEY,
  bot_id BIGINT NOT NULL REFERENCES bots ON DELETE CASCADE,
  title VARCHAR(32) NOT NULL,
  payload VARCHAR(128) NOT NULL,
  amount INT NOT NULL CHECK (amount > 0),
  currency VARCHAR(3) NOT NULL DEFAULT 'XTR'
);

CREATE TABLE IF NOT EXISTS business_profiles (
  user_id BIGINT PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  work_hours JSONB,
  timezone VARCHAR(32),
  address TEXT,
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  greeting JSONB,
  away JSONB,
  connected_bot BIGINT REFERENCES bots ON DELETE SET NULL,
  bot_can_reply BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS quick_replies (
  user_id BIGINT REFERENCES users ON DELETE CASCADE,
  shortcut VARCHAR(32) CHECK (shortcut ~ '^[a-z0-9_]{1,32}$'),
  messages JSONB NOT NULL,
  PRIMARY KEY (user_id, shortcut)
);

CREATE TABLE IF NOT EXISTS premium_subscriptions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  store VARCHAR(8) NOT NULL,
  receipt TEXT UNIQUE NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS star_transactions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users ON DELETE CASCADE,
  peer_id BIGINT,
  amount INT NOT NULL CHECK (amount <> 0),
  reason VARCHAR(16) NOT NULL,
  charge_id BIGINT,
  msg_id INT,
  external_id TEXT UNIQUE,
  refunded BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS paid_media_purchases (
  user_id BIGINT,
  media_id BIGINT REFERENCES media,
  PRIMARY KEY (user_id, media_id)
);

CREATE TABLE IF NOT EXISTS sponsored_messages (
  id BIGSERIAL PRIMARY KEY,
  channel_id BIGINT REFERENCES channels,
  text VARCHAR(160) NOT NULL,
  url TEXT NOT NULL,
  views INT NOT NULL DEFAULT 0,
  clicks INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS admin_log (
  id BIGSERIAL PRIMARY KEY,
  peer_id BIGINT NOT NULL,
  admin_id BIGINT,
  action VARCHAR(32) NOT NULL,
  payload JSONB,
  date TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS messages_from_idx ON messages (from_id);
CREATE INDEX IF NOT EXISTS participants_user_idx ON participants (user_id);
CREATE INDEX IF NOT EXISTS star_tx_user_idx ON star_transactions (user_id);
-- Added with the anonymous-admin feature; keeps databases created before it working.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS anonymous BOOLEAN NOT NULL DEFAULT false;
