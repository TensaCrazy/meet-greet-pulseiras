import { requireAuth, handleError, methodGuard } from '../_db.js';
import { listEventDays, createEventDay, diaCorrente } from '../_logic.js';

// Dias do evento: GET lista os dias com contadores (admin) e o dia corrente;
// POST cria um dia futuro com rótulo próprio (admin).
export default async function handler(req, res) {
  if (!methodGuard(req, res, ['GET', 'POST'])) return;
  const usuario = await requireAuth(req, res, { admin: true });
  if (!usuario) return;
  try {
    const agora = new Date().toISOString();
    if (req.method === 'GET') {
      const [dias, diaAtual] = [await listEventDays(req.db, { agora }), await diaCorrente(req.db, { agora })];
      return res.status(200).json({ dias, diaAtual });
    }
    const { data, rotulo } = req.body ?? {};
    const r = await createEventDay(req.db, { data, rotulo: rotulo || null, agora });
    if (!r.ok) return res.status(422).json({ erro: 'validacao', mensagem: r.mensagem });
    return res.status(201).json(r);
  } catch (err) {
    return handleError(res, err);
  }
}
