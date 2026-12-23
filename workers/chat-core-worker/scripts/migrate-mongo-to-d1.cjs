#!/usr/bin/env node
/**
 * Migrador idempotente MongoDB (`chat-multiservicio`) -> Cloudflare D1 (`chat-core-preview` / `chat-core-prod`).
 *
 * Uso:
 *   MONGODB_URI="mongodb://..." D1_DB_NAME="chat-core-preview" node scripts/migrate-mongo-to-d1.js [--seed-only]
 *
 * Conserva exactamente los mismos ObjectIds hex de 24 caracteres como TEXT PRIMARY KEY.
 * Usa `INSERT OR IGNORE` por lotes, así que se puede re-ejecutar sin duplicar datos.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { MongoClient } = require('../../../node_modules/mongodb');

const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || 'f284cf099d76922cf6981a8425350f7b';
const D1_DB_NAME = process.env.D1_DB_NAME || 'chat-core-preview';
const MONGO_DB_NAME = process.env.MONGO_DB_NAME || 'chat-multiservicio';
const SEED_ONLY = process.argv.includes('--seed-only');
const BATCH_SIZE = 250;

function sqlStr(v) {
  if (v === null || v === undefined) return 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}

function sqlNum(v, fallback = 'NULL') {
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : fallback;
}

function sqlIso(v) {
  if (!v) return 'NULL';
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? 'NULL' : sqlStr(d.toISOString());
}

function execSqlFile(sqlText, label) {
  if (!sqlText.trim()) return;
  const tmpFile = path.join(os.tmpdir(), `d1-mig-${Date.now()}-${Math.random().toString(36).slice(2)}.sql`);
  fs.writeFileSync(tmpFile, sqlText, 'utf8');
  try {
    execFileSync(
      'npx',
      ['wrangler', 'd1', 'execute', D1_DB_NAME, '--remote', '--yes', `--file=${tmpFile}`],
      {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
        stdio: 'pipe',
      },
    );
    console.log(`✔ ${label}`);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI es obligatorio');

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  await client.connect();
  const db = client.db(MONGO_DB_NAME);

  // 1. Platforms
  const platforms = await db.collection('platforms').find({}).toArray();
  const platSql = platforms
    .map(
      (p) =>
        `INSERT OR IGNORE INTO platforms (id, name, api_key, webhook_url, active, created_at) VALUES (${sqlStr(p._id)}, ${sqlStr(p.name)}, ${sqlStr(p.apiKey)}, ${sqlStr(p.webhookUrl || '')}, ${p.active === false ? 0 : 1}, ${sqlIso(p.createdAt || new Date())});`,
    )
    .join('\n');
  execSqlFile(platSql, `platforms (${platforms.length})`);

  // 2. Departments
  const departments = await db.collection('departments').find({}).toArray();
  const deptSql = departments
    .map(
      (d) =>
        `INSERT OR IGNORE INTO departments (id, platform_id, name, description, active, created_at) VALUES (${sqlStr(d._id)}, ${sqlStr(d.platformId)}, ${sqlStr(d.name)}, ${sqlStr(d.description || '')}, ${d.active === false ? 0 : 1}, ${sqlIso(d.createdAt || new Date())});`,
    )
    .join('\n');
  execSqlFile(deptSql, `departments (${departments.length})`);

  if (SEED_ONLY) {
    console.log('✅ Seed inicial (platforms + departments) completado en D1:', D1_DB_NAME);
    await client.close();
    return;
  }

  // 3. Conversations
  const convCursor = db.collection('conversations').find({});
  let convBatch = [];
  let convTotal = 0;
  for await (const c of convCursor) {
    convBatch.push(
      `INSERT OR IGNORE INTO conversations (id, platform_id, department_id, customer_id, customer_name, customer_phone, customer_email, external_ticket_id, status, assigned_agent_id, assigned_agent_name, last_message_at, closed_at, created_at, updated_at) VALUES (${sqlStr(c._id)}, ${sqlStr(c.platformId)}, ${sqlStr(c.departmentId || '')}, ${sqlStr(c.customerId)}, ${sqlStr(c.customerName || '')}, ${sqlStr(c.customerPhone || '')}, ${sqlStr(c.customerEmail || '')}, ${sqlStr(c.externalTicketId || '')}, ${sqlStr(c.status || 'open')}, ${sqlStr(c.assignedAgentId || '')}, ${sqlStr(c.assignedAgentName || '')}, ${sqlIso(c.lastMessageAt || c.updatedAt || c.createdAt || new Date())}, ${sqlIso(c.closedAt)}, ${sqlIso(c.createdAt || new Date())}, ${sqlIso(c.updatedAt || new Date())});`,
    );
    convTotal++;
    if (convBatch.length >= BATCH_SIZE) {
      execSqlFile(convBatch.join('\n'), `conversations (${convTotal})`);
      convBatch = [];
    }
  }
  if (convBatch.length) execSqlFile(convBatch.join('\n'), `conversations (${convTotal})`);

  // 4. Messages
  const msgCursor = db.collection('messages').find({});
  let msgBatch = [];
  let msgTotal = 0;
  for await (const m of msgCursor) {
    const att = m.attachment ? JSON.stringify(m.attachment) : null;
    msgBatch.push(
      `INSERT OR IGNORE INTO messages (id, conversation_id, external_ticket_id, customer_id, sender_type, sender_name, sender_avatar, message_type, content, attachment_json, delivery_channel, direction, read_by_customer_at, read_by_agent_at, timestamp) VALUES (${sqlStr(m._id)}, ${sqlStr(m.conversationId)}, ${sqlStr(m.externalTicketId || '')}, ${sqlStr(m.customerId || '')}, ${sqlStr(m.senderType || 'customer')}, ${sqlStr(m.senderName || '')}, ${sqlStr(m.senderAvatar || '')}, ${sqlStr(m.messageType || 'text')}, ${sqlStr(m.content || '')}, ${att ? sqlStr(att) : 'NULL'}, ${sqlStr(m.deliveryChannel || 'ws')}, ${sqlStr(m.direction || '')}, ${sqlIso(m.readByCustomerAt)}, ${sqlIso(m.readByAgentAt)}, ${sqlIso(m.timestamp || m.createdAt || new Date())});`,
    );
    msgTotal++;
    if (msgBatch.length >= BATCH_SIZE) {
      execSqlFile(msgBatch.join('\n'), `messages (${msgTotal})`);
      msgBatch = [];
    }
  }
  if (msgBatch.length) execSqlFile(msgBatch.join('\n'), `messages (${msgTotal})`);

  // 5. Calls
  const calls = await db.collection('calls').find({}).toArray();
  const callSql = calls
    .map((c) => {
      const rec = c.recording && (c.recording.key || c.recording.url) ? JSON.stringify(c.recording) : null;
      return `INSERT OR IGNORE INTO calls (id, conversation_id, platform_id, direction, institution_code, customer_id, customer_name, customer_phone, external_ticket_id, caller_lat, caller_lng, caller_accuracy, caller_loc_updated_at, parish, false_alarm_count, agent_name, system_name, case_number, agent_id, agent_token_hash, status, push_sent, push_end_sent, push_error, invited_at, answered_at, ended_at, duration_ms, end_reason, ended_by, recording_json, created_at, updated_at) VALUES (${sqlStr(c._id)}, ${sqlStr(c.conversationId)}, ${sqlStr(c.platformId)}, ${sqlStr(c.direction || 'agent_to_citizen')}, ${sqlStr(c.institutionCode || '')}, ${sqlStr(c.customerId)}, ${sqlStr(c.customerName || '')}, ${sqlStr(c.customerPhone || '')}, ${sqlStr(c.externalTicketId || '')}, ${sqlNum(c.callerLocation?.lat)}, ${sqlNum(c.callerLocation?.lng)}, ${sqlNum(c.callerLocation?.accuracy)}, ${sqlIso(c.callerLocation?.updatedAt)}, ${sqlStr(c.parish || '')}, ${sqlNum(c.falseAlarmCount, '0')}, ${sqlStr(c.agentName || 'Agente')}, ${sqlStr(c.systemName || '')}, ${sqlStr(c.caseNumber || '')}, ${sqlStr(c.agentId || '')}, ${sqlStr(c.agentTokenHash || '')}, ${sqlStr(c.status || 'ended')}, ${c.pushSent ? 1 : 0}, ${c.pushEndSent ? 1 : 0}, ${sqlStr(c.pushError || '')}, ${sqlIso(c.invitedAt)}, ${sqlIso(c.answeredAt)}, ${sqlIso(c.endedAt)}, ${sqlNum(c.durationMs, '0')}, ${sqlStr(c.endReason || '')}, ${sqlStr(c.endedBy || '')}, ${rec ? sqlStr(rec) : 'NULL'}, ${sqlIso(c.createdAt || new Date())}, ${sqlIso(c.updatedAt || new Date())});`;
    })
    .join('\n');
  execSqlFile(callSql, `calls (${calls.length})`);

  console.log(`✅ Migración completada en D1 (${D1_DB_NAME}): ${convTotal} convs, ${msgTotal} msgs, ${calls.length} calls`);
  await client.close();
}

main().catch((e) => {
  console.error('❌ Error migración D1:', e.message);
  process.exit(1);
});
