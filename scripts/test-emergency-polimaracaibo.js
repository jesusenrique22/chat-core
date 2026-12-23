/**
 * Pruebas integrales de Emergencias Polimaracaibo (911/171) y pasarela móvil POLICE en chat-core
 * contra MongoDB en memoria y mocks de Tickets + Servicios Maracaibo.
 * Uso: node scripts/test-emergency-polimaracaibo.js
 */
const assert = require('assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { MongoMemoryServer } = require('mongodb-memory-server');
const ioClient = require('socket.io-client');

const PORT = 4099;
const TICKETS_PORT = 4098;
const SM_PORT = 4097;
const BASE = `http://127.0.0.1:${PORT}`;
const MARACAIBO_KEY = 'test_maracaibo_key_sos';
const TICKETS_KEY = 'test_tickets_key_sos';
const AGENT_SECRET = 'test_agent_secret_sos';

const CITIZEN_TOKEN = 'v3.local.ciudadano-sos';
const POLICE_TOKEN = 'v3.local.oficial-police';

const ok = (name) => console.log(`✔ ${name}`);

const fakeState = {
  tickets: new Map(),
  officerLocations: [],
  seq: 0
};

const ticketsServer = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const body = raw ? JSON.parse(raw) : {};
    const send = (status, data) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));

    if (req.headers['x-api-key'] !== TICKETS_KEY) {
      return send(401, { success: false, error: 'API Key inválida' });
    }

    if (url.pathname === '/integrations/chat-core/emergency/polimaracaibo' && req.method === 'POST') {
      const id = `pm_ticket_${++fakeState.seq}`;
      const code = `PM20261222${fakeState.seq}`;
      const ticket = {
        _id: id,
        kind: 'denuncia',
        status: 'ABIERTO',
        customerName: body.customerName,
        cedula: body.cedula,
        denuncia: {
          code,
          stage: 'nuevo',
          priority: 'critica',
          parish: 'Olegario Villalobos',
          location: body.location,
          citizen: { name: body.customerName, cedula: body.cedula, phone: body.phone || '' }
        }
      };
      fakeState.tickets.set(id, ticket);
      return send(201, {
        success: true,
        data: { ticket, reused: false, parish: 'Olegario Villalobos', falseAlarmCount: 1 }
      });
    }

    if (url.pathname === '/integrations/chat-core/police/location' && req.method === 'POST') {
      fakeState.officerLocations.push(body);
      return send(200, { success: true, data: { ok: true, lat: body.lat, lng: body.lng } });
    }

    if (url.pathname === '/integrations/chat-core/police/cases' && req.method === 'GET') {
      return send(200, {
        success: true,
        officer: { id: 'officer-1', name: 'Carlos Pérez', rank: 'Oficial', badge: 'PM-042' },
        data: [...fakeState.tickets.values()]
      });
    }

    const caseMatch = url.pathname.match(/^\/integrations\/chat-core\/police\/cases\/([^/]+)(\/([^/]+))?$/);
    if (caseMatch) {
      const id = decodeURIComponent(caseMatch[1]);
      const action = caseMatch[3];
      const ticket = fakeState.tickets.get(id);
      if (!ticket) return send(404, { success: false, error: 'Denuncia no encontrada' });
      if (!action && req.method === 'GET') {
        return send(200, {
          success: true,
          officer: { id: 'officer-1', name: 'Carlos Pérez', rank: 'Oficial', badge: 'PM-042' },
          data: ticket
        });
      }
      if (action === 'stage' && req.method === 'POST') {
        ticket.denuncia.stage = body.stage;
        return send(200, { success: true, data: ticket });
      }
      if (action === 'resolve' && req.method === 'POST') {
        ticket.denuncia.stage = 'resuelto';
        ticket.status = 'RESUELTO';
        return send(200, { success: true, data: ticket });
      }
      if (action === 'support' && req.method === 'POST') {
        return send(200, { success: true, data: { caseNumber: ticket.denuncia.code, ok: true } });
      }
    }

    return send(404, { success: false, error: `Ruta no mockeada: ${req.method} ${url.pathname}` });
  });
});

