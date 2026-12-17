import { getDbReady, bearerToken, handleError, methodGuard } from '../_db.js';
import { logout } from '../_logic.js';

export default async function handler(req, res) {
  if (!methodGuard(req, res, ['POST'])) return;
  try {
    const db = await getDbReady();
    await logout(db, bearerToken(req));
    return res.status(200).json({ ok: true });
  } catch (err) {
    return handleError(res, err);
  }
}
