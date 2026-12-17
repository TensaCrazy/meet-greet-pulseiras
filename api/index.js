// Roteador único da API (catch-all do Vercel).
//
// O plano Hobby da Vercel permite no máximo 12 Serverless Functions por
// deployment; por isso TODAS as rotas /api/... são atendidas por esta única
// função, que despacha para os handlers em api/_handlers/ (arquivos com
// prefixo _ não viram funções). Caminhos, métodos e respostas são os mesmos
// de quando cada rota era um arquivo próprio.
import authLogin from './_handlers/auth-login.js';
import authLogout from './_handlers/auth-logout.js';
import authMe from './_handlers/auth-me.js';
import authChangePassword from './_handlers/auth-change-password.js';
import setup from './_handlers/setup.js';
import sessions from './_handlers/sessions.js';
import days from './_handlers/days.js';
import batch from './_handlers/batch.js';
import wristbands from './_handlers/wristbands.js';
import scan from './_handlers/scan.js';
import consulta from './_handlers/consulta.js';
import foto from './_handlers/foto.js';
import log from './_handlers/log.js';
import admin from './_handlers/admin.js';
import users from './_handlers/users.js';
import cronFecharDia from './_handlers/cron-fechar-dia.js';

const ROTAS = new Map([
  ['auth/login', { metodos: ['POST'], handler: authLogin }],
  ['auth/logout', { metodos: ['POST'], handler: authLogout }],
  ['auth/me', { metodos: ['GET'], handler: authMe }],
  ['auth/change-password', { metodos: ['POST'], handler: authChangePassword }],
  ['setup', { metodos: ['POST'], handler: setup }],
  ['sessions', { metodos: ['GET', 'POST'], handler: sessions }],
  ['days', { metodos: ['GET', 'POST'], handler: days }],
  ['batch', { metodos: ['POST'], handler: batch }],
  ['wristbands', { metodos: ['GET'], handler: wristbands }],
  ['scan', { metodos: ['POST'], handler: scan }],
  ['consulta', { metodos: ['GET'], handler: consulta }],
  ['foto', { metodos: ['GET', 'POST'], handler: foto }],
  ['log', { metodos: ['GET'], handler: log }],
  ['admin', { metodos: ['POST'], handler: admin }],
  ['users', { metodos: ['GET', 'POST'], handler: users }],
  ['cron/fechar-dia', { metodos: ['GET', 'POST'], handler: cronFecharDia }],
]);

function caminhoDaRota(req) {
  // Na Vercel, o rewrite de vercel.json entrega a rota original em ?__rota=...
  const viaRewrite = req.query?.__rota;
  if (typeof viaRewrite === 'string' && viaRewrite) {
    return viaRewrite.split('/').filter(Boolean).map((s) => decodeURIComponent(s)).join('/');
  }
  let pathname = '';
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    pathname = String(req.url ?? '').split('?')[0];
  }
  const segmentos = pathname.split('/').filter(Boolean);
  if (segmentos[0] === 'api') segmentos.shift();
  return segmentos.map((s) => decodeURIComponent(s)).join('/');
}

export default async function handler(req, res) {
  const rota = ROTAS.get(caminhoDaRota(req));
  if (!rota) {
    return res.status(404).json({ erro: 'nao_encontrada', mensagem: 'Rota não encontrada.' });
  }
  if (!rota.metodos.includes(req.method)) {
    return res.status(405).json({ erro: 'metodo', mensagem: `Método ${req.method} não permitido.` });
  }
  return rota.handler(req, res);
}
