// Lógica compartilhada do controle de pulseiras.
// Recebe um cliente SQL com método query(texto, params) -> linhas (array).
// É usada pelas funções serverless (Neon) e pelos testes (PGlite).
import { randomInt, randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';

const ALFABETO = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I/L

export function gerarCodigo() {
  const bloco = () =>
    Array.from({ length: 4 }, () => ALFABETO[randomInt(ALFABETO.length)]).join('');
  return `MG-${bloco()}-${bloco()}`;
}

export async function ensureSchema(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS event_days (
      id SERIAL PRIMARY KEY,
      data DATE NOT NULL UNIQUE,
      rotulo TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'aberto'
        CHECK (status IN ('aberto','encerrado')),
      aberto_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      encerrado_em TIMESTAMPTZ
    )`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id SERIAL PRIMARY KEY,
      atracao TEXT NOT NULL,
      data_hora TIMESTAMPTZ,
      capacidade INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS wristbands (
      id SERIAL PRIMARY KEY,
      session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      codigo TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'emitida'
        CHECK (status IN ('emitida','ativada','utilizada','bloqueada')),
      nome_pessoa TEXT,
      foto_base64 TEXT,
      foto_mime TEXT,
      foto_em TIMESTAMPTZ,
      foto_apagada_em TIMESTAMPTZ,
      ativada_em TIMESTAMPTZ,
      ativada_por TEXT,
      utilizada_em TIMESTAMPTZ,
      utilizada_por TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS scans (
      id SERIAL PRIMARY KEY,
      client_event_id TEXT NOT NULL UNIQUE,
      codigo TEXT NOT NULL,
      ponto TEXT NOT NULL,
      resultado TEXT NOT NULL,
      operador TEXT,
      ocorrido_em TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_wristbands_session ON wristbands(session_id)`);
  // Migração idempotente para bancos criados antes da foto da pessoa.
  await db.query(`ALTER TABLE wristbands ADD COLUMN IF NOT EXISTS foto_base64 TEXT`);
  await db.query(`ALTER TABLE wristbands ADD COLUMN IF NOT EXISTS foto_mime TEXT`);
  await db.query(`ALTER TABLE wristbands ADD COLUMN IF NOT EXISTS foto_em TIMESTAMPTZ`);
  await db.query(`ALTER TABLE wristbands ADD COLUMN IF NOT EXISTS foto_apagada_em TIMESTAMPTZ`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_scans_codigo ON scans(codigo)`);
  // Migração idempotente dos dias do evento: sessões e scans ganham o dia;
  // sessões antigas são atribuídas ao dia da sua criação.
  await db.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS event_day_id INTEGER REFERENCES event_days(id)`);
  await db.query(`ALTER TABLE scans ADD COLUMN IF NOT EXISTS event_day_id INTEGER REFERENCES event_days(id)`);
  await db.query(`ALTER TABLE scans ADD COLUMN IF NOT EXISTS wristband_id INTEGER REFERENCES wristbands(id)`);
  await db.query(`
    INSERT INTO event_days (data, rotulo)
    SELECT d, 'Dia ' || ROW_NUMBER() OVER (ORDER BY d)
      FROM (SELECT DISTINCT (created_at AT TIME ZONE 'America/Rio_Branco')::date AS d
              FROM sessions WHERE event_day_id IS NULL) x
    ON CONFLICT (data) DO NOTHING`);
  await db.query(`
    UPDATE sessions s SET event_day_id = d.id
      FROM event_days d
     WHERE s.event_day_id IS NULL
       AND d.data = (s.created_at AT TIME ZONE 'America/Rio_Branco')::date`);
  await db.query(`
    UPDATE scans sc SET wristband_id = w.id
      FROM wristbands w
     WHERE sc.wristband_id IS NULL AND w.codigo = sc.codigo`);
  await db.query(`
    UPDATE scans sc SET event_day_id = s.event_day_id
      FROM wristbands w JOIN sessions s ON s.id = w.session_id
     WHERE sc.event_day_id IS NULL AND w.codigo = sc.codigo`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_scans_dia ON scans(event_day_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_sessions_dia ON sessions(event_day_id)`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin','operador')),
      display_name TEXT,
      active BOOLEAN NOT NULL DEFAULT true,
      must_change_password BOOLEAN NOT NULL DEFAULT false,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by TEXT
    )`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id SERIAL PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
}

// ---------- dias do evento (uma planilha e um log por dia) ----------

// Erro de regra de negócio com código para o endpoint mapear o HTTP.
function erroRegra(codigo, mensagem) {
  const e = new Error(mensagem);
  e.codigo = codigo;
  return e;
}

const fmtDataDia = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

function diaPublico(d) {
  if (!d) return null;
  return {
    id: d.id,
    data: fmtDataDia(d.data),
    rotulo: d.rotulo,
    status: d.status,
    encerrado: d.status === 'encerrado',
    abertoEm: d.aberto_em ?? null,
    encerradoEm: d.encerrado_em ?? null,
  };
}

// Data de hoje em America/Rio_Branco para o instante dado (ou agora).
async function dataHoje(db, agora) {
  const [{ hoje }] = await db.query(
    `SELECT (COALESCE($1::timestamptz, now()) AT TIME ZONE 'America/Rio_Branco')::date AS hoje`,
    [agora],
  );
  return fmtDataDia(hoje);
}

// Fecha um dia: apaga as fotos das pulseiras do dia e trava a planilha.
// O registro final do fechamento entra no log do próprio dia; depois disso,
// nada mais altera o dia encerrado.
async function fecharDiaInterno(db, dia, agora) {
  const upd = await db.query(
    `UPDATE event_days SET status='encerrado', encerrado_em = COALESCE($2::timestamptz, now())
      WHERE id=$1 AND status='aberto' RETURNING *`,
    [dia.id, agora],
  );
  if (!upd.length) return null;
  const fotos = await db.query(
    `UPDATE wristbands SET foto_base64=NULL, foto_mime=NULL,
            foto_apagada_em = COALESCE($2::timestamptz, now())
      WHERE foto_base64 IS NOT NULL
        AND session_id IN (SELECT id FROM sessions WHERE event_day_id=$1)
      RETURNING codigo`,
    [dia.id, agora],
  );
  await registrarScan(db, {
    clientEventId: `fechamento-dia-${dia.id}-${Date.now()}-${randomBytes(6).toString('hex')}`,
    codigo: 'SISTEMA-DIA', ponto: 'cron', resultado: 'dia_encerrado',
    operador: 'sistema', ocorridoEm: agora ?? new Date().toISOString(),
    eventDayId: dia.id,
  });
  return { dia: diaPublico(upd[0]), fotosApagadas: fotos.length };
}

// Rede de segurança: dia aberto com data anterior a hoje é encerrado na hora.
export async function fecharDiasVencidos(db, { agora = null } = {}) {
  const hoje = await dataHoje(db, agora);
  const vencidos = await db.query(
    `SELECT * FROM event_days WHERE status='aberto' AND data < $1 ORDER BY data`,
    [hoje],
  );
  const fechados = [];
  let fotosApagadas = 0;
  for (const dia of vencidos) {
    const r = await fecharDiaInterno(db, dia, agora);
    if (r) { fechados.push(r.dia); fotosApagadas += r.fotosApagadas; }
  }
  return { diasFechados: fechados, fotosApagadas };
}

// Dia corrente: o dia de hoje (America/Rio_Branco). Se ainda não existir,
// é criado aberto — o primeiro login do dia seguinte abre a nova planilha.
export async function diaCorrente(db, { agora = null } = {}) {
  await fecharDiasVencidos(db, { agora });
  const hoje = await dataHoje(db, agora);
  let rows = await db.query(`SELECT * FROM event_days WHERE data=$1`, [hoje]);
  if (!rows.length) {
    const [{ n }] = await db.query(`SELECT COUNT(*)::int AS n FROM event_days`);
    rows = await db.query(
      `INSERT INTO event_days (data, rotulo) VALUES ($1,$2)
       ON CONFLICT (data) DO NOTHING RETURNING *`,
      [hoje, `Dia ${n + 1}`],
    );
    if (!rows.length) rows = await db.query(`SELECT * FROM event_days WHERE data=$1`, [hoje]);
  }
  return diaPublico(rows[0]);
}

// Cron das 23h59: fecha o dia que terminou (data de hoje) e qualquer vencido.
export async function fecharDiaCorrente(db, { agora = null } = {}) {
  const hoje = await dataHoje(db, agora);
  const abertos = await db.query(
    `SELECT * FROM event_days WHERE status='aberto' AND data <= $1 ORDER BY data`,
    [hoje],
  );
  const fechados = [];
  let fotosApagadas = 0;
  for (const dia of abertos) {
    const r = await fecharDiaInterno(db, dia, agora);
    if (r) { fechados.push(r.dia); fotosApagadas += r.fotosApagadas; }
  }
  return { diasFechados: fechados, fotosApagadas };
}

// Admin cria um dia futuro com rótulo próprio (ex.: preparar o Dia 2).
export async function createEventDay(db, { data, rotulo = null, agora = null }) {
  const dataNorm = String(data || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dataNorm)) {
    return { ok: false, mensagem: 'Informe a data do dia no formato AAAA-MM-DD.' };
  }
  const hoje = await dataHoje(db, agora);
  if (dataNorm < hoje) return { ok: false, mensagem: 'Não é possível criar um dia no passado.' };
  const existente = await db.query(`SELECT * FROM event_days WHERE data=$1`, [dataNorm]);
  if (existente.length) return { ok: true, dia: diaPublico(existente[0]), existente: true };
  const [{ n }] = await db.query(`SELECT COUNT(*)::int AS n FROM event_days`);
  const rows = await db.query(
    `INSERT INTO event_days (data, rotulo) VALUES ($1,$2) RETURNING *`,
    [dataNorm, String(rotulo || '').trim() || `Dia ${n + 1}`],
  );
  return { ok: true, dia: diaPublico(rows[0]) };
}

export async function listEventDays(db, { agora = null } = {}) {
  await fecharDiasVencidos(db, { agora });
  const rows = await db.query(`
    SELECT d.*,
      (SELECT COUNT(*)::int FROM sessions s WHERE s.event_day_id = d.id) AS sessoes,
      (SELECT COUNT(*)::int FROM wristbands w JOIN sessions s ON s.id = w.session_id
        WHERE s.event_day_id = d.id) AS total,
      (SELECT COUNT(*)::int FROM wristbands w JOIN sessions s ON s.id = w.session_id
        WHERE s.event_day_id = d.id AND w.status='emitida') AS emitidas,
      (SELECT COUNT(*)::int FROM wristbands w JOIN sessions s ON s.id = w.session_id
        WHERE s.event_day_id = d.id AND w.status='ativada') AS ativadas,
      (SELECT COUNT(*)::int FROM wristbands w JOIN sessions s ON s.id = w.session_id
        WHERE s.event_day_id = d.id AND w.status='utilizada') AS utilizadas,
      (SELECT COUNT(*)::int FROM wristbands w JOIN sessions s ON s.id = w.session_id
        WHERE s.event_day_id = d.id AND w.status='bloqueada') AS bloqueadas,
      (SELECT COUNT(*)::int FROM scans sc WHERE sc.event_day_id = d.id AND sc.ponto IN ('entrada','meet')) AS escaneamentos,
      (SELECT COUNT(*)::int FROM scans sc WHERE sc.event_day_id = d.id AND sc.resultado LIKE 'negada%') AS negadas
    FROM event_days d
    ORDER BY d.data ASC`);
  return rows.map((d) => ({
    ...diaPublico(d),
    sessoes: d.sessoes, total: d.total, emitidas: d.emitidas, ativadas: d.ativadas,
    utilizadas: d.utilizadas, bloqueadas: d.bloqueadas,
    escaneamentos: d.escaneamentos, negadas: d.negadas,
  }));
}

// Pulseira com o dia da sua sessão (para as regras de outro dia/encerrado).
async function buscarPulseiraComDia(db, codigo) {
  const rows = await db.query(
    `SELECT w.*, s.event_day_id AS sessao_dia_id, s.atracao AS sessao_atracao,
            d.rotulo AS dia_rotulo, d.data AS dia_data, d.status AS dia_status
       FROM wristbands w
       JOIN sessions s ON s.id = w.session_id
       LEFT JOIN event_days d ON d.id = s.event_day_id
      WHERE w.codigo=$1`,
    [codigo],
  );
  const w = rows[0] ?? null;
  if (w) {
    w._dia = w.sessao_dia_id
      ? { id: w.sessao_dia_id, rotulo: w.dia_rotulo, data: fmtDataDia(w.dia_data), status: w.dia_status, encerrado: w.dia_status === 'encerrado' }
      : null;
  }
  return w;
}

export async function createSession(db, { atracao, dataHora = null, capacidade = null, eventDayId = null, agora = null }) {
  let dia;
  if (eventDayId) {
    await fecharDiasVencidos(db, { agora });
    const rows = await db.query(`SELECT * FROM event_days WHERE id=$1`, [eventDayId]);
    if (!rows.length) throw erroRegra('nao_encontrada', 'Dia não encontrado.');
    dia = diaPublico(rows[0]);
    if (dia.encerrado) {
      throw erroRegra('dia_encerrado', `Dia encerrado (${dia.rotulo}): a planilha está fechada e não aceita novas sessões.`);
    }
  } else {
    dia = await diaCorrente(db, { agora });
    if (dia.encerrado) {
      throw erroRegra('dia_encerrado', 'O dia de hoje já foi encerrado (23h59). Novas sessões só no próximo dia.');
    }
  }
  const rows = await db.query(
    `INSERT INTO sessions (atracao, data_hora, capacidade, event_day_id) VALUES ($1,$2,$3,$4) RETURNING *`,
    [atracao, dataHora, capacidade, dia.id],
  );
  return rows[0];
}

export async function listSessions(db, { eventDayId = null } = {}) {
  return db.query(`
    SELECT s.*, d.rotulo AS dia_rotulo, d.data AS dia_data, d.status AS dia_status,
      COUNT(w.id) FILTER (WHERE w.status='emitida')::int   AS emitidas,
      COUNT(w.id) FILTER (WHERE w.status='ativada')::int   AS ativadas,
      COUNT(w.id) FILTER (WHERE w.status='utilizada')::int AS utilizadas,
      COUNT(w.id) FILTER (WHERE w.status='bloqueada')::int AS bloqueadas,
      COUNT(w.id)::int AS total,
      (SELECT COUNT(*)::int FROM scans sc
         JOIN wristbands w2 ON w2.codigo = sc.codigo
        WHERE w2.session_id = s.id AND sc.event_day_id = s.event_day_id
          AND sc.resultado LIKE 'negada%') AS negadas
    FROM sessions s
    LEFT JOIN event_days d ON d.id = s.event_day_id
    LEFT JOIN wristbands w ON w.session_id = s.id
    WHERE ($1::int IS NULL OR s.event_day_id = $1)
    GROUP BY s.id, d.rotulo, d.data, d.status
    ORDER BY s.created_at DESC`, [eventDayId]);
}

export async function generateBatch(db, { sessionId, quantidade, agora = null }) {
  await fecharDiasVencidos(db, { agora });
  const sessao = (await db.query(
    `SELECT s.*, d.rotulo AS dia_rotulo, d.status AS dia_status
       FROM sessions s LEFT JOIN event_days d ON d.id = s.event_day_id
      WHERE s.id=$1`,
    [sessionId],
  ))[0] ?? null;
  if (!sessao) throw erroRegra('nao_encontrada', 'Sessão não encontrada.');
  if (sessao.dia_status === 'encerrado') {
    throw erroRegra('dia_encerrado', `Dia encerrado (${sessao.dia_rotulo}): a planilha está fechada e não aceita novas pulseiras.`);
  }
  const codigos = [];
  let tentativas = 0;
  while (codigos.length < quantidade && tentativas < quantidade * 5 + 10) {
    tentativas += 1;
    const codigo = gerarCodigo();
    const rows = await db.query(
      `INSERT INTO wristbands (session_id, codigo) VALUES ($1,$2)
       ON CONFLICT (codigo) DO NOTHING RETURNING codigo`,
      [sessionId, codigo],
    );
    if (rows.length) codigos.push(rows[0].codigo);
  }
  return codigos;
}

export async function listWristbands(db, { sessionId, busca = '' }) {
  // Planilha do admin: indica se há foto, sem embutir a imagem na lista.
  const base = `SELECT w.id, w.session_id, w.codigo, w.status, w.nome_pessoa,
      w.ativada_em, w.ativada_por, w.utilizada_em, w.utilizada_por, w.created_at,
      (w.foto_base64 IS NOT NULL) AS tem_foto, w.foto_em,
      (SELECT COUNT(*)::int FROM scans sc WHERE sc.codigo = w.codigo AND sc.ponto IN ('entrada','meet')) AS escaneamentos
    FROM wristbands w WHERE w.session_id=$1`;
  if (busca) {
    return db.query(
      `${base} AND (w.codigo ILIKE $2 OR COALESCE(w.nome_pessoa,'') ILIKE $2) ORDER BY w.codigo`,
      [sessionId, `%${busca}%`],
    );
  }
  return db.query(`${base} ORDER BY w.codigo`, [sessionId]);
}

// Planilha do dia inteiro (todas as sessões do dia) — base do CSV do dia.
export async function listWristbandsDia(db, { eventDayId, busca = '' }) {
  const base = `SELECT w.id, w.session_id, s.atracao, w.codigo, w.status, w.nome_pessoa,
      w.ativada_em, w.ativada_por, w.utilizada_em, w.utilizada_por, w.created_at,
      (w.foto_base64 IS NOT NULL) AS tem_foto, w.foto_em,
      (SELECT COUNT(*)::int FROM scans sc WHERE sc.codigo = w.codigo AND sc.ponto IN ('entrada','meet')) AS escaneamentos
    FROM wristbands w JOIN sessions s ON s.id = w.session_id
    WHERE s.event_day_id=$1`;
  if (busca) {
    return db.query(
      `${base} AND (w.codigo ILIKE $2 OR COALESCE(w.nome_pessoa,'') ILIKE $2) ORDER BY s.atracao, w.codigo`,
      [eventDayId, `%${busca}%`],
    );
  }
  return db.query(`${base} ORDER BY s.atracao, w.codigo`, [eventDayId]);
}

// Log: por dia (event_day_id), por sessão dentro do dia, ou geral.
export async function listScans(db, { sessionId = null, eventDayId = null, limit = 100 }) {
  const condicoes = [];
  const params = [];
  if (sessionId) {
    params.push(sessionId);
    condicoes.push(`w.session_id=$${params.length}`);
  }
  if (eventDayId) {
    params.push(eventDayId);
    condicoes.push(`sc.event_day_id=$${params.length}`);
  }
  params.push(limit);
  const join = sessionId ? `JOIN wristbands w ON w.codigo = sc.codigo` : '';
  const where = condicoes.length ? `WHERE ${condicoes.join(' AND ')}` : '';
  return db.query(
    `SELECT sc.* FROM scans sc ${join} ${where} ORDER BY sc.id DESC LIMIT $${params.length}`,
    params,
  );
}

// ---------- foto da pessoa (comparação de rosto no Meet) ----------

const FOTO_MIMES = ['image/jpeg', 'image/png', 'image/webp'];
const FOTO_MAX_BYTES = 1_500_000;

// Data URL da foto para a tela mostrar sem segunda chamada.
function fotoDataUrl(w) {
  return w?.foto_base64 ? `data:${w.foto_mime || 'image/jpeg'};base64,${w.foto_base64}` : null;
}

// 'presente' | 'nunca_teve' | 'apagada' (expiração diária ou admin pós-evento)
function fotoEstado(w) {
  if (!w) return null;
  if (w.foto_base64) return 'presente';
  return w.foto_apagada_em ? 'apagada' : 'nunca_teve';
}

// Expiração diária: apaga só o conteúdo da foto tirada em dia anterior ao
// dia atual em America/Rio_Branco (fim do dia de evento, 23h59). Nome,
// código, contagens e log permanecem. Chamado pelo cron e, como rede de
// segurança, nas rotas de scan e consulta.
export async function apagarFotosVencidas(db, { referencia = null } = {}) {
  const upd = await db.query(
    `UPDATE wristbands
        SET foto_base64 = NULL, foto_mime = NULL,
            foto_apagada_em = COALESCE($1::timestamptz, now())
      WHERE foto_base64 IS NOT NULL
        AND foto_em IS NOT NULL
        AND (foto_em AT TIME ZONE 'America/Rio_Branco')::date
            < (COALESCE($1::timestamptz, now()) AT TIME ZONE 'America/Rio_Branco')::date
      RETURNING codigo`,
    [referencia],
  );
  if (upd.length) {
    await registrarScan(db, {
      clientEventId: `expiracao-fotos-${Date.now()}-${randomBytes(6).toString('hex')}`,
      codigo: 'SISTEMA-FOTOS', ponto: 'cron', resultado: 'fotos_expiradas_apagadas',
      operador: 'sistema', ocorridoEm: referencia ?? new Date().toISOString(),
    });
  }
  return { apagadas: upd.length };
}

// Autorização do endpoint de cron: Bearer com o CRON_SECRET exato.
export function cronAutorizado(authorization, secret) {
  if (!secret) return false;
  return authorization === `Bearer ${secret}`;
}

// Contagem de escaneamentos (Entrada + Meet) + últimos 5 eventos do código.
// Eventos de foto/admin entram no histórico, mas não inflam a contagem.
async function contagemEHistorico(db, codigo) {
  const [{ n }] = await db.query(
    `SELECT COUNT(*)::int AS n FROM scans WHERE codigo=$1 AND ponto IN ('entrada','meet')`,
    [codigo],
  );
  const historico = await db.query(
    `SELECT ponto, resultado, operador, ocorrido_em FROM scans WHERE codigo=$1 ORDER BY id DESC LIMIT 5`,
    [codigo],
  );
  return {
    scanCount: n,
    historico: historico.map((h) => ({
      ponto: h.ponto, resultado: h.resultado, operador: h.operador, ocorridoEm: h.ocorrido_em,
    })),
  };
}

async function veredito(db, w, resultado, extra = {}) {
  const codigo = w?.codigo ?? extra.codigo ?? null;
  const { scanCount, historico } = codigo
    ? await contagemEHistorico(db, codigo)
    : { scanCount: 0, historico: [] };
  const diaPulseira = w?._dia ?? extra.diaPulseira ?? null;
  const diaAtual = extra.diaAtual ?? null;
  return {
    resultado,
    codigo,
    statusAtual: w?.status ?? null,
    nomePessoa: w?.nome_pessoa ?? null,
    foto: fotoDataUrl(w),
    temFoto: Boolean(w?.foto_base64),
    semFoto: Boolean(w && !w.foto_base64),
    fotoEstado: fotoEstado(w),
    ativadaEm: w?.ativada_em ?? null,
    ativadaPor: w?.ativada_por ?? null,
    utilizadaEm: w?.utilizada_em ?? null,
    utilizadaPor: w?.utilizada_por ?? null,
    scanCount,
    historico,
    diaPulseira,
    diaAtual,
    outroDia: Boolean(diaPulseira && diaAtual && diaPulseira.id !== diaAtual.id),
    diaEncerrado: Boolean(diaPulseira?.encerrado),
    repetido: false,
    ...extra,
  };
}

async function registrarScan(db, { clientEventId, codigo, ponto, resultado, operador, ocorridoEm, eventDayId = null, wristbandId = null }) {
  await db.query(
    `INSERT INTO scans (client_event_id, codigo, ponto, resultado, operador, ocorrido_em, event_day_id, wristband_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (client_event_id) DO NOTHING`,
    [clientEventId, codigo, ponto, resultado, operador ?? null, ocorridoEm, eventDayId, wristbandId],
  );
}

export async function scan(db, { codigo, ponto, nomePessoa = null, operador = '', clientEventId, ocorridoEm, agora = null }) {
  codigo = String(codigo || '').trim().toUpperCase().replace(/^ANACMG:/, '');
  const agoraEfetivo = agora ?? ocorridoEm ?? null;
  const dia = await diaCorrente(db, { agora: agoraEfetivo }); // fecha dias vencidos
  await apagarFotosVencidas(db, { referencia: agoraEfetivo }); // rede de segurança das fotos

  // Idempotência: reenvio do mesmo evento devolve o veredito já registrado.
  const anteriores = await db.query(`SELECT * FROM scans WHERE client_event_id=$1`, [clientEventId]);
  if (anteriores.length) {
    const w = await buscarPulseiraComDia(db, codigo);
    return veredito(db, w, anteriores[0].resultado, { repetido: true, codigo, diaAtual: dia });
  }

  const wDia = await buscarPulseiraComDia(db, codigo);
  // Tentativas são registradas no log do dia corrente (nunca alteram um dia encerrado).
  const diaLog = dia.status === 'aberto' ? dia.id : null;

  // Pulseira de outro dia: negada, com a tentativa no log de hoje.
  if (wDia?.sessao_dia_id && wDia.sessao_dia_id !== dia.id) {
    const mensagem = wDia.dia_status === 'encerrado'
      ? `Pulseira do ${wDia.dia_rotulo} — dia encerrado.`
      : `Pulseira do ${wDia.dia_rotulo} — não vale para hoje (${dia.rotulo}).`;
    await registrarScan(db, {
      clientEventId, codigo, ponto, resultado: 'negada_outro_dia',
      operador, ocorridoEm, eventDayId: diaLog, wristbandId: wDia.id,
    });
    return veredito(db, wDia, 'negada_outro_dia', { codigo, mensagem, diaAtual: dia });
  }

  // Dia de hoje já encerrado (depois das 23h59): nada mais é alterado.
  if (dia.status === 'encerrado') {
    const mensagem = 'O dia de hoje já foi encerrado (23h59). A planilha está fechada.';
    await registrarScan(db, {
      clientEventId, codigo, ponto, resultado: 'negada_dia_encerrado',
      operador, ocorridoEm, eventDayId: null, wristbandId: wDia?.id ?? null,
    });
    return veredito(db, wDia, 'negada_dia_encerrado', { codigo, mensagem, diaAtual: dia });
  }

  let resultado;
  let w = null;

  if (ponto === 'entrada') {
    // Etapa 2 da ativação: o nome é obrigatório. Falha de formulário não
    // ativa nem registra escaneamento — a leitura do QR foi a consulta da
    // etapa 1, que não gera evento.
    const nome = String(nomePessoa || '').trim();
    if (!nome) {
      return veredito(db, wDia, 'negada_sem_nome', {
        codigo,
        mensagem: 'Informe o nome da pessoa para ativar a pulseira.',
        diaAtual: dia,
      });
    }
    // Ativação atômica: só ativa se ainda estiver emitida.
    const upd = await db.query(
      `UPDATE wristbands
          SET status='ativada', nome_pessoa=$2, ativada_em=$3, ativada_por=$4
        WHERE codigo=$1 AND status='emitida'
        RETURNING *`,
      [codigo, nome, ocorridoEm, operador],
    );
    if (upd.length) {
      w = await buscarPulseiraComDia(db, codigo);
      resultado = 'ativada';
    } else {
      // Relê após o UPDATE atômico: em concorrência, o estado pode ter mudado.
      w = await buscarPulseiraComDia(db, codigo);
      if (!w) resultado = 'negada_nao_encontrada';
      else if (w.status === 'ativada') resultado = 'ja_ativada';
      else if (w.status === 'utilizada') resultado = 'negada_ja_utilizada';
      else resultado = 'negada_bloqueada';
    }
  } else if (ponto === 'meet') {
    // Validação ATÔMICA: só uma validação simultânea consegue liberar.
    const upd = await db.query(
      `UPDATE wristbands
          SET status='utilizada', utilizada_em=$2, utilizada_por=$3
        WHERE codigo=$1 AND status='ativada'
        RETURNING *`,
      [codigo, ocorridoEm, operador],
    );
    if (upd.length) {
      w = await buscarPulseiraComDia(db, codigo);
      resultado = 'liberada';
    } else {
      // Relê após o UPDATE atômico: quem perdeu a corrida vê 'utilizada'.
      w = await buscarPulseiraComDia(db, codigo);
      if (!w) resultado = 'negada_nao_encontrada';
      else if (w.status === 'emitida') resultado = 'negada_nao_ativada';
      else if (w.status === 'utilizada') resultado = 'negada_ja_utilizada';
      else resultado = 'negada_bloqueada';
    }
  } else {
    throw new Error(`ponto inválido: ${ponto}`);
  }

  await registrarScan(db, {
    clientEventId, codigo, ponto, resultado, operador, ocorridoEm,
    eventDayId: dia.id, wristbandId: w?.id ?? null,
  });
  return veredito(db, w, resultado, { codigo, diaAtual: dia });
}

export async function adminWristband(db, { codigo, acao, operador = '', clientEventId, ocorridoEm, agora = null }) {
  codigo = String(codigo || '').trim().toUpperCase();
  const agoraEfetivo = agora ?? ocorridoEm ?? null;
  const dia = await diaCorrente(db, { agora: agoraEfetivo });

  const anteriores = await db.query(`SELECT * FROM scans WHERE client_event_id=$1`, [clientEventId]);
  if (anteriores.length) {
    const w = await buscarPulseiraComDia(db, codigo);
    return veredito(db, w, anteriores[0].resultado, { repetido: true, codigo, diaAtual: dia });
  }

  const wDia = await buscarPulseiraComDia(db, codigo);

  // Dia encerrado é imutável: bloquear/reativar é recusado e a tentativa
  // fica no log do dia corrente, sem tocar a planilha fechada.
  if (wDia?.dia_status === 'encerrado') {
    const mensagem = `Pulseira do ${wDia.dia_rotulo} — dia encerrado. Nada pode ser alterado.`;
    await registrarScan(db, {
      clientEventId, codigo, ponto: 'admin', resultado: 'negada_dia_encerrado',
      operador, ocorridoEm,
      eventDayId: dia.status === 'aberto' ? dia.id : null, wristbandId: wDia.id,
    });
    return veredito(db, wDia, 'negada_dia_encerrado', { codigo, mensagem, diaAtual: dia });
  }

  let resultado;
  let w = null;
  if (acao === 'bloquear') {
    const upd = await db.query(
      `UPDATE wristbands SET status='bloqueada' WHERE codigo=$1 AND status <> 'bloqueada' RETURNING *`,
      [codigo],
    );
    w = upd.length ? await buscarPulseiraComDia(db, codigo) : wDia;
    resultado = w ? 'bloqueada' : 'negada_nao_encontrada';
  } else if (acao === 'reativar') {
    // Volta para ativada se já foi ativada antes; senão, emitida.
    const upd = await db.query(
      `UPDATE wristbands
          SET status = CASE WHEN ativada_em IS NOT NULL THEN 'ativada' ELSE 'emitida' END,
              utilizada_em = NULL, utilizada_por = NULL
        WHERE codigo=$1 AND status IN ('bloqueada','utilizada')
        RETURNING *`,
      [codigo],
    );
    w = upd.length ? await buscarPulseiraComDia(db, codigo) : wDia;
    resultado = w ? 'reativada' : 'negada_nao_encontrada';
  } else {
    throw new Error(`ação inválida: ${acao}`);
  }

  await registrarScan(db, {
    clientEventId, codigo, ponto: 'admin', resultado, operador, ocorridoEm,
    eventDayId: w?.sessao_dia_id ?? (dia.status === 'aberto' ? dia.id : null),
    wristbandId: w?.id ?? null,
  });
  return veredito(db, w, resultado, { codigo, diaAtual: dia });
}

// Salva (ou refaz) a foto da pessoa de uma pulseira já ativada.
// Aceita data URL ou base64 puro; registra quem tirou/refez no log.
export async function salvarFoto(db, { codigo, foto, operador = '', clientEventId, ocorridoEm, agora = null }) {
  codigo = String(codigo || '').trim().toUpperCase().replace(/^ANACMG:/, '');
  const agoraEfetivo = agora ?? ocorridoEm ?? null;
  const dia = await diaCorrente(db, { agora: agoraEfetivo });

  const anteriores = await db.query(`SELECT * FROM scans WHERE client_event_id=$1`, [clientEventId]);
  if (anteriores.length) {
    const w = await buscarPulseiraComDia(db, codigo);
    return { ok: true, repetido: true, ...(await veredito(db, w, anteriores[0].resultado, { repetido: true, codigo, diaAtual: dia })) };
  }

  const texto = String(foto || '');
  const m = texto.match(/^data:([^;]+);base64,(.+)$/s);
  const mime = m ? m[1].toLowerCase() : 'image/jpeg';
  const base64 = (m ? m[2] : texto).replace(/\s/g, '');
  if (!FOTO_MIMES.includes(mime) || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 !== 0) {
    return { ok: false, erro: 'validacao', mensagem: 'Foto inválida. Tire a foto de novo.' };
  }
  const bytes = Math.floor((base64.length * 3) / 4);
  if (bytes > FOTO_MAX_BYTES) {
    return { ok: false, erro: 'validacao', mensagem: 'Foto grande demais. Tire a foto de novo.' };
  }

  const w0 = await buscarPulseiraComDia(db, codigo);
  if (!w0) return { ok: false, erro: 'nao_encontrada', mensagem: 'Pulseira não encontrada.' };
  if (w0.dia_status === 'encerrado') {
    return { ok: false, erro: 'dia_encerrado', mensagem: `Pulseira do ${w0.dia_rotulo} — dia encerrado. A foto não pode ser alterada.` };
  }
  if (w0.sessao_dia_id && w0.sessao_dia_id !== dia.id) {
    return { ok: false, erro: 'dia_encerrado', mensagem: `Pulseira do ${w0.dia_rotulo} — não é o dia de hoje.` };
  }
  if (!['ativada', 'utilizada'].includes(w0.status)) {
    return { ok: false, erro: 'validacao', mensagem: 'Ative a pulseira antes de registrar a foto.' };
  }

  const resultado = w0.foto_base64 ? 'foto_refeita' : 'foto_registrada';
  await db.query(
    `UPDATE wristbands SET foto_base64=$2, foto_mime=$3, foto_em=$4, foto_apagada_em=NULL WHERE codigo=$1 RETURNING *`,
    [codigo, base64, mime, ocorridoEm],
  );
  const upd = await buscarPulseiraComDia(db, codigo);
  await registrarScan(db, {
    clientEventId, codigo, ponto: 'foto', resultado, operador, ocorridoEm,
    eventDayId: w0.sessao_dia_id ?? dia.id, wristbandId: w0.id,
  });
  return { ok: true, ...(await veredito(db, upd, resultado, { codigo, diaAtual: dia })) };
}

// Busca a foto de uma pulseira (operador e admin logados).
export async function buscarFoto(db, codigoBruto) {
  const codigo = String(codigoBruto || '').trim().toUpperCase().replace(/^ANACMG:/, '');
  const w = (await db.query(`SELECT * FROM wristbands WHERE codigo=$1`, [codigo]))[0] ?? null;
  if (!w) return { encontrada: false, codigo, foto: null, temFoto: false, semFoto: false };
  return {
    encontrada: true, codigo,
    foto: fotoDataUrl(w), temFoto: Boolean(w.foto_base64), semFoto: !w.foto_base64,
    fotoEm: w.foto_em,
  };
}

// Privacidade pós-evento: apaga as fotos de todas as pulseiras da sessão.
// Em dia encerrado as fotos já sumiram no fechamento — a ação é recusada.
export async function apagarFotosSessao(db, { sessionId, operador = '', clientEventId, ocorridoEm, agora = null }) {
  const agoraEfetivo = agora ?? ocorridoEm ?? null;
  await fecharDiasVencidos(db, { agora: agoraEfetivo });
  const anteriores = await db.query(`SELECT * FROM scans WHERE client_event_id=$1`, [clientEventId]);
  if (anteriores.length) return { ok: true, repetido: true, apagadas: 0 };
  const sessao = (await db.query(
    `SELECT s.*, d.rotulo AS dia_rotulo, d.status AS dia_status
       FROM sessions s LEFT JOIN event_days d ON d.id = s.event_day_id
      WHERE s.id=$1`,
    [sessionId],
  ))[0] ?? null;
  if (!sessao) return { ok: false, erro: 'nao_encontrada', mensagem: 'Sessão não encontrada.' };
  if (sessao.dia_status === 'encerrado') {
    return { ok: false, erro: 'dia_encerrado', mensagem: `Dia encerrado (${sessao.dia_rotulo}): as fotos já foram apagadas no fechamento.` };
  }
  const upd = await db.query(
    `UPDATE wristbands SET foto_base64=NULL, foto_mime=NULL, foto_apagada_em=$2
      WHERE session_id=$1 AND foto_base64 IS NOT NULL RETURNING codigo`,
    [sessionId, ocorridoEm],
  );
  await registrarScan(db, {
    clientEventId, codigo: `SESSAO-${sessionId}`, ponto: 'admin',
    resultado: 'fotos_apagadas', operador, ocorridoEm,
    eventDayId: sessao.event_day_id ?? null,
  });
  return { ok: true, apagadas: upd.length };
}

// Sessão de teste nasce no dia de hoje (cria o dia se preciso).
export async function seedTestSession(db, { agora = null } = {}) {
  const dia = await diaCorrente(db, { agora });
  const existentes = await db.query(
    `SELECT * FROM sessions WHERE atracao='Meet & Greet — Teste' AND event_day_id=$1 ORDER BY id LIMIT 1`,
    [dia.id],
  );
  if (existentes.length) return { sessao: existentes[0], criada: false, dia };
  if (dia.encerrado) return { sessao: null, criada: false, dia, motivo: 'dia_encerrado' };
  const sessao = await createSession(db, { atracao: 'Meet & Greet — Teste', capacidade: 20, eventDayId: dia.id, agora });
  const codigos = await generateBatch(db, { sessionId: sessao.id, quantidade: 20, agora });
  return { sessao, criada: true, codigos, dia };
}

// ---------- usuários e autenticação ----------

export function hashPassword(senha) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(senha), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(senha, armazenado) {
  try {
    const [, N, r, p, saltB64, hashB64] = String(armazenado).split('$');
    const esperado = Buffer.from(hashB64, 'base64');
    const calculado = scryptSync(String(senha), Buffer.from(saltB64, 'base64'), esperado.length, {
      N: Number(N), r: Number(r), p: Number(p),
    });
    return calculado.length === esperado.length && timingSafeEqual(calculado, esperado);
  } catch {
    return false;
  }
}

const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');

function gerarSenhaTemporaria() {
  const bloco = () => Array.from({ length: 4 }, () => ALFABETO[randomInt(ALFABETO.length)]).join('');
  return `${bloco()}-${bloco()}`;
}

function usuarioPublico(u) {
  if (!u) return null;
  return {
    id: u.id, username: u.username, role: u.role,
    displayName: u.display_name, active: u.active,
    mustChangePassword: u.must_change_password,
  };
}

// Cria o admin inicial apenas se não existir nenhum usuário.
export async function bootstrapAdmin(db, { username, password, displayName = null }) {
  const existentes = await db.query(`SELECT COUNT(*)::int AS n FROM users`);
  if (existentes[0].n > 0) return { criado: false };
  if (!username || !password) return { criado: false, motivo: 'ADMIN_USERNAME/ADMIN_PASSWORD não definidas' };
  const loginNome = String(username).trim().toLowerCase();
  const nomeExibicao = displayName || (loginNome.charAt(0).toUpperCase() + loginNome.slice(1));
  const rows = await db.query(
    `INSERT INTO users (username, password_hash, role, display_name, must_change_password, created_by)
     VALUES ($1,$2,'admin',$3,true,'bootstrap') RETURNING *`,
    [loginNome, hashPassword(password), nomeExibicao],
  );
  return { criado: true, usuario: usuarioPublico(rows[0]) };
}

const MAX_FALHAS = 10;
const BLOQUEIO_MIN = 15;
const SESSAO_DIAS = 30;

export async function login(db, { username, password, agora = null }) {
  const rows = await db.query(`SELECT * FROM users WHERE username=$1`, [String(username || '').trim().toLowerCase()]);
  const u = rows[0];
  if (!u || !u.active) return { ok: false, erro: 'credenciais', mensagem: 'Usuário ou senha incorretos.' };
  if (u.locked_until && new Date(u.locked_until) > new Date()) {
    return { ok: false, erro: 'bloqueado', mensagem: `Conta bloqueada temporariamente. Tente de novo após ${new Date(u.locked_until).toLocaleTimeString('pt-BR')}.` };
  }
  if (!verifyPassword(password, u.password_hash)) {
    const falhas = u.failed_attempts + 1;
    if (falhas >= MAX_FALHAS) {
      await db.query(
        `UPDATE users SET failed_attempts=0, locked_until = now() + ($2 || ' minutes')::interval WHERE id=$1`,
        [u.id, String(BLOQUEIO_MIN)],
      );
      return { ok: false, erro: 'bloqueado', mensagem: `Muitas tentativas. Conta bloqueada por ${BLOQUEIO_MIN} minutos.` };
    }
    await db.query(`UPDATE users SET failed_attempts=$2 WHERE id=$1`, [u.id, falhas]);
    return { ok: false, erro: 'credenciais', mensagem: 'Usuário ou senha incorretos.' };
  }
  await db.query(`UPDATE users SET failed_attempts=0, locked_until=NULL WHERE id=$1`, [u.id]);
  const token = randomBytes(32).toString('hex');
  await db.query(
    `INSERT INTO auth_sessions (token_hash, user_id, expires_at)
     VALUES ($1,$2, now() + ($3 || ' days')::interval)`,
    [hashToken(token), u.id, String(SESSAO_DIAS)],
  );
  // O login abre a planilha do dia: o primeiro login do dia seguinte cria
  // o novo dia (e fecha qualquer dia vencido ainda aberto).
  const dia = await diaCorrente(db, { agora });
  return { ok: true, token, usuario: usuarioPublico(u), dia };
}

export async function authenticate(db, token) {
  if (!token) return null;
  const rows = await db.query(
    `SELECT u.* FROM auth_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash=$1 AND s.expires_at > now() AND u.active = true`,
    [hashToken(token)],
  );
  return rows[0] ? usuarioPublico(rows[0]) : null;
}

export async function logout(db, token) {
  if (!token) return;
  await db.query(`DELETE FROM auth_sessions WHERE token_hash=$1`, [hashToken(token)]);
}

export async function changePassword(db, userId, { senhaAtual, novaSenha }) {
  const rows = await db.query(`SELECT * FROM users WHERE id=$1`, [userId]);
  const u = rows[0];
  if (!u) return { ok: false, mensagem: 'Usuário não encontrado.' };
  if (!verifyPassword(senhaAtual, u.password_hash)) return { ok: false, mensagem: 'Senha atual incorreta.' };
  if (!novaSenha || String(novaSenha).length < 8) return { ok: false, mensagem: 'A nova senha precisa de pelo menos 8 caracteres.' };
  await db.query(
    `UPDATE users SET password_hash=$2, must_change_password=false, failed_attempts=0, locked_until=NULL WHERE id=$1`,
    [userId, hashPassword(novaSenha)],
  );
  return { ok: true };
}

// Autorização por papel: endpoints de painel/admin exigem admin.
export function exigirPapel(usuario, { admin = false } = {}) {
  if (!usuario) return { ok: false, status: 401, mensagem: 'Sessão inválida ou expirada. Faça login de novo.' };
  if (admin && usuario.role !== 'admin') return { ok: false, status: 403, mensagem: 'Acesso restrito a administradores.' };
  return { ok: true };
}

export async function listUsers(db) {
  const rows = await db.query(`SELECT * FROM users ORDER BY role, username`);
  return rows.map(usuarioPublico);
}

export async function createUser(db, criador, { username, role = 'operador', displayName = null, password = null }) {
  const loginNome = String(username || '').trim().toLowerCase();
  if (!loginNome) return { ok: false, mensagem: 'Informe o nome de usuário.' };
  if (!['admin', 'operador'].includes(role)) return { ok: false, mensagem: 'Papel inválido.' };
  const temporaria = password ? null : gerarSenhaTemporaria();
  try {
    const rows = await db.query(
      `INSERT INTO users (username, password_hash, role, display_name, must_change_password, created_by)
       VALUES ($1,$2,$3,$4,true,$5) RETURNING *`,
      [loginNome, hashPassword(password || temporaria), role, displayName || loginNome, criador?.username ?? null],
    );
    return { ok: true, usuario: usuarioPublico(rows[0]), senhaTemporaria: temporaria };
  } catch (e) {
    if (String(e.message).includes('unique') || String(e.message).includes('duplicate')) {
      return { ok: false, mensagem: 'Já existe um usuário com esse nome.' };
    }
    throw e;
  }
}

export async function setUserActive(db, { id, active }) {
  const rows = await db.query(`UPDATE users SET active=$2 WHERE id=$1 RETURNING *`, [id, active]);
  if (!rows.length) return { ok: false, mensagem: 'Usuário não encontrado.' };
  if (!active) await db.query(`DELETE FROM auth_sessions WHERE user_id=$1`, [id]);
  return { ok: true, usuario: usuarioPublico(rows[0]) };
}

export async function resetUserPassword(db, { id }) {
  const temporaria = gerarSenhaTemporaria();
  const rows = await db.query(
    `UPDATE users SET password_hash=$2, must_change_password=true, failed_attempts=0, locked_until=NULL WHERE id=$1 RETURNING *`,
    [id, hashPassword(temporaria)],
  );
  if (!rows.length) return { ok: false, mensagem: 'Usuário não encontrado.' };
  await db.query(`DELETE FROM auth_sessions WHERE user_id=$1`, [id]);
  return { ok: true, usuario: usuarioPublico(rows[0]), senhaTemporaria: temporaria };
}

// ---------- consulta de código (operador e admin) ----------

export async function consultaCodigo(db, codigoBruto, { agora = null } = {}) {
  const codigo = String(codigoBruto || '').trim().toUpperCase().replace(/^ANACMG:/, '');
  const dia = await diaCorrente(db, { agora }); // fecha dias vencidos (rede de segurança)
  await apagarFotosVencidas(db, { referencia: agora });
  const w = await buscarPulseiraComDia(db, codigo);
  // Só leitura: a consulta (etapa 1 da Entrada) nunca registra escaneamento.
  const { scanCount, historico } = await contagemEHistorico(db, codigo);
  const diaPulseira = w?._dia ?? null;
  return {
    encontrada: Boolean(w),
    codigo,
    status: w?.status ?? null,
    nomePessoa: w?.nome_pessoa ?? null,
    foto: fotoDataUrl(w),
    temFoto: Boolean(w?.foto_base64),
    semFoto: Boolean(w && !w.foto_base64),
    fotoEstado: fotoEstado(w),
    fotoEm: w?.foto_em ?? null,
    fotoApagadaEm: w?.foto_apagada_em ?? null,
    ativadaEm: w?.ativada_em ?? null,
    ativadaPor: w?.ativada_por ?? null,
    utilizadaEm: w?.utilizada_em ?? null,
    utilizadaPor: w?.utilizada_por ?? null,
    scanCount,
    totalEscaneamentos: scanCount,
    historico,
    sessaoAtracao: w?.sessao_atracao ?? null,
    diaPulseira,
    diaAtual: dia,
    outroDia: Boolean(diaPulseira && diaPulseira.id !== dia.id),
    diaEncerrado: Boolean(diaPulseira?.encerrado),
  };
}
