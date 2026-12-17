import { requireAuth, handleError, methodGuard } from '../_db.js';
import { consultaCodigo } from '../_logic.js';

// Consulta de um código: status, contagem de escaneamentos e histórico resumido.
// Qualquer papel logado pode consultar.
export default async function handler(req, res) {
  if (!methodGuard(req, res, ['GET'])) return;
  const usuario = await requireAuth(req, res);
  if (!usuario) return;
  try {
    const codigo = req.query.codigo;
    if (!codigo) return res.status(400).json({ erro: 'validacao', mensagem: 'Informe o código.' });
    return res.status(200).json(await consultaCodigo(req.db, codigo, { agora: new Date().toISOString() }));
  } catch (err) {
    return handleError(res, err);
  }
}
