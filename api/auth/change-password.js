import { requireAuth, handleError, methodGuard } from '../_db.js';
import { changePassword } from '../_logic.js';

export default async function handler(req, res) {
  if (!methodGuard(req, res, ['POST'])) return;
  const usuario = await requireAuth(req, res, { permitirTrocaSenha: true });
  if (!usuario) return;
  try {
    const { senhaAtual, novaSenha } = req.body ?? {};
    const r = await changePassword(req.db, usuario.id, { senhaAtual, novaSenha });
    if (!r.ok) return res.status(400).json({ erro: 'validacao', mensagem: r.mensagem });
    return res.status(200).json({ ok: true, mensagem: 'Senha alterada.' });
  } catch (err) {
    return handleError(res, err);
  }
}
