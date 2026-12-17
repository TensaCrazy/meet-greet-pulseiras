import { requireAuth, handleError, methodGuard } from '../_db.js';
import { createSession, listSessions } from '../_logic.js';

export default async function handler(req, res) {
  if (!methodGuard(req, res, ['GET', 'POST'])) return;
  const usuario = await requireAuth(req, res, { admin: true });
  if (!usuario) return;
  try {
    const agora = new Date().toISOString();
    if (req.method === 'GET') {
      const eventDayId = req.query.eventDayId ? Number(req.query.eventDayId) : null;
      return res.status(200).json({ sessoes: await listSessions(req.db, { eventDayId }) });
    }
    const { atracao, dataHora, capacidade, eventDayId } = req.body ?? {};
    if (!atracao) return res.status(400).json({ erro: 'validacao', mensagem: 'atracao é obrigatória.' });
    const sessao = await createSession(req.db, {
      atracao,
      dataHora: dataHora || null,
      capacidade: capacidade ?? null,
      eventDayId: eventDayId ? Number(eventDayId) : null,
      agora,
    });
    return res.status(201).json({ sessao });
  } catch (err) {
    if (err.codigo === 'dia_encerrado') return res.status(409).json({ erro: 'dia_encerrado', mensagem: err.message });
    if (err.codigo === 'nao_encontrada') return res.status(404).json({ erro: 'nao_encontrada', mensagem: err.message });
    return handleError(res, err);
  }
}
