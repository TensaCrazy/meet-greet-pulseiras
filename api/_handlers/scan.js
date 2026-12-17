import { requireAuth, handleError, methodGuard } from '../_db.js';
import { scan } from '../_logic.js';

export default async function handler(req, res) {
  if (!methodGuard(req, res, ['POST'])) return;
  const usuario = await requireAuth(req, res);
  if (!usuario) return;
  try {
    const { codigo, ponto, nomePessoa, clientEventId, ocorridoEm } = req.body ?? {};
    if (!codigo || !ponto || !clientEventId || !ocorridoEm) {
      return res.status(400).json({ erro: 'validacao', mensagem: 'codigo, ponto, clientEventId e ocorridoEm são obrigatórios.' });
    }
    // O operador registrado é sempre o usuário logado. O dia é decidido
    // pelo relógio do servidor (agora), não pelo relógio do aparelho.
    const operador = usuario.displayName || usuario.username;
    const veredito = await scan(req.db, {
      codigo, ponto, nomePessoa, operador, clientEventId, ocorridoEm,
      agora: new Date().toISOString(),
    });
    return res.status(200).json(veredito);
  } catch (err) {
    return handleError(res, err);
  }
}
