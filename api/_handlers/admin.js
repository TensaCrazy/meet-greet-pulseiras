import { requireAuth, handleError, methodGuard } from '../_db.js';
import { adminWristband, apagarFotosSessao } from '../_logic.js';

// Ações de admin: bloquear/reativar pulseira e apagar as fotos da sessão.
export default async function handler(req, res) {
  if (!methodGuard(req, res, ['POST'])) return;
  const usuario = await requireAuth(req, res, { admin: true });
  if (!usuario) return;
  try {
    const { codigo, acao, sessionId, clientEventId, ocorridoEm } = req.body ?? {};
    if (!acao || !clientEventId || !ocorridoEm) {
      return res.status(400).json({ erro: 'validacao', mensagem: 'acao, clientEventId e ocorridoEm são obrigatórios.' });
    }
    const operador = usuario.displayName || usuario.username;
    const agora = new Date().toISOString();
    if (acao === 'apagar_fotos') {
      if (!sessionId) return res.status(400).json({ erro: 'validacao', mensagem: 'sessionId é obrigatório para apagar as fotos.' });
      const r = await apagarFotosSessao(req.db, { sessionId: Number(sessionId), operador, clientEventId, ocorridoEm, agora });
      if (!r.ok) return res.status(409).json({ erro: r.erro, mensagem: r.mensagem });
      return res.status(200).json(r);
    }
    if (!codigo) return res.status(400).json({ erro: 'validacao', mensagem: 'codigo é obrigatório.' });
    const veredito = await adminWristband(req.db, { codigo, acao, operador, clientEventId, ocorridoEm, agora });
    return res.status(200).json(veredito);
  } catch (err) {
    return handleError(res, err);
  }
}
