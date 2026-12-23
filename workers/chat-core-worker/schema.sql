-- Esquema SQLite para Cloudflare D1 (reemplazo completo de MongoDB chat-multiservicio)
-- Conserva los mismos IDs hexadecimales de 24 caracteres para 100% compatibilidad con ticketsotravez.

CREATE TABLE IF NOT EXISTS platforms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  api_key TEXT NOT NULL UNIQUE,
  webhook_url TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY,
  platform_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_departments_platform ON departments(platform_id);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  platform_id TEXT NOT NULL,
  department_id TEXT DEFAULT '',
  customer_id TEXT NOT NULL,
  customer_name TEXT DEFAULT '',
  customer_phone TEXT DEFAULT '',
  customer_email TEXT DEFAULT '',
  external_ticket_id TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  assigned_agent_id TEXT DEFAULT '',
  assigned_agent_name TEXT DEFAULT '',
  last_message_at TEXT NOT NULL,
  closed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conv_ticket ON conversations(external_ticket_id);
CREATE INDEX IF NOT EXISTS idx_conv_customer ON conversations(platform_id, customer_id, status);
CREATE INDEX IF NOT EXISTS idx_conv_last_msg ON conversations(last_message_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  external_ticket_id TEXT DEFAULT '',
  customer_id TEXT DEFAULT '',
  sender_type TEXT NOT NULL, -- 'customer' | 'agent' | 'system'
  sender_name TEXT DEFAULT '',
  sender_avatar TEXT DEFAULT '',
  message_type TEXT NOT NULL DEFAULT 'text', -- 'text' | 'image' | 'audio' | 'file'
  content TEXT DEFAULT '',
  attachment_json TEXT, -- JSON { url, mimeType, sizeBytes, fileName, durationMs }
  delivery_channel TEXT DEFAULT 'ws',
  direction TEXT DEFAULT '',
  read_by_customer_at TEXT,
  read_by_agent_at TEXT,
  timestamp TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_msg_conv_ts ON messages(conversation_id, timestamp ASC);
CREATE INDEX IF NOT EXISTS idx_msg_ticket_ts ON messages(external_ticket_id, timestamp ASC);

CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  platform_id TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'agent_to_citizen', -- 'agent_to_citizen' | 'citizen_to_sala' | 'officer_to_citizen'
  institution_code TEXT DEFAULT '',
  customer_id TEXT NOT NULL,
  customer_name TEXT DEFAULT '',
  customer_phone TEXT DEFAULT '',
  external_ticket_id TEXT DEFAULT '',
  caller_lat REAL,
  caller_lng REAL,
  caller_accuracy REAL,
  caller_loc_updated_at TEXT,
  parish TEXT DEFAULT '',
  false_alarm_count INTEGER NOT NULL DEFAULT 0,
  agent_name TEXT DEFAULT 'Agente',
  system_name TEXT DEFAULT '',
  case_number TEXT DEFAULT '',
  agent_id TEXT DEFAULT '',
  agent_token_hash TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ringing', -- 'ringing' | 'active' | 'ended' | 'missed' | 'rejected' | 'cancelled'
  push_sent INTEGER NOT NULL DEFAULT 0,
  push_end_sent INTEGER NOT NULL DEFAULT 0,
  push_error TEXT DEFAULT '',
  invited_at TEXT,
  answered_at TEXT,
  ended_at TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  end_reason TEXT DEFAULT '',
  ended_by TEXT DEFAULT '',
  sfu_app_id TEXT DEFAULT '',
  sfu_system_session_id TEXT DEFAULT '',
  sfu_system_track_name TEXT DEFAULT 'system-audio',
  recording_json TEXT, -- JSON { storage, bucket, key, url, mimeType, sizeBytes, durationMs, uploadedAt }
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_calls_ticket ON calls(external_ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_calls_customer_status ON calls(platform_id, customer_id, status);
CREATE INDEX IF NOT EXISTS idx_calls_sala_ringing ON calls(direction, institution_code, status, created_at DESC);

CREATE TABLE IF NOT EXISTS call_participants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL,
  role TEXT NOT NULL, -- 'citizen' | 'operator' | 'officer'
  socket_id TEXT DEFAULT '',
  user_id TEXT DEFAULT '',
  display_name TEXT DEFAULT '',
  session_id TEXT DEFAULT '',
  track_name TEXT DEFAULT 'audio',
  joined_at TEXT NOT NULL,
  left_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_call_part_call ON call_participants(call_id);
