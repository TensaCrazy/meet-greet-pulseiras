import { requireAuth, methodGuard } from '../_db.js';
import { diaCorrente } from '../_logic.js';

export default async function handler(req, res) {
  if (!methodGuard(req, res, ['GET'])) return;
  const usuario = await requireAuth(req, res, { permitirTrocaSenha: true });
  if (!usuario) return;
  const dia = await diaCorrente(req.db, { agora: new Date().toISOString() });
  return res.status(200).json({ usuario, dia });
}
