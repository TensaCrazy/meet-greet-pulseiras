import { requireAuth, handleError, methodGuard } from '../_db.js';
import { listScans } from '../_logic.js';

export default async function handler(req, res) {
  if (!methodGuard(req, res, ['GET'])) return;
  const usuario = await requireAuth(req, res, { admin: true });
  if (!usuario) return;
  try {
    const sessionId = req.query.sessionId ? Number(req.query.sessionId) : null;
    const eventDayId = req.query.eventDayId ? Number(req.query.eventDayId) : null;
    const log = await listScans(req.db, { sessionId, eventDayId, limit: 200 });
    return res.status(200).json({ log });
  } catch (err) {
    return handleError(res, err);
  }
}
