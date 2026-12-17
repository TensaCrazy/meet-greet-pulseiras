import { getDbReady, handleError, methodGuard } from '../_db.js';
import { fecharDiaCorrente, cronAutorizado } from '../_logic.js';

// Cron diário (23h59 America/Rio_Branco = 04:59 UTC): encerra o dia —
// apaga as fotos do dia e fecha a planilha (dia encerrado é imutável).
// Protegido por CRON_SECRET; sem segredo válido, 401.
export default async function handler(req, res) {
  if (!methodGuard(req, res, ['GET', 'POST'])) return;
  if (!cronAutorizado(req.headers.authorization, process.env.CRON_SECRET)) {
    return res.status(401).json({ erro: 'nao_autorizado', mensagem: 'Segredo do cron inválido ou ausente.' });
  }
  try {
    const db = req.db ?? (await getDbReady());
    const { diasFechados, fotosApagadas } = await fecharDiaCorrente(db, { agora: req.agora ?? null });
    return res.status(200).json({ ok: true, diasFechados, fotosApagadas, apagadas: fotosApagadas });
  } catch (err) {
    return handleError(res, err);
  }
}
