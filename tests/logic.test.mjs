// Testes da lógica da API contra Postgres real embutido (PGlite).
// Roda o mesmo SQL dos endpoints via api/_logic.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import {
  ensureSchema, createSession, generateBatch, scan, adminWristband, listSessions,
  listWristbands, listWristbandsDia, listScans, salvarFoto, buscarFoto, apagarFotosSessao,
  apagarFotosVencidas, cronAutorizado, diaCorrente, fecharDiaCorrente, createEventDay,
  listEventDays, bootstrapAdmin, login, authenticate, logout, changePassword, exigirPapel,
  createUser, setUserActive, consultaCodigo,
} from '../api/_logic.js';

let pg;
let db;
let seq = 0;
const ev = () => `teste-${++seq}-${Date.now()}`;
const agora = () => new Date().toISOString();

before(async () => {
  pg = new PGlite();
  db = { query: async (texto, params = []) => (await pg.query(texto, params)).rows };
  await ensureSchema(db);
});

after(async () => { await pg.close(); });

test('fluxo completo: lote, ativação, liberação e negações', async () => {
  const sessao = await createSession(db, { atracao: 'Atração Teste', capacidade: 50 });
  const codigos = await generateBatch(db, { sessionId: sessao.id, quantidade: 5 });
  assert.equal(codigos.length, 5);
  for (const c of codigos) assert.match(c, /^MG-[A-HJ-KM-NP-Z2-9]{4}-[A-HJ-KM-NP-Z2-9]{4}$/);

  const [a, b] = codigos;

  // Meet sem ativação → negado
  let v = await scan(db, { codigo: b, ponto: 'meet', operador: 'Op Meet', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.resultado, 'negada_nao_ativada');

  // Ativação com nome
  v = await scan(db, { codigo: a, ponto: 'entrada', nomePessoa: 'Maria Silva', operador: 'Op Entrada', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.resultado, 'ativada');
  assert.equal(v.nomePessoa, 'Maria Silva');

  // Ativar de novo → aviso com nome/horário
  v = await scan(db, { codigo: a, ponto: 'entrada', nomePessoa: 'Outra Pessoa', operador: 'Op Entrada', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.resultado, 'ja_ativada');
  assert.equal(v.nomePessoa, 'Maria Silva');
  assert.ok(v.ativadaEm);

  // Liberação no meet
  const evLiberacao = ev();
  v = await scan(db, { codigo: a, ponto: 'meet', operador: 'Op Meet', clientEventId: evLiberacao, ocorridoEm: agora() });
  assert.equal(v.resultado, 'liberada');
  assert.equal(v.nomePessoa, 'Maria Silva');

  // Reenvio do mesmo evento (idempotência) → mesmo veredito, sem duplicar
  const antes = (await db.query(`SELECT COUNT(*)::int AS n FROM scans`))[0].n;
  v = await scan(db, { codigo: a, ponto: 'meet', operador: 'Op Meet', clientEventId: evLiberacao, ocorridoEm: agora() });
  assert.equal(v.resultado, 'liberada');
  assert.equal(v.repetido, true);
  const depois = (await db.query(`SELECT COUNT(*)::int AS n FROM scans`))[0].n;
  assert.equal(depois, antes);

  // Terceira leitura → negada, com quando e por quem
  v = await scan(db, { codigo: a, ponto: 'meet', operador: 'Op Meet 2', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.resultado, 'negada_ja_utilizada');
  assert.equal(v.utilizadaPor, 'Op Meet');
  assert.ok(v.utilizadaEm);

  // Código inexistente → negado
  v = await scan(db, { codigo: 'MG-XXXX-XXXX', ponto: 'meet', operador: 'Op', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.resultado, 'negada_nao_encontrada');

  // Contadores da sessão
  const sessoes = await listSessions(db);
  const s = sessoes.find((x) => x.id === sessao.id);
  assert.equal(s.total, 5);
  assert.equal(s.utilizadas, 1);
  assert.equal(s.negadas, 2); // não ativada + já utilizada (ja_ativada é aviso; inexistente não tem pulseira)
});

test('entrada em duas etapas: nome obrigatório, foto da pessoa e contagem', async () => {
  const sessao = await createSession(db, { atracao: 'Duas Etapas' });
  const [codigo] = await generateBatch(db, { sessionId: sessao.id, quantidade: 1 });

  // Etapa 1 (consulta) não registra escaneamento: contagem fica em 0
  const scansAntes = (await db.query(`SELECT COUNT(*)::int AS n FROM scans WHERE codigo=$1`, [codigo]))[0].n;
  let consulta = await consultaCodigo(db, codigo);
  assert.equal(consulta.scanCount, 0);
  assert.equal(consulta.status, 'emitida');
  assert.equal(consulta.foto, null);
  consulta = await consultaCodigo(db, codigo);
  assert.equal(consulta.scanCount, 0);
  const scansDepois = (await db.query(`SELECT COUNT(*)::int AS n FROM scans WHERE codigo=$1`, [codigo]))[0].n;
  assert.equal(scansDepois, scansAntes);

  // Sem nome → não ativa (e não registra escaneamento)
  let v = await scan(db, { codigo, ponto: 'entrada', nomePessoa: '  ', operador: 'E1', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.resultado, 'negada_sem_nome');
  assert.equal(v.statusAtual, 'emitida');
  assert.equal(v.scanCount, 0);

  // Foto antes da ativação → recusada
  const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  let f = await salvarFoto(db, { codigo, foto: PNG_1PX, operador: 'E1', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(f.ok, false);

  // Ativação com nome → contagem 1 e aviso sem_foto
  v = await scan(db, { codigo, ponto: 'entrada', nomePessoa: 'Maria Silva', operador: 'E1', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.resultado, 'ativada');
  assert.equal(v.scanCount, 1);
  assert.equal(v.foto, null);
  assert.equal(v.semFoto, true);

  // Foto inválida → recusada; foto válida grava e volta na consulta e no scan
  f = await salvarFoto(db, { codigo, foto: 'data:image/png;base64,@@@invalido@@@', operador: 'E1', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(f.ok, false);
  f = await salvarFoto(db, { codigo, foto: PNG_1PX, operador: 'E1', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(f.ok, true);
  assert.equal(f.resultado, 'foto_registrada');
  assert.equal(f.temFoto, true);
  assert.ok(f.foto.startsWith('data:image/png;base64,'));
  assert.equal(f.scanCount, 1); // foto não infla a contagem de escaneamentos

  consulta = await consultaCodigo(db, codigo);
  assert.ok(consulta.foto.startsWith('data:image/png;base64,'));
  assert.equal(consulta.semFoto, false);
  const busca = await buscarFoto(db, codigo);
  assert.equal(busca.temFoto, true);

  // Planilha do admin indica foto sem embutir a imagem
  const planilha = await listWristbands(db, { sessionId: sessao.id });
  assert.equal(planilha[0].tem_foto, true);
  assert.equal(planilha[0].foto_base64, undefined);

  // Refazer foto → registrada como foto_refeita, com quem refez no histórico
  f = await salvarFoto(db, { codigo, foto: PNG_1PX, operador: 'E2', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(f.resultado, 'foto_refeita');
  consulta = await consultaCodigo(db, codigo);
  assert.equal(consulta.historico[0].resultado, 'foto_refeita');
  assert.equal(consulta.historico[0].operador, 'E2');

  // Meet libera → contagem 2 e foto presente; terceira leitura negada → 3
  v = await scan(db, { codigo, ponto: 'meet', operador: 'M1', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.resultado, 'liberada');
  assert.equal(v.scanCount, 2);
  assert.ok(v.foto.startsWith('data:image/png;base64,'));
  v = await scan(db, { codigo, ponto: 'meet', operador: 'M1', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.resultado, 'negada_ja_utilizada');
  assert.equal(v.scanCount, 3);

  // Apagar fotos da sessão: operador recebe 403 na guarda de papel do endpoint
  const papelOperador = exigirPapel({ role: 'operador' }, { admin: true });
  assert.equal(papelOperador.ok, false);
  assert.equal(papelOperador.status, 403);
  // Admin apaga: foto some, aviso sem_foto volta, ação fica no log
  const apagou = await apagarFotosSessao(db, { sessionId: sessao.id, operador: 'Admin', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(apagou.ok, true);
  assert.equal(apagou.apagadas, 1);
  consulta = await consultaCodigo(db, codigo);
  assert.equal(consulta.foto, null);
  assert.equal(consulta.semFoto, true);
  const logApagar = await db.query(`SELECT resultado, operador FROM scans WHERE resultado='fotos_apagadas'`);
  assert.equal(logApagar.length, 1);
  assert.equal(logApagar[0].operador, 'Admin');
});

test('expiração diária: foto de ontem apaga às 23h59, a de hoje fica', async () => {
  const sessao = await createSession(db, { atracao: 'Expiração' });
  const [ontem, hoje] = await generateBatch(db, { sessionId: sessao.id, quantidade: 2 });
  const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  for (const [codigo, nome] of [[ontem, 'Pessoa Ontem'], [hoje, 'Pessoa Hoje']]) {
    await scan(db, { codigo, ponto: 'entrada', nomePessoa: nome, operador: 'E1', clientEventId: ev(), ocorridoEm: agora() });
    const f = await salvarFoto(db, { codigo, foto: PNG_1PX, operador: 'E1', clientEventId: ev(), ocorridoEm: agora() });
    assert.equal(f.ok, true);
  }
  // Envelhece a foto de "ontem" para o dia anterior em America/Rio_Branco
  await db.query(`UPDATE wristbands SET foto_em = now() - interval '26 hours' WHERE codigo=$1`, [ontem]);

  const r = await apagarFotosVencidas(db);
  assert.equal(r.apagadas, 1);

  // Foto de ontem apagada; nome, contagem e log intactos
  let consulta = await consultaCodigo(db, ontem);
  assert.equal(consulta.foto, null);
  assert.equal(consulta.fotoEstado, 'apagada');
  assert.ok(consulta.fotoApagadaEm);
  assert.ok(consulta.fotoEm); // foto_em é mantido
  assert.equal(consulta.nomePessoa, 'Pessoa Ontem');
  assert.equal(consulta.scanCount, 1);
  assert.ok(consulta.historico.length >= 2); // ativação + foto continuam no histórico

  // Foto de hoje permanece
  consulta = await consultaCodigo(db, hoje);
  assert.ok(consulta.foto.startsWith('data:image/png;base64,'));
  assert.equal(consulta.fotoEstado, 'presente');

  // Limpeza registrada no log, sem dado da foto
  const log = await db.query(`SELECT resultado, operador FROM scans WHERE resultado='fotos_expiradas_apagadas'`);
  assert.equal(log.length, 1);
  assert.equal(log[0].operador, 'sistema');

  // Rede de segurança: a consulta também limpa foto vencida
  await db.query(`UPDATE wristbands SET foto_em = now() - interval '26 hours' WHERE codigo=$1`, [hoje]);
  consulta = await consultaCodigo(db, hoje);
  assert.equal(consulta.foto, null);
  assert.equal(consulta.fotoEstado, 'apagada');
});

test('cron fechar-dia: sem segredo 401; com segredo encerra o dia e apaga as fotos', async () => {
  // Banco isolado com datas simuladas: 10/09/2027 é o Dia 1 do evento.
  const pg2 = new PGlite();
  const db2 = { query: async (texto, params = []) => (await pg2.query(texto, params)).rows };
  await ensureSchema(db2);
  try {
    const { default: apiHandler } = await import('../api/[...path].js');
    const cronHandler = (req, res) => apiHandler({ url: '/api/cron/fechar-dia', ...req }, res);
    process.env.CRON_SECRET = 'segredo-teste-cron';
    const mockRes = () => ({
      statusCode: null, body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    });
    const DIA1 = '2027-09-10T15:00:00.000Z'; // 10h00 em America/Rio_Branco
    const FECHAMENTO = '2027-09-11T04:59:00.000Z'; // 23h59 de 10/09 em Rio Branco

    const sessao = await createSession(db2, { atracao: 'Cron', agora: DIA1 });
    const [codigo] = await generateBatch(db2, { sessionId: sessao.id, quantidade: 1, agora: DIA1 });
    await scan(db2, { codigo, ponto: 'entrada', nomePessoa: 'Pessoa Cron', operador: 'E1', clientEventId: ev(), ocorridoEm: DIA1, agora: DIA1 });
    const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    await salvarFoto(db2, { codigo, foto: PNG_1PX, operador: 'E1', clientEventId: ev(), ocorridoEm: DIA1, agora: DIA1 });

    // Roteador único: rota desconhecida → 404 JSON; método errado → 405 JSON
    let res = mockRes();
    await apiHandler({ method: 'GET', url: '/api/rota-inexistente', headers: {} }, res);
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.erro, 'nao_encontrada');
    res = mockRes();
    await apiHandler({ method: 'DELETE', url: '/api/cron/fechar-dia', headers: {} }, res);
    assert.equal(res.statusCode, 405);
    assert.equal(res.body.erro, 'metodo');

    // Sem segredo → 401; segredo errado → 401; sem CRON_SECRET definido → 401
    assert.equal(cronAutorizado(undefined, 'x'), false);
    assert.equal(cronAutorizado('Bearer x', ''), false);
    res = mockRes();
    await cronHandler({ method: 'GET', headers: {}, db: db2, agora: FECHAMENTO }, res);
    assert.equal(res.statusCode, 401);
    res = mockRes();
    await cronHandler({ method: 'GET', headers: { authorization: 'Bearer errado' }, db: db2, agora: FECHAMENTO }, res);
    assert.equal(res.statusCode, 401);

    // Com segredo às 23h59 → fecha o dia e apaga a foto
    res = mockRes();
    await cronHandler({ method: 'GET', headers: { authorization: 'Bearer segredo-teste-cron' }, db: db2, agora: FECHAMENTO }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.diasFechados.length, 1);
    assert.equal(res.body.diasFechados[0].data, '2027-09-10');
    assert.equal(res.body.fotosApagadas, 1);

    const consulta = await consultaCodigo(db2, codigo, { agora: FECHAMENTO });
    assert.equal(consulta.foto, null);
    assert.equal(consulta.fotoEstado, 'apagada');
    assert.equal(consulta.nomePessoa, 'Pessoa Cron'); // nome permanece
    assert.equal(consulta.diaPulseira.status, 'encerrado');
  } finally {
    await pg2.close();
  }
});

test('atomicidade: duas validações simultâneas liberam só uma', async () => {
  const sessao = await createSession(db, { atracao: 'Concorrência' });
  const [codigo] = await generateBatch(db, { sessionId: sessao.id, quantidade: 1 });
  await scan(db, { codigo, ponto: 'entrada', nomePessoa: 'João', operador: 'E1', clientEventId: ev(), ocorridoEm: agora() });

  const [v1, v2] = await Promise.all([
    scan(db, { codigo, ponto: 'meet', operador: 'M1', clientEventId: ev(), ocorridoEm: agora() }),
    scan(db, { codigo, ponto: 'meet', operador: 'M2', clientEventId: ev(), ocorridoEm: agora() }),
  ]);
  const resultados = [v1.resultado, v2.resultado].sort();
  assert.deepEqual(resultados, ['liberada', 'negada_ja_utilizada']);
});

test('bloquear e reativar', async () => {
  const sessao = await createSession(db, { atracao: 'Admin' });
  const [c1, c2] = await generateBatch(db, { sessionId: sessao.id, quantidade: 2 });

  // Bloqueia uma emitida → meet nega como bloqueada
  let v = await adminWristband(db, { codigo: c1, acao: 'bloquear', operador: 'Sup', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.resultado, 'bloqueada');
  v = await scan(db, { codigo: c1, ponto: 'meet', operador: 'M', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.resultado, 'negada_bloqueada');

  // Reativa emitida → volta a emitida (nunca foi ativada)
  v = await adminWristband(db, { codigo: c1, acao: 'reativar', operador: 'Sup', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.statusAtual, 'emitida');

  // Utilizada → reativar volta para ativada e libera de novo
  await scan(db, { codigo: c2, ponto: 'entrada', nomePessoa: 'Ana', operador: 'E', clientEventId: ev(), ocorridoEm: agora() });
  await scan(db, { codigo: c2, ponto: 'meet', operador: 'M', clientEventId: ev(), ocorridoEm: agora() });
  v = await adminWristband(db, { codigo: c2, acao: 'reativar', operador: 'Sup', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.statusAtual, 'ativada');
  assert.equal(v.utilizadaEm, null);
  v = await scan(db, { codigo: c2, ponto: 'meet', operador: 'M', clientEventId: ev(), ocorridoEm: agora() });
  assert.equal(v.resultado, 'liberada');

  // Ações administrativas registradas no log
  const log = await db.query(`SELECT resultado FROM scans WHERE ponto='admin' AND codigo IN ($1,$2) ORDER BY id`, [c1, c2]);
  assert.deepEqual(log.map((r) => r.resultado), ['bloqueada', 'reativada', 'reativada']);
});

test('autenticação: bootstrap, login, papéis, consulta e desativação', async () => {
  // Bootstrap cria o admin só com a tabela vazia, com troca de senha obrigatória
  let boot = await bootstrapAdmin(db, { username: 'mateus', password: 'senha-inicial-123' });
  assert.equal(boot.criado, true);
  assert.equal(boot.usuario.role, 'admin');
  assert.equal(boot.usuario.mustChangePassword, true);
  boot = await bootstrapAdmin(db, { username: 'outro', password: 'x' });
  assert.equal(boot.criado, false); // tabela não está mais vazia

  // Senha errada é negada
  let r = await login(db, { username: 'mateus', password: 'errada' });
  assert.equal(r.ok, false);

  // Login correto devolve token; authenticate reconhece; logout revoga
  r = await login(db, { username: 'mateus', password: 'senha-inicial-123' });
  assert.equal(r.ok, true);
  const tokenAdmin = r.token;
  const admin = await authenticate(db, tokenAdmin);
  assert.equal(admin.username, 'mateus');
  assert.equal(exigirPapel(admin, { admin: true }).ok, true);

  // Troca de senha obrigatória
  let troca = await changePassword(db, admin.id, { senhaAtual: 'senha-inicial-123', novaSenha: 'nova-senha-456' });
  assert.equal(troca.ok, true);
  const admin2 = await authenticate(db, tokenAdmin);
  assert.equal(admin2.mustChangePassword, false);
  r = await login(db, { username: 'mateus', password: 'senha-inicial-123' });
  assert.equal(r.ok, false); // senha antiga não vale mais

  // Admin cria operador com senha temporária; operador loga e escaneia
  const criado = await createUser(db, admin, { username: 'maria.entrada', role: 'operador', displayName: 'Maria — Entrada' });
  assert.equal(criado.ok, true);
  assert.ok(criado.senhaTemporaria);
  r = await login(db, { username: 'maria.entrada', password: criado.senhaTemporaria });
  assert.equal(r.ok, true);
  const tokenOperadora = r.token;
  const operadora = await authenticate(db, tokenOperadora);
  assert.equal(operadora.role, 'operador');
  // Operador NÃO passa em endpoint de admin (403)
  const papel = exigirPapel(operadora, { admin: true });
  assert.equal(papel.ok, false);
  assert.equal(papel.status, 403);

  // Operador escaneia; consulta mostra contagem e histórico corretos
  const sessao = await createSession(db, { atracao: 'Consulta' });
  const [codigo] = await generateBatch(db, { sessionId: sessao.id, quantidade: 1 });
  const nomeOperador = operadora.displayName;
  await scan(db, { codigo, ponto: 'meet', operador: nomeOperador, clientEventId: ev(), ocorridoEm: agora() }); // negada
  await scan(db, { codigo, ponto: 'entrada', nomePessoa: 'Visitante', operador: nomeOperador, clientEventId: ev(), ocorridoEm: agora() });
  await scan(db, { codigo, ponto: 'meet', operador: nomeOperador, clientEventId: ev(), ocorridoEm: agora() }); // liberada
  await scan(db, { codigo, ponto: 'meet', operador: nomeOperador, clientEventId: ev(), ocorridoEm: agora() }); // negada
  const consulta = await consultaCodigo(db, codigo);
  assert.equal(consulta.encontrada, true);
  assert.equal(consulta.status, 'utilizada');
  assert.equal(consulta.totalEscaneamentos, 4);
  assert.deepEqual(
    consulta.historico.map((h) => h.resultado),
    ['negada_ja_utilizada', 'liberada', 'ativada', 'negada_nao_ativada'],
  );
  assert.ok(consulta.historico.every((h) => h.operador === 'Maria — Entrada'));

  // Usuário desativado não loga nem mantém sessão
  await setUserActive(db, { id: operadora.id, active: false });
  r = await login(db, { username: 'maria.entrada', password: criado.senhaTemporaria });
  assert.equal(r.ok, false);
  assert.equal(await authenticate(db, tokenOperadora), null); // sessões revogadas na desativação

  // Logout revoga a sessão do admin
  await logout(db, tokenAdmin);
  assert.equal(await authenticate(db, tokenAdmin), null);
});

test('bloqueio temporário após 10 falhas de login', async () => {
  const criado = await createUser(db, { username: 'mateus' }, { username: 'teimoso', role: 'operador', password: 'senha-certa-123' });
  assert.equal(criado.ok, true);
  for (let i = 0; i < 10; i++) {
    await login(db, { username: 'teimoso', password: 'errada' });
  }
  const r = await login(db, { username: 'teimoso', password: 'senha-certa-123' });
  assert.equal(r.ok, false);
  assert.equal(r.erro, 'bloqueado');
});

test('dias do evento: login abre o dia, 23h59 fecha e trava, log e planilha por dia', async () => {
  // Banco isolado; datas simuladas (America/Rio_Branco = UTC-5):
  // 10/09/2027 = Dia 1, 11/09 = Dia 2, 12/09 = Dia 3.
  const pg2 = new PGlite();
  const db2 = { query: async (texto, params = []) => (await pg2.query(texto, params)).rows };
  await ensureSchema(db2);
  const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const D1 = '2027-09-10T15:00:00.000Z'; // Dia 1, 10h00 local
  const D1_FECHA = '2027-09-11T04:59:00.000Z'; // Dia 1, 23h59 local
  const D1_DEPOIS = '2027-09-11T04:59:30.000Z'; // Dia 1, 23h59:30 local (já fechado)
  const D2 = '2027-09-11T15:00:00.000Z'; // Dia 2, 10h00 local
  const D3 = '2027-09-12T15:00:00.000Z'; // Dia 3, 10h00 local
  const D4 = '2027-09-13T15:00:00.000Z'; // dia seguinte ao Dia 3
  try {
    await bootstrapAdmin(db2, { username: 'mateus', password: 'senha-inicial-123' });

    // Login no Dia 1 abre a planilha do dia
    let r = await login(db2, { username: 'mateus', password: 'senha-inicial-123', agora: D1 });
    assert.equal(r.ok, true);
    assert.equal(r.dia.data, '2027-09-10');
    assert.equal(r.dia.status, 'aberto');
    const dia1 = r.dia;

    // Admin prepara o Dia 3 futuro com rótulo próprio; passado é recusado
    const futuro = await createEventDay(db2, { data: '2027-09-12', rotulo: 'Dia 3 — Domingo', agora: D1 });
    assert.equal(futuro.ok, true);
    assert.equal(futuro.dia.rotulo, 'Dia 3 — Domingo');
    const passado = await createEventDay(db2, { data: '2027-09-09', agora: D1 });
    assert.equal(passado.ok, false);

    // Dia 1: sessão, lote, ativação com foto e liberação
    const s1 = await createSession(db2, { atracao: 'Atração Dia 1', agora: D1 });
    assert.equal(s1.event_day_id, dia1.id);
    const [a, b, c] = await generateBatch(db2, { sessionId: s1.id, quantidade: 3, agora: D1 });
    let v = await scan(db2, { codigo: a, ponto: 'entrada', nomePessoa: 'Pessoa Dia 1', operador: 'E1', clientEventId: ev(), ocorridoEm: D1, agora: D1 });
    assert.equal(v.resultado, 'ativada');
    assert.equal(v.diaPulseira.id, dia1.id);
    let f = await salvarFoto(db2, { codigo: a, foto: PNG_1PX, operador: 'E1', clientEventId: ev(), ocorridoEm: D1, agora: D1 });
    assert.equal(f.ok, true);
    v = await scan(db2, { codigo: a, ponto: 'meet', operador: 'M1', clientEventId: ev(), ocorridoEm: D1, agora: D1 });
    assert.equal(v.resultado, 'liberada');

    // 23h59: fecha o Dia 1 e apaga as fotos dele
    const fechamento = await fecharDiaCorrente(db2, { agora: D1_FECHA });
    assert.equal(fechamento.diasFechados.length, 1);
    assert.equal(fechamento.diasFechados[0].id, dia1.id);
    assert.equal(fechamento.fotosApagadas, 1);
    let consulta = await consultaCodigo(db2, a, { agora: D1_DEPOIS });
    assert.equal(consulta.foto, null);
    assert.equal(consulta.fotoEstado, 'apagada');
    assert.equal(consulta.nomePessoa, 'Pessoa Dia 1');
    assert.equal(consulta.diaEncerrado, true);

    // Imutabilidade: foto da planilha e do log do Dia 1 antes das tentativas
    const logDia1Antes = await listScans(db2, { eventDayId: dia1.id, limit: 100 });
    const planilhaDia1Antes = await listWristbandsDia(db2, { eventDayId: dia1.id });
    assert.equal(planilhaDia1Antes.length, 3);

    // Tentativas no dia encerrado são recusadas
    v = await scan(db2, { codigo: b, ponto: 'entrada', nomePessoa: 'Tardio', operador: 'E1', clientEventId: ev(), ocorridoEm: D1_DEPOIS, agora: D1_DEPOIS });
    assert.equal(v.resultado, 'negada_dia_encerrado');
    v = await scan(db2, { codigo: b, ponto: 'meet', operador: 'M1', clientEventId: ev(), ocorridoEm: D1_DEPOIS, agora: D1_DEPOIS });
    assert.equal(v.resultado, 'negada_dia_encerrado');
    await assert.rejects(
      () => generateBatch(db2, { sessionId: s1.id, quantidade: 1, agora: D1_DEPOIS }),
      /Dia encerrado/,
    );
    await assert.rejects(
      () => createSession(db2, { atracao: 'Tardia', eventDayId: dia1.id, agora: D1_DEPOIS }),
      /Dia encerrado/,
    );
    v = await adminWristband(db2, { codigo: b, acao: 'bloquear', operador: 'Sup', clientEventId: ev(), ocorridoEm: D1_DEPOIS, agora: D1_DEPOIS });
    assert.equal(v.resultado, 'negada_dia_encerrado');
    f = await salvarFoto(db2, { codigo: a, foto: PNG_1PX, operador: 'E1', clientEventId: ev(), ocorridoEm: D1_DEPOIS, agora: D1_DEPOIS });
    assert.equal(f.ok, false);
    assert.equal(f.erro, 'dia_encerrado');

    // Planilha e log do Dia 1 inalterados após as tentativas
    const logDia1Depois = await listScans(db2, { eventDayId: dia1.id, limit: 100 });
    assert.equal(logDia1Depois.length, logDia1Antes.length);
    const planilhaDia1Depois = await listWristbandsDia(db2, { eventDayId: dia1.id });
    assert.deepEqual(
      planilhaDia1Depois.map((p) => [p.codigo, p.status, p.nome_pessoa]),
      planilhaDia1Antes.map((p) => [p.codigo, p.status, p.nome_pessoa]),
    );

    // Login no Dia 2 abre uma nova planilha
    r = await login(db2, { username: 'mateus', password: 'senha-inicial-123', agora: D2 });
    assert.equal(r.ok, true);
    assert.equal(r.dia.data, '2027-09-11');
    assert.equal(r.dia.status, 'aberto');
    assert.notEqual(r.dia.id, dia1.id);
    const dia2 = r.dia;

    // Pulseira de ontem escaneada hoje: negada como outro dia; a tentativa
    // entra no log de hoje, nunca no de ontem
    v = await scan(db2, { codigo: b, ponto: 'meet', operador: 'M1', clientEventId: ev(), ocorridoEm: D2, agora: D2 });
    assert.equal(v.resultado, 'negada_outro_dia');
    assert.match(v.mensagem, new RegExp(`${dia1.rotulo} — dia encerrado`));
    assert.equal(v.outroDia, true);
    const logDia2 = await listScans(db2, { eventDayId: dia2.id, limit: 100 });
    assert.ok(logDia2.some((l) => l.codigo === b && l.resultado === 'negada_outro_dia'));
    const logDia1Final = await listScans(db2, { eventDayId: dia1.id, limit: 100 });
    assert.equal(logDia1Final.length, logDia1Antes.length);
    assert.ok(logDia1Final.every((l) => l.event_day_id === dia1.id));

    // Dia 2 funciona normalmente com sua própria planilha
    const s2 = await createSession(db2, { atracao: 'Atração Dia 2', agora: D2 });
    assert.equal(s2.event_day_id, dia2.id);
    const [d] = await generateBatch(db2, { sessionId: s2.id, quantidade: 2, agora: D2 });
    v = await scan(db2, { codigo: d, ponto: 'entrada', nomePessoa: 'Pessoa Dia 2', operador: 'E1', clientEventId: ev(), ocorridoEm: D2, agora: D2 });
    assert.equal(v.resultado, 'ativada');
    v = await scan(db2, { codigo: d, ponto: 'meet', operador: 'M1', clientEventId: ev(), ocorridoEm: D2, agora: D2 });
    assert.equal(v.resultado, 'liberada');

    // Planilha/CSV filtram por dia: Dia 1 só tem suas 3; Dia 2 só as suas 2
    const planilha2 = await listWristbandsDia(db2, { eventDayId: dia2.id });
    assert.equal(planilha2.length, 2);
    assert.ok(planilha2.every((p) => p.atracao === 'Atração Dia 2'));
    const dias = await listEventDays(db2, { agora: D2 });
    const d1resumo = dias.find((x) => x.id === dia1.id);
    const d2resumo = dias.find((x) => x.id === dia2.id);
    assert.equal(d1resumo.status, 'encerrado');
    assert.equal(d1resumo.total, 3);
    assert.equal(d1resumo.utilizadas, 1);
    assert.equal(d2resumo.total, 2);
    assert.equal(d2resumo.utilizadas, 1);
    assert.equal(d2resumo.negadas, 1); // a tentativa da pulseira de ontem

    // Rede de segurança: Dia 3 aberto vence e é encerrado numa chamada comum
    const s3 = await createSession(db2, { atracao: 'Atração Dia 3', eventDayId: futuro.dia.id, agora: D3 });
    const [e3] = await generateBatch(db2, { sessionId: s3.id, quantidade: 1, agora: D3 });
    await scan(db2, { codigo: e3, ponto: 'entrada', nomePessoa: 'Pessoa Dia 3', operador: 'E1', clientEventId: ev(), ocorridoEm: D3, agora: D3 });
    f = await salvarFoto(db2, { codigo: e3, foto: PNG_1PX, operador: 'E1', clientEventId: ev(), ocorridoEm: D3, agora: D3 });
    assert.equal(f.ok, true);
    // Sem cron: uma consulta no dia seguinte encerra o Dia 3 e apaga a foto
    consulta = await consultaCodigo(db2, e3, { agora: D4 });
    assert.equal(consulta.foto, null);
    assert.equal(consulta.fotoEstado, 'apagada');
    assert.equal(consulta.diaPulseira.status, 'encerrado');
    assert.equal(consulta.diaAtual.data, '2027-09-13');
    assert.equal(consulta.outroDia, true);
    const diasFinal = await listEventDays(db2, { agora: D4 });
    assert.equal(diasFinal.find((x) => x.id === futuro.dia.id).status, 'encerrado');
  } finally {
    await pg2.close();
  }
});
