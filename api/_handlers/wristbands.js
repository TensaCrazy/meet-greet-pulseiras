import { requireAuth, handleError, methodGuard } from '../_db.js';
import { listWristbands, listWristbandsDia } from '../_logic.js';

// Planilha de códigos da sessão ou do dia inteiro — somente admin.
export default async function handler(req, res) {
  if (!methodGuard(req, res, ['GET'])) return;
  const usuario = await requireAuth(req, res, { admin: true });
  if (!usuario) return;
  try {
    const sessionId = Number(req.query.sessionId);
    const eventDayId = Number(req.query.eventDayId);
    if (!sessionId && !eventDayId) {
      return res.status(400).json({ erro: 'validacao', mensagem: 'sessionId ou eventDayId é obrigatório.' });
    }
    const busca = req.query.busca ?? '';
    const pulseiras = eventDayId
      ? await listWristbandsDia(req.db, { eventDayId, busca })
      : await listWristbands(req.db, { sessionId, busca });
    return res.status(200).json({ pulseiras });
  } catch (err) {
    return handleError(res, err);
  }
}
