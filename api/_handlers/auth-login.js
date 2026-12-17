import { getDbReady, handleError, methodGuard } from '../_db.js';
import { login } from '../_logic.js';

export default async function handler(req, res) {
  if (!methodGuard(req, res, ['POST'])) return;
  try {
    const db = await getDbReady();
    const { username, password } = req.body ?? {};
    if (!username || !password) {
      return res.status(400).json({ erro: 'validacao', mensagem: 'Informe usuário e senha.' });
    }
    const r = await login(db, { username, password, agora: new Date().toISOString() });
    if (!r.ok) return res.status(r.erro === 'bloqueado' ? 429 : 401).json({ erro: r.erro, mensagem: r.mensagem });
    return res.status(200).json({ token: r.token, usuario: r.usuario, dia: r.dia });
  } catch (err) {
    return handleError(res, err);
  }
}
