import { getDbReady, requireAuth, handleError, methodGuard } from '../_db.js';
import { bootstrapAdmin, seedTestSession } from '../_logic.js';

// Setup inicial: cria as tabelas e o administrador inicial (ADMIN_USERNAME/ADMIN_PASSWORD)
// apenas se ainda não existir nenhum usuário. Depois disso, exige login de admin.
export default async function handler(req, res) {
  if (!methodGuard(req, res, ['POST'])) return;
  try {
    const db = await getDbReady();
    const total = (await db.query(`SELECT COUNT(*)::int AS n FROM users`))[0].n;

    if (total === 0) {
      const boot = await bootstrapAdmin(db, {
        username: process.env.ADMIN_USERNAME,
        password: process.env.ADMIN_PASSWORD,
      });
      if (!boot.criado) {
        return res.status(503).json({
          erro: 'config',
          mensagem: 'Defina ADMIN_USERNAME e ADMIN_PASSWORD nas variáveis de ambiente e chame o setup de novo.',
        });
      }
      let teste = null;
      if (req.body?.seedTeste) {
        const r = await seedTestSession(db, { agora: new Date().toISOString() });
        teste = { sessaoId: r.sessao?.id ?? null, criada: r.criada, dia: r.dia };
      }
      return res.status(200).json({
        ok: true,
        mensagem: 'Administrador inicial criado. Faça login e troque a senha.',
        admin: boot.usuario,
        teste,
      });
    }

    const usuario = await requireAuth(req, res, { admin: true });
    if (!usuario) return;
    let teste = null;
    if (req.body?.seedTeste) {
      const r = await seedTestSession(db, { agora: new Date().toISOString() });
      teste = { sessaoId: r.sessao?.id ?? null, criada: r.criada, dia: r.dia };
    }
    return res.status(200).json({ ok: true, mensagem: 'Banco pronto: tabelas criadas/verificadas.', teste });
  } catch (err) {
    return handleError(res, err);
  }
}