const smServer = http.createServer((req, res) => {
  const send = (status, data) =>
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  if (req.url === '/api/auth/me') {
    const auth = req.headers.authorization || '';
    if (auth === `Bearer ${CITIZEN_TOKEN}`) {
      return send(200, {
        id: 'u-cit-1',
        dni: 'V9900000',
        name: 'María Ciudadana',
        email: 'maria@example.com',
        phone: '04141234567',
        customerId: 'cust-cit-1',
        role_info: []
      });
    }
    if (auth === `Bearer ${POLICE_TOKEN}`) {
      return send(200, {
        id: 'u-pol-1',
        dni: 'V12345678',
        name: 'Carlos Pérez',
        email: 'carlos.police@example.com',
        phone: '04129998877',
        customerId: 'cust-pol-1',
        role_info: [{ servicio: 'POLICE', role: 'fiscal', role_level: 2 }]
      });
    }
    return send(401, { message: 'Token inválido' });
  }
  if (req.url === '/api/calls/emergency-policy') {
    return send(200, {
      sosEnabled: true,
      cooldownSeconds: 30,
      reuseWindowMinutes: 10,
      maxNewCallsPerHour: 5,
      dispatchPushEnabled: true
    });
  }
  if (req.url === '/api/calls/push') {
    return send(200, { sent: { ios: false, android: true } });
  }
  return send(404, {});
});

async function waitForHealth(url) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${url}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('chat-core no respondió /health a tiempo');
}

