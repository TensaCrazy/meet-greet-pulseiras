import { requireAuth, handleError, methodGuard } from '../_db.js';
import { listUsers, createUser, setUserActive, resetUserPassword } from '../_logic.js';

// Gestão de usuários — somente admin.
export default async function handler(req, res) {
  if (!methodGuard(req, res, ['GET', 'POST'])) return;
  const usuario = await requireAuth(req, res, { admin: true });
  if (!usuario) return;
  try {
    if (req.method === 'GET') {
      return res.status(200).json({ usuarios: await listUsers(req.db) });
    }
    const { acao, id, username, role, displayName, password } = req.body ?? {};
    if (acao === 'criar') {
      const r = await createUser(req.db, usuario, { username, role, displayName, password });
      if (!r.ok) return res.status(400).json({ erro: 'validacao', mensagem: r.mensagem });
      return res.status(201).json(r);
    }
    if (acao === 'desativar' || acao === 'reativar') {
      if (Number(id) === usuario.id && acao === 'desativar') {
        return res.status(400).json({ erro: 'validacao', mensagem: 'Você não pode desativar a própria conta.' });
      }
      const r = await setUserActive(req.db, { id: Number(id), active: acao === 'reativar' });
      if (!r.ok) return res.status(404).json({ erro: 'validacao', mensagem: r.mensagem });
      return res.status(200).json(r);
    }
    if (acao === 'resetar_senha') {
      const r = await resetUserPassword(req.db, { id: Number(id) });
      if (!r.ok) return res.status(404).json({ erro: 'validacao', mensagem: r.mensagem });
      return res.status(200).json(r);
    }
    return res.status(400).json({ erro: 'validacao', mensagem: 'Ação inválida.' });
  } catch (err) {
    return handleError(res, err);
  }
}
