import { requireAuth, handleError, methodGuard } from '../_db.js';
import { salvarFoto, buscarFoto } from '../_logic.js';

// Foto da pessoa: POST salva/refaz (pulseira ativada), GET busca.
// Qualquer papel logado; sem login, ninguém acessa.
export default async function handler(req, res) {
  if (!methodGuard(req, res, ['GET', 'POST'])) return;
  const usuario = await requireAuth(req, res);
  if (!usuario) return;
  try {
    if (req.method === 'GET') {
      const codigo = req.query.codigo;
      if (!codigo) return res.status(400).json({ erro: 'validacao', mensagem: 'Informe o código.' });
      return res.status(200).json(await buscarFoto(req.db, codigo));
    }
    const { codigo, foto, clientEventId, ocorridoEm } = req.body ?? {};
    if (!codigo || !foto || !clientEventId || !ocorridoEm) {
      return res.status(400).json({ erro: 'validacao', mensagem: 'codigo, foto, clientEventId e ocorridoEm são obrigatórios.' });
    }
    const operador = usuario.displayName || usuario.username;
    const r = await salvarFoto(req.db, {
      codigo, foto, operador, clientEventId, ocorridoEm,
      agora: new Date().toISOString(),
    });
    if (!r.ok) return res.status(422).json(r);
    return res.status(200).json(r);
  } catch (err) {
    return handleError(res, err);
  }
}
