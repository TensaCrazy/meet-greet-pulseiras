import { requireAuth, handleError, methodGuard } from '../_db.js';
import { generateBatch } from '../_logic.js';

export default async function handler(req, res) {
  if (!methodGuard(req, res, ['POST'])) return;
  const usuario = await requireAuth(req, res, { admin: true });
  if (!usuario) return;
  try {
    const { sessionId, quantidade } = req.body ?? {};
    const qtd = Number(quantidade);
    if (!sessionId || !Number.isInteger(qtd) || qtd < 1 || qtd > 2000) {
      return res.status(400).json({ erro: 'validacao', mensagem: 'sessionId e quantidade (1–2000) são obrigatórios.' });
    }
    const codigos = await generateBatch(req.db, {
      sessionId,
      quantidade: qtd,
      agora: new Date().toISOString(),
    });
    return res.status(201).json({ codigos });
  } catch (err) {
    if (err.codigo === 'dia_encerrado') return res.status(409).json({ erro: 'dia_encerrado', mensagem: err.message });
    if (err.codigo === 'nao_encontrada') return res.status(404).json({ erro: 'nao_encontrada', mensagem: err.message });
    return handleError(res, err);
  }
}
