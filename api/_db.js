// Conexão com o Postgres (Neon) e utilidades HTTP das funções serverless.
import { neon } from '@neondatabase/serverless';
import { ensureSchema, authenticate, exigirPapel } from './_logic.js';

let dbCache = null;
let schemaPromise = null;

export class ConfigError extends Error {}

export function getDb() {
  if (!process.env.DATABASE_URL) {
    throw new ConfigError(
      'DATABASE_URL não definida. Crie o Postgres (integração Neon na Vercel) e defina a variável DATABASE_URL.',
    );
  }
  if (!dbCache) {
    const sql = neon(process.env.DATABASE_URL);
    dbCache = {
      query: (texto, params = []) =>
        typeof sql.query === 'function' ? sql.query(texto, params) : sql(texto, params),
    };
  }
  return dbCache;
}

export async function getDbReady() {
  const db = getDb();
  if (!schemaPromise) schemaPromise = ensureSchema(db);
  await schemaPromise;
  return db;
}

export function bearerToken(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

// Exige sessão válida. Com { admin: true }, exige papel admin (403 para operador).
// Usuário com troca de senha obrigatória só acessa /api/auth/me, /api/auth/change-password e logout.
export async function requireAuth(req, res, { admin = false, permitirTrocaSenha = false } = {}) {
  let db;
  try {
    db = await getDbReady();
  } catch (err) {
    handleError(res, err);
    return null;
  }
  const usuario = await authenticate(db, bearerToken(req));
  const papel = exigirPapel(usuario, { admin });
  if (!papel.ok) {
    res.status(papel.status).json({ erro: papel.status === 403 ? 'papel' : 'sessao', mensagem: papel.mensagem });
    return null;
  }
  if (usuario.mustChangePassword && !permitirTrocaSenha) {
    res.status(403).json({ erro: 'troca_senha', mensagem: 'Troque a senha temporária antes de continuar.' });
    return null;
  }
  req.usuario = usuario;
  req.db = db;
  return usuario;
}

export function handleError(res, err) {
  if (err instanceof ConfigError) {
    return res.status(503).json({ erro: 'config', mensagem: err.message });
  }
  console.error(err);
  return res.status(500).json({ erro: 'interno', mensagem: 'Erro interno do servidor.' });
}

export function methodGuard(req, res, methods) {
  if (!methods.includes(req.method)) {
    res.status(405).json({ erro: 'metodo', mensagem: `Método ${req.method} não permitido.` });
    return false;
  }
  return true;
}