async function reqJson(url, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function onceEvent(socket, event, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timeout esperando ${event}`)), timeoutMs);
    socket.once(event, (payload) => {
      clearTimeout(t);
      resolve(payload);
    });
  });
}

async function run() {
  const mongod = await MongoMemoryServer.create();
  await new Promise((r) => ticketsServer.listen(TICKETS_PORT, '127.0.0.1', r));
  await new Promise((r) => smServer.listen(SM_PORT, '127.0.0.1', r));

  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      CHAT_CORE_SKIP_DOTENV: 'true',
      NODE_ENV: 'test',
      PORT: String(PORT),
      MONGODB_URI: mongod.getUri(),
      REDIS_URL: '',
      CORS_ALLOW_LAN: 'false',
      CORS_ALLOW_ALL: 'true',
      BUCKET_UPLOAD_URL: 'http://127.0.0.1:9/upload',
      BUCKET_API_KEY: 'x',
      MARACAIBO_API_KEY: MARACAIBO_KEY,
      NOTIFICATIONS_API_KEY: TICKETS_KEY,
      TICKETS_API_URL: `http://127.0.0.1:${TICKETS_PORT}`,
      NOTIFICATIONS_API_URL: `http://127.0.0.1:${TICKETS_PORT}/notifications/ticket`,
      SM_AUTH_ME_URL: `http://127.0.0.1:${SM_PORT}/api/auth/me`,
      CALLS_PUSH_URL: `http://127.0.0.1:${SM_PORT}/api/calls/push`,
      CALLS_PUSH_KEY: 'push-key-test',
      AGENT_TOKEN_SECRET: AGENT_SECRET,
      CLIENT_TOKEN_SECRET: ''
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let logs = '';
  proc.stdout.on('data', (d) => (logs += d.toString()));
  proc.stderr.on('data', (d) => (logs += d.toString()));

  const sockets = [];
  try {
    await waitForHealth(BASE);
    ok('chat-core iniciado en memoria');

    // 1. Conectar 2 operadores a la Sala Situacional Polimaracaibo (`sala-PM`)
    const op1 = ioClient(`${BASE}/agent`, {
      auth: { apiKey: TICKETS_KEY, agentName: 'Operador Central 1' },
      transports: ['websocket']
    });
    const op2 = ioClient(`${BASE}/agent`, {
      auth: { apiKey: TICKETS_KEY, agentName: 'Operador Central 2' },
      transports: ['websocket']
    });
    sockets.push(op1, op2);
    await Promise.all([onceEvent(op1, 'connect'), onceEvent(op2, 'connect')]);

    const join1 = await op1.emitWithAck('join_sala', { institutionCode: 'PM' });
    const join2 = await op2.emitWithAck('join_sala', { institutionCode: 'PM' });
    assert.strictEqual(join1.success, true);
    assert.strictEqual(join2.salaRoom, 'sala-PM');
    ok('dos operadores conectados a sala-PM');

    // 2. Ciudadano inicia llamada SOS a Polimaracaibo con GPS
    const sosRes = await reqJson(`${BASE}/api/integrations/emergency/polimaracaibo/call`, {
      method: 'POST',
      headers: { 'X-Api-Key': MARACAIBO_KEY, Authorization: `Bearer ${CITIZEN_TOKEN}` },
      body: { location: { lat: 10.6666, lng: -71.6124, accuracy: 8 } }
    });
    assert.strictEqual(sosRes.status, 201, JSON.stringify(sosRes.data));
    assert.strictEqual(sosRes.data.mode, 'call');
    assert.strictEqual(sosRes.data.direction, 'citizen_to_sala');
    assert.strictEqual(sosRes.data.institutionCode, 'PM');
    assert.ok(sosRes.data.callId && sosRes.data.ticketId && sosRes.data.conversationId);
    assert.ok(Array.isArray(sosRes.data.iceServers) && sosRes.data.iceServers.length > 0);
    const { callId, ticketId, caseNumber } = sosRes.data;
    ok(`ciudadano creó llamada SOS (${caseNumber})`);

    // 3. Ciudadano conecta socket /client y emite call_dial → ambos operadores reciben sala_call_incoming
    const citSocket = ioClient(`${BASE}/client`, {
      auth: { apiKey: MARACAIBO_KEY, token: CITIZEN_TOKEN, ticketId },
      transports: ['websocket']
    });
    sockets.push(citSocket);
    await onceEvent(citSocket, 'connect');

    const incomingP1 = onceEvent(op1, 'sala_call_incoming');
    const incomingP2 = onceEvent(op2, 'sala_call_incoming');
    const dialAck = await citSocket.emitWithAck('call_dial', { callId });
    assert.strictEqual(dialAck.success, true);
    assert.strictEqual(dialAck.operatorsOnline, 2);

    const [inc1, inc2] = await Promise.all([incomingP1, incomingP2]);
    assert.strictEqual(inc1.callId, callId);
    assert.strictEqual(inc2.caseNumber, caseNumber);
    assert.strictEqual(inc1.falseAlarmCount, 1);
    ok('sala_call_incoming recibido en tiempo real por ambos operadores');

    // 4. Carrera atómica: ambos operadores intentan contestar al mismo tiempo
    const acceptedOnCitizen = onceEvent(citSocket, 'call_accepted');
    const claimedOnLoser = Promise.race([
      onceEvent(op1, 'sala_call_claimed').then((d) => ({ who: 'op1', d })),
      onceEvent(op2, 'sala_call_claimed').then((d) => ({ who: 'op2', d }))
    ]);
    const [claim1, claim2] = await Promise.all([
      op1.emitWithAck('sala_call_claim', { callId, agentName: 'Operador Central 1' }),
      op2.emitWithAck('sala_call_claim', { callId, agentName: 'Operador Central 2' })
    ]);
    assert.strictEqual(Boolean(claim1.success) !== Boolean(claim2.success), true, 'exactamente un operador debe ganar');
    const winner = claim1.success ? op1 : op2;
    const accepted = await acceptedOnCitizen;
    assert.strictEqual(accepted.callId, callId);
    const silenced = await claimedOnLoser;
    assert.strictEqual(silenced.d.callId, callId);
    ok('claim atómico: exactamente 1 operador contesta y el otro se silencia');

    // 5. Señalización WebRTC bidireccional (Offer ciudadano → operador, Answer operador → ciudadano)
    const offerAtOp = onceEvent(winner, 'call_signal');
    citSocket.emit('call_signal', { callId, data: { type: 'offer', sdp: 'v=0-offer' } });
    assert.strictEqual((await offerAtOp).data.sdp, 'v=0-offer');

    const answerAtCit = onceEvent(citSocket, 'call_signal');
    winner.emit('call_signal', { callId, data: { type: 'answer', sdp: 'v=0-answer' } });
    assert.strictEqual((await answerAtCit).data.sdp, 'v=0-answer');
    ok('señalización WebRTC bidireccional operativa');

    // 6. Live GPS breadcrumb durante la llamada
    const locUpdate = onceEvent(winner, 'call_location_updated');
    citSocket.emit('call_location_update', { callId, lat: 10.67, lng: -71.615, accuracy: 6 });
    const locEvt = await locUpdate;
    assert.strictEqual(locEvt.location.lat, 10.67);
    ok('actualización GPS en vivo durante la llamada');

    // Colgar llamada SOS
    const endAck = await winner.emitWithAck('call_end', { callId });
    assert.strictEqual(endAck.success, true);

    // 7. Seguridad de pasarela POLICE: ciudadano común recibe 403
    const forbiddenRes = await reqJson(`${BASE}/api/integrations/police/cases`, {
      headers: { 'X-Api-Key': MARACAIBO_KEY, Authorization: `Bearer ${CITIZEN_TOKEN}` }
    });
    assert.strictEqual(forbiddenRes.status, 403);
    ok('ciudadano sin rol POLICE bloqueado con 403');

    // 8. Oficial POLICE envía GPS, obtiene casos, obtiene token /agent y llama al ciudadano
    const gpsRes = await reqJson(`${BASE}/api/integrations/police/location`, {
      method: 'POST',
      headers: { 'X-Api-Key': MARACAIBO_KEY, Authorization: `Bearer ${POLICE_TOKEN}` },
      body: { lat: 10.665, lng: -71.611, accuracy: 5 }
    });
    assert.strictEqual(gpsRes.status, 200);
    assert.strictEqual(fakeState.officerLocations.length, 1);

    const agentTokRes = await reqJson(`${BASE}/api/integrations/police/agent-token`, {
      headers: { 'X-Api-Key': MARACAIBO_KEY, Authorization: `Bearer ${POLICE_TOKEN}` }
    });
    assert.strictEqual(agentTokRes.status, 200);
    assert.ok(agentTokRes.data.token);

    const offCallRes = await reqJson(`${BASE}/api/integrations/police/cases/${ticketId}/call`, {
      method: 'POST',
      headers: { 'X-Api-Key': MARACAIBO_KEY, Authorization: `Bearer ${POLICE_TOKEN}` }
    });
    assert.strictEqual(offCallRes.status, 201, JSON.stringify(offCallRes.data));
    assert.strictEqual(offCallRes.data.direction, 'officer_to_citizen');
    assert.ok(offCallRes.data.agentToken && offCallRes.data.callId);
    ok('oficial POLICE transmite GPS, obtiene token /agent e inicia llamada WebRTC al ciudadano');

    console.log('\n✅ TODAS LAS PRUEBAS DE EMERGENCIA POLIMARACAIBO EN CHAT-CORE PASARON');
  } catch (err) {
    console.error('\n❌ FALLO EN PRUEBAS:', err);
    console.error('--- LOGS CHAT-CORE ---\n', logs);
    process.exitCode = 1;
  } finally {
    sockets.forEach((s) => s.disconnect());
    proc.kill('SIGTERM');
    ticketsServer.close();
    smServer.close();
    await mongod.stop();
  }
}

run();
