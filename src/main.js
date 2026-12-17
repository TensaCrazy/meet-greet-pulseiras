import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { gerarPdfQRCodes } from './pdf.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const LS_TOKEN = 'mg-token';
const LS_USUARIO = 'mg-usuario';
const LS_FILA = 'mg-fila-v2';

let token = localStorage.getItem(LS_TOKEN) || '';
let usuario = JSON.parse(localStorage.getItem(LS_USUARIO) || 'null');
let sessaoAtual = null;
let sessoesCache = [];
let pulseirasCache = [];
let diaAtual = null; // dia corrente (hoje), vindo do login/me
let diasCache = [];
let diaSelecionadoId = null; // dia aberto no Painel

// ---------- utilidades ----------
const agoraISO = () => new Date().toISOString();
const novoId = () => (crypto.randomUUID ? crypto.randomUUID() : `ev-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
const fmtData = (iso) => (iso ? new Date(iso).toLocaleString('pt-BR') : '—');
const fmtDiaData = (data) => {
  if (!data) return '';
  const [a, m, d] = String(data).slice(0, 10).split('-');
  return `${d}/${m}/${a}`;
};
const rotuloDia = (dia) => (dia ? `${dia.rotulo} · ${fmtDiaData(dia.data)}` : '');

function atualizarBannerDia() {
  const el = $('#dia-banner');
  if (!diaAtual) { el.hidden = true; return; }
  el.hidden = false;
  el.className = 'dia-banner' + (diaAtual.encerrado ? ' encerrado' : '');
  el.textContent = diaAtual.encerrado
    ? `${rotuloDia(diaAtual)} — dia encerrado. A planilha está fechada; novas ativações só no próximo dia.`
    : `Hoje: ${rotuloDia(diaAtual)} — planilha do dia aberta.`;
}
const vibrar = (p) => { try { navigator.vibrate?.(p); } catch { /* sem vibração */ } };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(caminho, { metodo = 'GET', corpo = null } = {}) {
  const resp = await fetch(caminho, {
    method: metodo,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const dados = await resp.json().catch(() => ({}));
  if (resp.status === 401) {
    const e = new Error(dados.mensagem || 'Sessão expirada. Faça login de novo.');
    e.tipo = 'sessao';
    throw e;
  }
  if (!resp.ok) {
    const e = new Error(dados.mensagem || `Erro ${resp.status}`);
    e.tipo = dados.erro || 'http';
    e.status = resp.status;
    throw e;
  }
  return dados;
}

// ---------- fila offline (por usuário) ----------
const lerFila = () => JSON.parse(localStorage.getItem(LS_FILA) || '[]');
const gravarFila = (f) => { localStorage.setItem(LS_FILA, JSON.stringify(f)); atualizarFaixaFila(); };

function atualizarFaixaFila() {
  const f = lerFila();
  const minhas = usuario ? f.filter((i) => i.username === usuario.username).length : 0;
  const outras = f.length - minhas;
  const bytesFotos = f.filter((i) => i.tipo === 'foto').reduce((s, i) => s + (i.payload.foto?.length || 0), 0);
  $('#faixa-fila').hidden = f.length === 0;
  $('#faixa-fila-texto').textContent =
    (minhas ? `${minhas} registro(s) seus aguardando confirmação. ` : '') +
    (outras ? `${outras} de outro usuário aguardando o login dele. ` : '') +
    (bytesFotos > 4_000_000 ? 'A fila está grande por causa das fotos — sincronize assim que houver internet.' : '');
}

async function sincronizar() {
  if (!usuario || !token) return;
  const fila = lerFila();
  const minhas = fila.filter((i) => i.username === usuario.username);
  if (!minhas.length) { atualizarFaixaFila(); return; }
  const restantes = fila.filter((i) => i.username !== usuario.username);
  const resultados = [];
  for (const item of minhas) {
    try {
      const caminho = item.tipo === 'foto' ? '/api/foto' : '/api/scan';
      const v = await api(caminho, { metodo: 'POST', corpo: item.payload });
      resultados.push({ codigo: item.payload.codigo, resultado: v.resultado || 'foto_registrada' });
    } catch (e) {
      restantes.push(item); // sem rede ou sessão expirada: espera novo login/conexão
      if (e.tipo === 'sessao') break;
    }
  }
  gravarFila(restantes);
  if (resultados.length) {
    const negados = resultados.filter((r) => r.resultado.startsWith('negada') || r.resultado === 'ja_ativada');
    const rel = $('#relatorio-sync');
    rel.hidden = false;
    rel.innerHTML = `<strong>Sincronização:</strong> ${resultados.length} confirmado(s)` +
      (negados.length ? `, ${negados.length} negado(s) na confirmação: ${negados.map((r) => r.codigo).join(', ')}` : ', nenhum negado') + '.';
    setTimeout(() => { rel.hidden = true; }, 12000);
    if (sessaoAtual) carregarSessao(sessaoAtual.id).catch(() => {});
  }
}

// ---------- veredito ----------
const VEREDITOS = {
  ativada: { cor: 'verde', icone: '✓', titulo: 'Pulseira ativada', vibra: [80] },
  liberada: { cor: 'verde', icone: '✓', titulo: 'LIBERADO', vibra: [80] },
  ja_ativada: { cor: 'ambar', icone: '!', titulo: 'Já ativada', vibra: [120, 60, 120] },
  negada_ja_utilizada: { cor: 'vermelho', icone: '✕', titulo: 'JÁ UTILIZADA', vibra: [220, 80, 220] },
  negada_nao_ativada: { cor: 'vermelho', icone: '✕', titulo: 'NÃO ATIVADA', vibra: [220, 80, 220] },
  negada_bloqueada: { cor: 'vermelho', icone: '✕', titulo: 'BLOQUEADA', vibra: [220, 80, 220] },
  negada_nao_encontrada: { cor: 'vermelho', icone: '✕', titulo: 'NÃO ENCONTRADA', vibra: [220, 80, 220] },
  negada_outro_dia: { cor: 'vermelho', icone: '✕', titulo: 'OUTRO DIA', vibra: [220, 80, 220] },
  negada_dia_encerrado: { cor: 'vermelho', icone: '✕', titulo: 'DIA ENCERRADO', vibra: [220, 80, 220] },
  offline: { cor: 'ambar', icone: '◷', titulo: 'Registrado no aparelho', vibra: [120, 60, 120] },
};

let vereditoTimer = null;
function mostrarVeredito(resultado, detalheHTML, { autoFechar = 0 } = {}) {
  const v = VEREDITOS[resultado] || VEREDITOS.negada_nao_encontrada;
  const el = $('#veredito');
  el.className = v.cor;
  $('#veredito-icone').textContent = v.icone;
  $('#veredito-titulo').textContent = v.titulo;
  $('#veredito-detalhe').innerHTML = detalheHTML;
  el.hidden = false;
  vibrar(v.vibra);
  clearTimeout(vereditoTimer);
  if (autoFechar) vereditoTimer = setTimeout(fecharVeredito, autoFechar);
}
function fecharVeredito() { $('#veredito').hidden = true; }
$('#veredito').addEventListener('click', fecharVeredito);

function detalheVeredito(v) {
  const nome = v.nomePessoa ? `<span class="nome">${esc(v.nomePessoa)}</span>` : '';
  const contagem = typeof v.scanCount === 'number' ? `\nEscaneamentos deste QR: ${v.scanCount}` : '';
  switch (v.resultado) {
    case 'ativada': return `${nome}${v.codigo}\nAtivada por ${esc(v.ativadaPor || '')}${contagem}`;
    case 'liberada': return `${nome}Confira o nome com a pessoa.\n${v.codigo}${contagem}`;
    case 'ja_ativada': return `${nome}Ativada em ${fmtData(v.ativadaEm)} por ${esc(v.ativadaPor || '—')}.\n${v.codigo}${contagem}`;
    case 'negada_ja_utilizada': return `Utilizada em ${fmtData(v.utilizadaEm)}\npor ${esc(v.utilizadaPor || '—')}.\n${v.codigo}${contagem}`;
    case 'negada_nao_ativada': return `Esta pulseira não passou pela ativação na entrada.\n${v.codigo}${contagem}`;
    case 'negada_bloqueada': return `Pulseira bloqueada pela organização.\n${v.codigo}${contagem}`;
    case 'negada_nao_encontrada': return `Código não encontrado no banco.\n${v.codigo || ''}${contagem}`;
    case 'negada_outro_dia': return `${v.mensagem || 'Pulseira de outro dia.'}\n${v.codigo || ''}${contagem}`;
    case 'negada_dia_encerrado': return `${v.mensagem || 'Dia encerrado.'}\n${v.codigo || ''}${contagem}`;
    default: return v.codigo || '';
  }
}

// Aviso quando não há foto para comparar: nunca teve x apagada no fim do dia.
const avisoSemFoto = (r) => `<div class="aviso-sem-foto">${r?.fotoEstado === 'apagada'
  ? 'Foto apagada no fim do dia — confira o documento da pessoa'
  : 'Sem foto — confira o documento da pessoa'}</div>`;

// Tela do Meet: código em destaque, QR pequeno, foto grande para comparar
// o rosto, nome, contagem e histórico resumido.
async function meetDetalheHTML(v) {
  let qr = '';
  try { qr = await QRCode.toDataURL(v.codigo, { width: 160, margin: 1 }); } catch { /* sem QR decorativo */ }
  const foto = v.foto
    ? `<img class="foto-meet" alt="Foto da pessoa" src="${v.foto}" />`
    : ((v.resultado === 'liberada' || v.resultado === 'negada_ja_utilizada') ? avisoSemFoto(v) : '');
  const nome = v.nomePessoa ? `<span class="nome">${esc(v.nomePessoa)}</span>` : '';
  const diaLinha = v.diaPulseira
    ? `<div>Pulseira do <strong>${esc(rotuloDia(v.diaPulseira))}</strong>${v.diaPulseira.encerrado ? ' (encerrado)' : ''}</div>`
    : '';
  const hist = (v.historico || []).slice(0, 5).map((h) =>
    `<div class="hist-meet">${ROTULOS[h.resultado] || h.resultado} · ${h.ponto} · ${fmtData(h.ocorridoEm)} · ${esc(h.operador || '—')}</div>`).join('');
  return `<div class="codigo-meet">${esc(v.codigo || '')}</div>` +
    (qr ? `<img class="qr-meet" alt="QR ${esc(v.codigo || '')}" src="${qr}" />` : '') +
    foto + nome + diaLinha +
    `<div>Escaneamentos deste QR: <strong>${v.scanCount ?? 0}</strong></div>` +
    (v.resultado === 'negada_ja_utilizada' ? `<div>Utilizada em ${fmtData(v.utilizadaEm)} por ${esc(v.utilizadaPor || '—')}</div>` : '') +
    (v.resultado === 'negada_nao_ativada' ? '<div>Esta pulseira não passou pela ativação na entrada.</div>' : '') +
    (v.resultado === 'negada_bloqueada' ? '<div>Pulseira bloqueada pela organização.</div>' : '') +
    (v.resultado === 'negada_nao_encontrada' ? '<div>Código não encontrado no banco.</div>' : '') +
    (v.resultado === 'negada_outro_dia' ? `<div>${esc(v.mensagem || 'Pulseira de outro dia.')}</div>` : '') +
    (v.resultado === 'negada_dia_encerrado' ? `<div>${esc(v.mensagem || 'Dia encerrado.')}</div>` : '') +
    (hist ? `<div class="historico-meet">${hist}</div>` : '');
}

// ---------- escaneamento ----------
async function escanear(ponto, codigoBruto) {
  const codigo = String(codigoBruto || '').trim().toUpperCase().replace(/^ANACMG:/, '');
  if (!codigo) return;
  if (ponto === 'consultar') return consultar(codigo);
  if (ponto === 'entrada') return entradaEtapa1(codigo);
  const payload = { codigo, ponto, clientEventId: novoId(), ocorridoEm: agoraISO() };
  try {
    const v = await api('/api/scan', { metodo: 'POST', corpo: payload });
    mostrarVeredito(v.resultado, await meetDetalheHTML(v), { autoFechar: 10000 });
  } catch (e) {
    if (e.tipo === 'sessao') {
      mostrarVeredito('negada_nao_encontrada', 'Sua sessão expirou.\nFaça login de novo — a fila deste aparelho fica guardada.');
      sairParaLogin();
      return;
    }
    const fila = lerFila();
    fila.push({ username: usuario.username, payload });
    gravarFila(fila);
    mostrarVeredito('offline',
      `Aguardando confirmação do servidor.\n${codigo}\nSem internet, vale um validador por sessão até sincronizar.`);
  }
}

// ---------- entrada em duas etapas ----------
// Etapa 1: escaneia e mostra código, status e contagem (só leitura).
// Etapa 2: formulário com o nome (obrigatório) para ativar; depois, a foto.
let entradaAtual = null; // { codigo, etapa: 'formulario' | 'confirmada' | 'veredito' | 'offline' }

function historicoHTML(historico) {
  if (!historico?.length) return '<p class="ajuda">Nenhum escaneamento ainda.</p>';
  return historico.map((h) =>
    `<div class="log-item"><strong>${ROTULOS[h.resultado] || h.resultado}</strong> · ${h.ponto}<br><small>${fmtData(h.ocorridoEm)} · ${esc(h.operador || '—')}</small></div>`).join('');
}

function cabecalhoCodigoHTML(r) {
  const selo = r.encontrada ? `<span class="selo ${r.status}">${r.status}</span>` : '<span class="selo bloqueada">não encontrada</span>';
  const diaLinha = r.diaPulseira
    ? `<p class="dia-linha">Pulseira do <strong>${esc(rotuloDia(r.diaPulseira))}</strong>${r.diaPulseira.encerrado ? ' <span class="selo encerrado">Encerrado</span>' : ''}</p>`
    : '';
  return `<div class="detalhe-topo"><span class="codigo-grande">${esc(r.codigo)}</span> ${selo}</div>
    ${diaLinha}
    <p class="contagem">Escaneamentos deste QR: <strong>${r.scanCount ?? r.totalEscaneamentos ?? 0}</strong></p>`;
}

function formularioAtivacaoHTML() {
  return `<label>Nome da pessoa (obrigatório)
      <input id="entrada-nome" type="text" autocomplete="off" placeholder="Nome de quem recebe a pulseira" />
    </label>
    <p class="ajuda">Depois de ativar, o app pede a foto da pessoa para conferência no Meet.</p>
    <p id="entrada-erro" class="erro" hidden></p>
    <button id="entrada-ativar" class="btn btn-laranja">Ativar pulseira</button>
    <button id="entrada-limpar" class="btn btn-claro">Cancelar</button>`;
}

function ligarFormularioAtivacao() {
  $('#entrada-ativar').onclick = confirmarAtivacao;
  $('#entrada-limpar').onclick = limparEntrada;
  $('#entrada-nome').focus();
}

function limparEntrada() {
  entradaAtual = null;
  $('#entrada-detalhe').innerHTML = '';
}

function erroEntrada(msg) {
  const e = $('#entrada-erro');
  if (e) { e.textContent = msg; e.hidden = false; }
}

async function entradaEtapa1(codigo, forcar = false) {
  if (!forcar && entradaAtual?.codigo === codigo) return; // já está na tela (câmera relê o mesmo QR)
  const caixa = $('#entrada-detalhe');
  caixa.innerHTML = '<div class="cartao"><p class="ajuda">Consultando o código…</p></div>';
  try {
    const r = await api(`/api/consulta?codigo=${encodeURIComponent(codigo)}`);
    renderEntradaConsulta(r);
  } catch (e) {
    if (e.tipo === 'sessao') {
      mostrarVeredito('negada_nao_encontrada', 'Sua sessão expirou.\nFaça login de novo — a fila deste aparelho fica guardada.');
      sairParaLogin();
      return;
    }
    // Sem conexão: a consulta não é possível, mas a ativação pode ser
    // registrada no aparelho e confirmada na sincronização.
    entradaAtual = { codigo, etapa: 'offline' };
    caixa.innerHTML = `<div class="cartao">
      <div class="detalhe-topo"><span class="codigo-grande">${esc(codigo)}</span> <span class="selo emitida">sem conexão</span></div>
      <p>Não foi possível consultar o servidor agora. Preencha os dados para registrar a ativação neste aparelho; ela é confirmada quando a internet voltar.</p>
      ${formularioAtivacaoHTML()}
    </div>`;
    ligarFormularioAtivacao();
  }
}

function renderEntradaConsulta(r) {
  const caixa = $('#entrada-detalhe');
  if (!r.encontrada) {
    entradaAtual = { codigo: r.codigo, etapa: 'veredito' };
    caixa.innerHTML = `<div class="cartao">${cabecalhoCodigoHTML(r)}
      <p class="erro">Código não encontrado no banco. Confira a pulseira e tente de novo.</p>
      <h3>Últimos escaneamentos</h3>${historicoHTML(r.historico)}
      <button id="entrada-limpar" class="btn btn-claro">Escanear outra pulseira</button></div>`;
    $('#entrada-limpar').onclick = limparEntrada;
    vibrar([220, 80, 220]);
    return;
  }
  if (r.outroDia || r.diaAtual?.encerrado) {
    // Pulseira de outro dia (ou dia de hoje já encerrado): veredito sem formulário.
    entradaAtual = { codigo: r.codigo, etapa: 'veredito' };
    const explicacao = r.outroDia
      ? (r.diaEncerrado
        ? `Pulseira do <strong>${esc(rotuloDia(r.diaPulseira))}</strong> — dia encerrado. Ela não vale para hoje e a planilha daquele dia está fechada.`
        : `Pulseira do <strong>${esc(rotuloDia(r.diaPulseira))}</strong> — não é o dia de hoje.`)
      : 'O dia de hoje já foi encerrado (23h59). A planilha está fechada; novas ativações só no próximo dia.';
    caixa.innerHTML = `<div class="cartao">${cabecalhoCodigoHTML(r)}
      ${r.nomePessoa ? `<p><strong>${esc(r.nomePessoa)}</strong></p>` : ''}
      ${r.foto ? `<img class="foto-consulta" alt="Foto da pessoa" src="${r.foto}" />` : ''}
      <p class="erro">${explicacao}</p>
      <h3>Últimos escaneamentos</h3>${historicoHTML(r.historico)}
      <button id="entrada-limpar" class="btn btn-claro">Escanear outra pulseira</button></div>`;
    $('#entrada-limpar').onclick = limparEntrada;
    vibrar([220, 80, 220]);
    return;
  }
  if (r.status === 'emitida') {
    entradaAtual = { codigo: r.codigo, etapa: 'formulario' };
    caixa.innerHTML = `<div class="cartao">${cabecalhoCodigoHTML(r)}
      <h3>Últimos escaneamentos</h3>${historicoHTML(r.historico)}
      ${formularioAtivacaoHTML()}
    </div>`;
    ligarFormularioAtivacao();
    return;
  }
  // Já ativada, utilizada ou bloqueada: veredito sem formulário.
  entradaAtual = { codigo: r.codigo, etapa: 'veredito' };
  const explicacao = {
    ativada: `Esta pulseira já está ativada${r.nomePessoa ? ` para <strong>${esc(r.nomePessoa)}</strong>` : ''} em ${fmtData(r.ativadaEm)} por ${esc(r.ativadaPor || '—')}.`,
    utilizada: `Esta pulseira já foi utilizada no Meet em ${fmtData(r.utilizadaEm)} por ${esc(r.utilizadaPor || '—')}.`,
    bloqueada: 'Esta pulseira está bloqueada pela organização.',
  }[r.status] || '';
  const podeFoto = r.status === 'ativada' || r.status === 'utilizada';
  caixa.innerHTML = `<div class="cartao">${cabecalhoCodigoHTML(r)}
    ${r.nomePessoa ? `<p><strong>${esc(r.nomePessoa)}</strong></p>` : ''}
    ${r.foto ? `<img class="foto-consulta" alt="Foto da pessoa" src="${r.foto}" />` : (podeFoto ? avisoSemFoto(r) : '')}
    <p>${explicacao}</p>
    <h3>Últimos escaneamentos</h3>${historicoHTML(r.historico)}
    ${podeFoto ? `<button id="entrada-foto" class="btn btn-claro">${r.foto ? 'Refazer foto' : 'Tirar foto da pessoa'}</button>` : ''}
    <button id="entrada-limpar" class="btn btn-claro">Escanear outra pulseira</button></div>`;
  $('#entrada-limpar').onclick = limparEntrada;
  if (podeFoto) $('#entrada-foto').onclick = () => abrirFoto(r.codigo, () => entradaEtapa1(r.codigo, true));
  vibrar([120, 60, 120]);
}

async function confirmarAtivacao() {
  if (!entradaAtual) return;
  const nome = $('#entrada-nome').value.trim();
  if (!nome) { erroEntrada('Informe o nome da pessoa para ativar a pulseira.'); $('#entrada-nome').focus(); return; }
  const payload = {
    codigo: entradaAtual.codigo,
    ponto: 'entrada',
    nomePessoa: nome,
    clientEventId: novoId(),
    ocorridoEm: agoraISO(),
  };
  try {
    const v = await api('/api/scan', { metodo: 'POST', corpo: payload });
    if (v.resultado === 'negada_sem_nome') {
      erroEntrada(v.mensagem || 'Informe o nome da pessoa para ativar a pulseira.');
      return;
    }
    if (v.resultado === 'ativada') {
      entradaAtual = { codigo: v.codigo, etapa: 'confirmada' };
      mostrarVeredito('ativada', detalheVeredito(v));
      // Etapa da foto: abre ao fechar o veredito (toque para continuar).
      $('#veredito').onclick = () => {
        fecharVeredito();
        $('#veredito').onclick = fecharVeredito;
        abrirFoto(v.codigo, (fotoSalva) => renderConfirmada(v, fotoSalva));
      };
      renderConfirmada(v, null);
      return;
    }
    // Estado mudou entre a consulta e a confirmação: mostra o veredito atual.
    renderEntradaConsulta({
      encontrada: v.resultado !== 'negada_nao_encontrada',
      codigo: v.codigo, status: v.statusAtual, nomePessoa: v.nomePessoa,
      foto: v.foto, temFoto: v.temFoto, semFoto: v.semFoto, fotoEstado: v.fotoEstado,
      ativadaEm: v.ativadaEm, ativadaPor: v.ativadaPor,
      utilizadaEm: v.utilizadaEm, utilizadaPor: v.utilizadaPor,
      scanCount: v.scanCount, historico: v.historico,
      diaPulseira: v.diaPulseira, diaAtual: v.diaAtual,
      outroDia: v.outroDia, diaEncerrado: v.diaEncerrado,
    });
  } catch (e) {
    if (e.tipo === 'sessao') {
      mostrarVeredito('negada_nao_encontrada', 'Sua sessão expirou.\nFaça login de novo — a fila deste aparelho fica guardada.');
      sairParaLogin();
      return;
    }
    const fila = lerFila();
    fila.push({ username: usuario.username, payload });
    gravarFila(fila);
    entradaAtual = { codigo: payload.codigo, etapa: 'confirmada' };
    $('#entrada-detalhe').innerHTML = `<div class="cartao">
      <div class="detalhe-topo"><span class="codigo-grande">${esc(payload.codigo)}</span> <span class="selo emitida">aguardando confirmação</span></div>
      <p><strong>${esc(nome)}</strong></p>
      <p>Ativação registrada neste aparelho. Ela é confirmada quando a internet voltar.</p>
      <button id="entrada-foto" class="btn btn-laranja">Tirar foto da pessoa</button>
      <button id="entrada-limpar" class="btn btn-claro">Escanear outra pulseira</button></div>`;
    $('#entrada-limpar').onclick = limparEntrada;
    $('#entrada-foto').onclick = () => abrirFoto(payload.codigo, () => {});
    mostrarVeredito('offline', `Aguardando confirmação do servidor.\n${payload.codigo}`);
  }
}

function renderConfirmada(v, fotoSalva) {
  $('#entrada-detalhe').innerHTML = `<div class="cartao">
    ${cabecalhoCodigoHTML({ codigo: v.codigo, encontrada: true, status: 'ativada', scanCount: v.scanCount, diaPulseira: v.diaPulseira })}
    <p><strong>${esc(v.nomePessoa)}</strong></p>
    ${fotoSalva ? `<img class="foto-consulta" alt="Foto da pessoa" src="${fotoSalva}" />` : avisoSemFoto(v)}
    <p>Pulseira ativada. Contagem atualizada acima.</p>
    <h3>Últimos escaneamentos</h3>${historicoHTML(v.historico)}
    <button id="entrada-foto" class="btn btn-claro">${fotoSalva ? 'Refazer foto' : 'Tirar foto da pessoa'}</button>
    <button id="entrada-limpar" class="btn btn-laranja">Escanear outra pulseira</button></div>`;
  $('#entrada-limpar').onclick = limparEntrada;
  $('#entrada-foto').onclick = () => abrirFoto(v.codigo, (f) => renderConfirmada(v, f));
}

// ---------- foto da pessoa ----------
let fotoCtx = null; // { codigo, aoTerminar, stream, dataUrl }

function comprimirFoto(fonte, largura, altura) {
  const escala = Math.min(1, 640 / Math.max(largura, altura));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(largura * escala);
  canvas.height = Math.round(altura * escala);
  canvas.getContext('2d').drawImage(fonte, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.7);
}

function fotoErro(msg) {
  const e = $('#foto-erro');
  e.textContent = msg;
  e.hidden = !msg;
}

function fotoMostrarCaptura() {
  $('#foto-capturar').hidden = false;
  $('#foto-usar').hidden = true;
  $('#foto-refazer').hidden = true;
  $('#foto-preview').hidden = true;
  $('#foto-video').hidden = false;
  $('#foto-espera').hidden = true;
}

async function abrirFoto(codigo, aoTerminar) {
  fecharFoto();
  fotoCtx = { codigo, aoTerminar, stream: null, dataUrl: null };
  $('#foto-titulo').textContent = 'Tirar foto da pessoa';
  $('#foto-ajuda').textContent = `Pulseira ${codigo}. A foto aparece na tela do Meet para comparar o rosto.`;
  fotoErro('');
  $('#foto-modal').hidden = false;
  $('#foto-capturar').hidden = false;
  $('#foto-usar').hidden = true;
  $('#foto-refazer').hidden = true;
  $('#foto-preview').hidden = true;
  $('#foto-video').hidden = true;
  $('#foto-espera').hidden = false;
  $('#foto-espera').textContent = 'Abrindo câmera…';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    if (!fotoCtx || fotoCtx.codigo !== codigo) { stream.getTracks().forEach((t) => t.stop()); return; }
    fotoCtx.stream = stream;
    const video = $('#foto-video');
    video.srcObject = stream;
    await video.play();
    fotoMostrarCaptura();
  } catch {
    // Reserva: câmera do aparelho via seletor de arquivo.
    $('#foto-espera').textContent = 'Câmera direta indisponível. Toque em "Capturar foto" para usar a câmera do aparelho.';
    $('#foto-capturar').hidden = false;
  }
}

function fecharFoto() {
  if (fotoCtx?.stream) fotoCtx.stream.getTracks().forEach((t) => t.stop());
  fotoCtx = null;
  $('#foto-modal').hidden = true;
  const video = $('#foto-video');
  if (video) video.srcObject = null;
}

function fotoCapturada(dataUrl) {
  fotoCtx.dataUrl = dataUrl;
  const img = $('#foto-preview');
  img.src = dataUrl;
  img.hidden = false;
  $('#foto-video').hidden = true;
  $('#foto-espera').hidden = true;
  $('#foto-capturar').hidden = true;
  $('#foto-usar').hidden = false;
  $('#foto-refazer').hidden = false;
}

async function enviarFoto() {
  if (!fotoCtx?.dataUrl) return;
  const { codigo, aoTerminar, dataUrl } = fotoCtx;
  const payload = { codigo, foto: dataUrl, clientEventId: novoId(), ocorridoEm: agoraISO() };
  try {
    const r = await api('/api/foto', { metodo: 'POST', corpo: payload });
    fecharFoto();
    aoTerminar?.(r.foto || dataUrl);
  } catch (e) {
    if (e.tipo === 'sessao') {
      fecharFoto();
      mostrarVeredito('negada_nao_encontrada', 'Sua sessão expirou.\nFaça login de novo — a fila deste aparelho fica guardada.');
      sairParaLogin();
      return;
    }
    if (e.status === 422) { fotoErro(e.message); return; }
    // Offline: a foto entra na fila junto da ativação.
    const fila = lerFila();
    fila.push({ username: usuario.username, tipo: 'foto', payload });
    gravarFila(fila);
    fecharFoto();
    aoTerminar?.(dataUrl);
  }
}

function ligarFoto() {
  $('#foto-capturar').onclick = () => {
    const video = $('#foto-video');
    if (fotoCtx?.stream && video.videoWidth) {
      fotoCapturada(comprimirFoto(video, video.videoWidth, video.videoHeight));
    } else {
      $('#foto-arquivo').click();
    }
  };
  $('#foto-arquivo').addEventListener('change', () => {
    const arq = $('#foto-arquivo').files?.[0];
    $('#foto-arquivo').value = '';
    if (!arq || !fotoCtx) return;
    const img = new Image();
    img.onload = () => { fotoCapturada(comprimirFoto(img, img.naturalWidth, img.naturalHeight)); URL.revokeObjectURL(img.src); };
    img.onerror = () => fotoErro('Não foi possível ler a imagem. Tente de novo.');
    img.src = URL.createObjectURL(arq);
  });
  $('#foto-usar').onclick = enviarFoto;
  $('#foto-refazer').onclick = () => { fotoCtx.dataUrl = null; fotoMostrarCaptura(); };
  $('#foto-pular').onclick = () => {
    const aoTerminar = fotoCtx?.aoTerminar;
    fecharFoto();
    aoTerminar?.(null); // pulseira fica sem foto; o Meet mostra o aviso âmbar
  };
}

// ---------- consulta ----------
const ROTULOS = {
  ativada: 'Ativada', liberada: 'Liberada', ja_ativada: 'Já ativada',
  negada_ja_utilizada: 'Negada — já utilizada', negada_nao_ativada: 'Negada — não ativada',
  negada_bloqueada: 'Negada — bloqueada', negada_nao_encontrada: 'Negada — não encontrada',
  negada_sem_nome: 'Negada — sem nome',
  negada_outro_dia: 'Negada — outro dia', negada_dia_encerrado: 'Negada — dia encerrado',
  dia_encerrado: 'Dia encerrado (23h59)',
  foto_registrada: 'Foto registrada', foto_refeita: 'Foto refeita', fotos_apagadas: 'Fotos apagadas (admin)',
  fotos_expiradas_apagadas: 'Fotos expiradas apagadas (fim do dia)',
  bloqueada: 'Bloqueada (admin)', reativada: 'Reativada (admin)',
};

async function consultar(codigo) {
  const caixa = $('#consulta-resultado');
  caixa.innerHTML = '<p class="ajuda">Consultando…</p>';
  try {
    const r = await api(`/api/consulta?codigo=${encodeURIComponent(codigo)}`);
    if (!r.encontrada) {
      caixa.innerHTML = `<div class="cartao"><strong>${esc(r.codigo)}</strong><p>Código não encontrado. Escaneamentos registrados: ${r.totalEscaneamentos}.</p></div>`;
      return;
    }
    caixa.innerHTML = `<div class="cartao">
      <div><span class="codigo">${esc(r.codigo)}</span> <span class="selo ${r.status}">${r.status}</span></div>
      ${r.diaPulseira ? `<p class="dia-linha">Pulseira do <strong>${esc(rotuloDia(r.diaPulseira))}</strong>${r.diaEncerrado ? ' <span class="selo encerrado">Encerrado</span>' : ''}${r.outroDia ? ' — não é o dia de hoje' : ''}</p>` : ''}
      ${r.nomePessoa ? `<p><strong>${esc(r.nomePessoa)}</strong></p>` : ''}
      ${r.foto ? `<img class="foto-consulta" alt="Foto da pessoa" src="${r.foto}" />` : ((r.status === 'ativada' || r.status === 'utilizada') ? avisoSemFoto(r) : '')}
      <p>Escaneamentos deste QR: <strong>${r.scanCount ?? r.totalEscaneamentos}</strong></p>
      ${r.ativadaEm ? `<p>Ativada em ${fmtData(r.ativadaEm)} por ${esc(r.ativadaPor || '—')}</p>` : ''}
      ${r.utilizadaEm ? `<p>Utilizada em ${fmtData(r.utilizadaEm)} por ${esc(r.utilizadaPor || '—')}</p>` : ''}
      ${((r.status === 'ativada' || r.status === 'utilizada') && !r.outroDia && !r.diaEncerrado) ? `<button id="consulta-foto" class="btn btn-claro">${r.foto ? 'Refazer foto' : 'Tirar foto da pessoa'}</button>` : ''}
      <h3>Histórico</h3>
      ${historicoHTML(r.historico)}
    </div>`;
    const btnFoto = $('#consulta-foto');
    if (btnFoto) btnFoto.onclick = () => abrirFoto(r.codigo, () => consultar(r.codigo));
  } catch (e) {
    caixa.innerHTML = `<p class="erro">${esc(e.message)}</p>`;
    if (e.tipo === 'sessao') sairParaLogin();
  }
}

// ---------- câmera ----------
const scanners = {};
async function iniciarScanner(ponto) {
  for (const p of ['entrada', 'meet', 'consultar']) if (p !== ponto) pararScanner(p);
  const caixa = $(`#scanner-${ponto}`);
  if (!caixa || scanners[ponto]?.ativo) return;
  caixa.innerHTML = '<span>Abrindo câmera…</span>';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    const video = document.createElement('video');
    video.setAttribute('playsinline', '');
    video.muted = true;
    video.srcObject = stream;
    await video.play();
    caixa.innerHTML = '';
    caixa.appendChild(video);
    const moldura = document.createElement('div');
    moldura.className = 'moldura';
    caixa.appendChild(moldura);

    const estado = { ativo: true, stream, ultimoCodigo: '', ultimoEm: 0 };
    scanners[ponto] = estado;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const detector = 'BarcodeDetector' in window ? new BarcodeDetector({ formats: ['qr_code'] }) : null;

    const ler = async () => {
      if (!estado.ativo) return;
      try {
        let codigo = null;
        if (detector) {
          const achados = await detector.detect(video);
          if (achados.length) codigo = achados[0].rawValue;
        } else if (video.videoWidth) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          ctx.drawImage(video, 0, 0);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const r = jsQR(img.data, img.width, img.height);
          if (r) codigo = r.data;
        }
        if (codigo) {
          const agora = Date.now();
          if (codigo !== estado.ultimoCodigo || agora - estado.ultimoEm > 2500) {
            estado.ultimoCodigo = codigo;
            estado.ultimoEm = agora;
            if ($('#veredito').hidden) escanear(ponto, codigo);
          }
        }
      } catch { /* frame sem leitura */ }
      requestAnimationFrame(ler);
    };
    requestAnimationFrame(ler);
  } catch {
    caixa.innerHTML = '<span>Câmera indisponível. Use a digitação manual abaixo.</span>';
  }
}
function pararScanner(ponto) {
  const s = scanners[ponto];
  if (!s) return;
  s.ativo = false;
  s.stream?.getTracks().forEach((t) => t.stop());
  delete scanners[ponto];
}

// ---------- painel (admin) ----------
async function carregarDias() {
  const { dias, diaAtual: atual } = await api('/api/days');
  diasCache = dias;
  if (atual) { diaAtual = atual; atualizarBannerDia(); }
  if (!diaSelecionadoId || !diasCache.some((d) => d.id === diaSelecionadoId)) {
    diaSelecionadoId = diaAtual?.id ?? diasCache[diasCache.length - 1]?.id ?? null;
  }
  const lista = $('#lista-dias');
  lista.innerHTML = diasCache.length ? '' : '<p class="ajuda">Nenhum dia ainda. O dia de hoje abre no primeiro login.</p>';
  for (const d of diasCache) {
    const b = document.createElement('button');
    b.className = 'sessao-item' + (d.id === diaSelecionadoId ? ' ativa' : '');
    b.innerHTML = `<strong>${esc(d.rotulo)} · ${fmtDiaData(d.data)}</strong> ` +
      (d.encerrado ? '<span class="selo encerrado">Encerrado</span>' : '<span class="selo ativada">Aberto</span>') +
      (diaAtual && d.id === diaAtual.id ? ' <span class="selo emitida">hoje</span>' : '') +
      `<br><small>${d.sessoes} sessão(ões) · ${d.total} pulseiras · ${d.utilizadas} utilizadas · ${d.negadas} negações</small>`;
    b.onclick = () => selecionarDia(d.id);
    lista.appendChild(b);
  }
  const sel = $('#sess-dia');
  sel.innerHTML = '';
  for (const d of diasCache.filter((x) => !x.encerrado)) {
    const o = document.createElement('option');
    o.value = d.id;
    o.textContent = `${d.rotulo} · ${fmtDiaData(d.data)}`;
    if (d.id === diaSelecionadoId) o.selected = true;
    sel.appendChild(o);
  }
  renderContadoresDia();
  await carregarSessoes();
  await carregarLog();
}

function renderContadoresDia() {
  const d = diasCache.find((x) => x.id === diaSelecionadoId);
  $('#contadores-dia').innerHTML = d
    ? `<span class="contador">Pulseiras: ${d.total}</span>` +
      `<span class="contador">Ativadas: ${d.ativadas}</span>` +
      `<span class="contador">Utilizadas: ${d.utilizadas}</span>` +
      `<span class="contador">Bloqueadas: ${d.bloqueadas}</span>` +
      `<span class="contador">Escaneamentos: ${d.escaneamentos}</span>` +
      `<span class="contador">Negações: ${d.negadas}</span>`
    : '';
}

async function selecionarDia(id) {
  diaSelecionadoId = id;
  sessaoAtual = null;
  $('#cartao-sessao').hidden = true;
  await carregarDias();
}

async function carregarSessoes() {
  const q = diaSelecionadoId ? `?eventDayId=${diaSelecionadoId}` : '';
  const { sessoes } = await api(`/api/sessions${q}`);
  sessoesCache = sessoes;
  const lista = $('#lista-sessoes');
  lista.innerHTML = sessoes.length ? '' : '<p class="ajuda">Nenhuma sessão neste dia. Crie uma ou use a sessão de teste.</p>';
  for (const s of sessoes) {
    const b = document.createElement('button');
    b.className = 'sessao-item' + (sessaoAtual?.id === s.id ? ' ativa' : '');
    b.innerHTML = `<strong>${esc(s.atracao)}</strong><br>` +
      `<small>${s.total} pulseiras · ${s.ativadas} ativadas · ${s.utilizadas} utilizadas · ${s.negadas} negações</small>`;
    b.onclick = () => carregarSessao(s.id);
    lista.appendChild(b);
  }
}

async function carregarSessao(id) {
  await carregarSessoes();
  sessaoAtual = sessoesCache.find((s) => s.id === id);
  if (!sessaoAtual) return;
  const encerrado = sessaoAtual.dia_status === 'encerrado';
  $('#cartao-sessao').hidden = false;
  $('#sessao-titulo').textContent = sessaoAtual.atracao;
  $('#sessao-dia').innerHTML = `${esc(sessaoAtual.dia_rotulo || '')} · ${fmtDiaData(sessaoAtual.dia_data)}` +
    (encerrado ? ' — <strong>dia encerrado: somente leitura</strong> (planilha e log fechados às 23h59)' : '');
  $('#linha-lote').hidden = encerrado;
  $('#btn-apagar-fotos').hidden = encerrado;
  $('#contadores').innerHTML =
    `<span class="contador">Emitidas: ${sessaoAtual.emitidas}</span>` +
    `<span class="contador">Ativadas: ${sessaoAtual.ativadas}</span>` +
    `<span class="contador">Utilizadas: ${sessaoAtual.utilizadas}</span>` +
    `<span class="contador">Bloqueadas: ${sessaoAtual.bloqueadas}</span>` +
    `<span class="contador">Negações: ${sessaoAtual.negadas}</span>`;
  await carregarPulseiras();
  await carregarLog();
}

async function carregarPulseiras() {
  if (!sessaoAtual) return;
  const busca = $('#busca').value.trim();
  const { pulseiras } = await api(`/api/wristbands?sessionId=${sessaoAtual.id}&busca=${encodeURIComponent(busca)}`);
  pulseirasCache = pulseiras;
  const corpo = $('#planilha-corpo');
  corpo.innerHTML = pulseiras.length ? '' : '<tr><td colspan="6">Nenhuma pulseira. Gere um lote acima.</td></tr>';
  for (const p of pulseiras) {
    const tr = document.createElement('tr');
    const encerrado = sessaoAtual.dia_status === 'encerrado';
    const acao = encerrado ? '' : ((p.status === 'bloqueada' || p.status === 'utilizada')
      ? `<button data-acao="reativar" data-codigo="${p.codigo}">Reativar</button>`
      : `<button data-acao="bloquear" data-codigo="${p.codigo}">Bloquear</button>`);
    tr.innerHTML = `<td class="codigo">${p.codigo}</td><td><span class="selo ${p.status}">${p.status}</span></td>` +
      `<td>${esc(p.nome_pessoa || '—')}</td><td>${p.tem_foto ? 'Com foto' : 'Sem foto'}</td><td>${p.escaneamentos}</td><td class="acoes">${acao}</td>`;
    corpo.appendChild(tr);
  }
  corpo.querySelectorAll('button[data-acao]').forEach((b) => {
    b.onclick = () => admin(b.dataset.codigo, b.dataset.acao);
  });
}

async function admin(codigo, acao) {
  try {
    const v = await api('/api/admin', { metodo: 'POST', corpo: { codigo, acao, clientEventId: novoId(), ocorridoEm: agoraISO() } });
    if (v.resultado === 'negada_dia_encerrado') alert(v.mensagem || 'Dia encerrado: nada pode ser alterado.');
    await carregarSessao(sessaoAtual.id);
  } catch (e) { alert(e.message); }
}

async function carregarLog() {
  const params = new URLSearchParams();
  if (diaSelecionadoId) params.set('eventDayId', diaSelecionadoId);
  if (sessaoAtual) params.set('sessionId', sessaoAtual.id);
  const { log } = await api(`/api/log?${params}`);
  $('#lista-log').innerHTML = log.length
    ? log.slice(0, 30).map((l) =>
        `<div class="log-item"><strong>${ROTULOS[l.resultado] || l.resultado}</strong> · ${l.codigo}<br>` +
        `<small>${l.ponto} · ${fmtData(l.ocorrido_em)} · ${esc(l.operador || '—')}</small></div>`).join('')
    : '<p class="ajuda">Nenhum escaneamento neste dia ainda.</p>';
}

function exportarCSV() {
  if (!pulseirasCache.length) { alert('Nenhuma pulseira para exportar.'); return; }
  const linhas = [['codigo', 'status', 'nome_pessoa', 'tem_foto', 'ativada_em', 'ativada_por', 'utilizada_em', 'utilizada_por', 'escaneamentos']];
  for (const p of pulseirasCache) {
    linhas.push([p.codigo, p.status, p.nome_pessoa || '', p.tem_foto ? 'sim' : 'nao', p.ativada_em || '', p.ativada_por || '', p.utilizada_em || '', p.utilizada_por || '', p.escaneamentos]);
  }
  const csv = linhas.map((l) => l.map((c) => `"${String(c).replaceAll('"', '""')}"`).join(';')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `pulseiras-${sessaoAtual.atracao.replace(/\W+/g, '-').toLowerCase()}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// CSV próprio do dia: todas as sessões e pulseiras do dia selecionado.
async function exportarCSVDia() {
  if (!diaSelecionadoId) { alert('Selecione um dia.'); return; }
  const dia = diasCache.find((d) => d.id === diaSelecionadoId);
  const { pulseiras } = await api(`/api/wristbands?eventDayId=${diaSelecionadoId}`);
  if (!pulseiras.length) { alert('Nenhuma pulseira neste dia para exportar.'); return; }
  const linhas = [['dia', 'data', 'sessao', 'codigo', 'status', 'nome_pessoa', 'tem_foto', 'ativada_em', 'ativada_por', 'utilizada_em', 'utilizada_por', 'escaneamentos']];
  for (const p of pulseiras) {
    linhas.push([dia?.rotulo || '', dia?.data || '', p.atracao || '', p.codigo, p.status, p.nome_pessoa || '', p.tem_foto ? 'sim' : 'nao', p.ativada_em || '', p.ativada_por || '', p.utilizada_em || '', p.utilizada_por || '', p.escaneamentos]);
  }
  const csv = linhas.map((l) => l.map((c) => `"${String(c).replaceAll('"', '""')}"`).join(';')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `pulseiras-${(dia?.rotulo || 'dia').replace(/\W+/g, '-').toLowerCase()}-${dia?.data || ''}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ---------- folha de QRs ----------
async function montarFolha() {
  if (!sessaoAtual) return null;
  const { pulseiras } = await api(`/api/wristbands?sessionId=${sessaoAtual.id}`);
  $('#folha-sessao').textContent = `${sessaoAtual.atracao} · ${sessaoAtual.dia_rotulo || ''} · ${fmtDiaData(sessaoAtual.dia_data)}`;
  const grade = $('#folha-grade');
  grade.innerHTML = '';
  const urls = [];
  for (const p of pulseiras) {
    const url = await QRCode.toDataURL(p.codigo, { width: 320, margin: 1 });
    urls.push({ codigo: p.codigo, url });
    const cel = document.createElement('div');
    cel.className = 'qr-celula';
    cel.innerHTML = `<img alt="QR ${p.codigo}" src="${url}"><div class="codigo">${p.codigo}</div>`;
    grade.appendChild(cel);
  }
  return urls;
}

async function baixarPdfQRCodes() {
  if (!sessaoAtual) return;
  const btn = $('#btn-pdf');
  btn.disabled = true;
  btn.textContent = 'Gerando PDF…';
  try {
    const { pulseiras } = await api(`/api/wristbands?sessionId=${sessaoAtual.id}`);
    if (!pulseiras.length) { alert('Gere QR Codes antes de baixar o PDF.'); return; }
    const { blob } = await gerarPdfQRCodes({
      codigos: pulseiras.map((p) => p.codigo),
      atracao: sessaoAtual.atracao,
      diaRotulo: sessaoAtual.dia_rotulo || '',
      diaData: fmtDiaData(sessaoAtual.dia_data),
    });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `qrcodes-${sessaoAtual.atracao.replace(/\W+/g, '-').toLowerCase()}.pdf`;
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Baixar PDF dos QR Codes';
  }
}

async function baixarFolhaPNG() {
  const urls = await montarFolha();
  if (!urls?.length) { alert('Gere pulseiras antes de baixar a folha.'); return; }
  const cols = 4, cel = 340, topo = 130;
  const linhas = Math.ceil(urls.length / cols);
  const canvas = document.createElement('canvas');
  canvas.width = cols * cel;
  canvas.height = topo + linhas * (cel + 40);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#ea580c';
  ctx.font = 'bold 44px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('ANAC NERD — Comic Nerd', canvas.width / 2, 55);
  ctx.fillStyle = '#1a1a1a';
  ctx.font = 'bold 32px system-ui, sans-serif';
  ctx.fillText(`Meet & Greet · ${sessaoAtual.atracao} · ${sessaoAtual.dia_rotulo || ''}`, canvas.width / 2, 100);
  for (let i = 0; i < urls.length; i++) {
    const img = new Image();
    await new Promise((ok) => { img.onload = ok; img.src = urls[i].url; });
    const x = (i % cols) * cel + 20, y = topo + Math.floor(i / cols) * (cel + 40);
    ctx.drawImage(img, x, y, cel - 40, cel - 40);
    ctx.fillStyle = '#1a1a1a';
    ctx.font = 'bold 26px ui-monospace, monospace';
    ctx.fillText(urls[i].codigo, x + (cel - 40) / 2, y + cel - 5);
  }
  const a = document.createElement('a');
  a.href = canvas.toDataURL('image/png');
  a.download = `pulseiras-${sessaoAtual.atracao.replace(/\W+/g, '-').toLowerCase()}.png`;
  a.click();
}

// ---------- usuários (admin) ----------
async function carregarUsuarios() {
  const { usuarios } = await api('/api/users');
  const lista = $('#lista-usuarios');
  lista.innerHTML = '';
  for (const u of usuarios) {
    const div = document.createElement('div');
    div.className = 'pulseira';
    div.innerHTML = `<div><strong>${esc(u.displayName || u.username)}</strong> <span class="selo ${u.role === 'admin' ? 'ativada' : 'emitida'}">${u.role}</span>` +
      `<br><small>@${esc(u.username)}${u.active ? '' : ' · desativado'}${u.mustChangePassword ? ' · senha temporária' : ''}</small></div>`;
    const acoes = document.createElement('div');
    acoes.className = 'acoes';
    const btnReset = document.createElement('button');
    btnReset.textContent = 'Redefinir senha';
    btnReset.onclick = () => acaoUsuario('resetar_senha', u);
    const btnAtivo = document.createElement('button');
    btnAtivo.textContent = u.active ? 'Desativar' : 'Reativar';
    btnAtivo.onclick = () => acaoUsuario(u.active ? 'desativar' : 'reativar', u);
    acoes.append(btnReset, btnAtivo);
    div.appendChild(acoes);
    lista.appendChild(div);
  }
}

async function acaoUsuario(acao, u) {
  try {
    const r = await api('/api/users', { metodo: 'POST', corpo: { acao, id: u.id } });
    if (r.senhaTemporaria) {
      mostrarResultadoUsuario(`Senha temporária de @${u.username}: <strong>${r.senhaTemporaria}</strong> — passe para a pessoa; ela troca no próximo login.`);
    }
    await carregarUsuarios();
  } catch (e) { alert(e.message); }
}

function mostrarResultadoUsuario(html) {
  const el = $('#usr-resultado');
  el.hidden = false;
  el.innerHTML = html;
}

// ---------- sessão / navegação ----------
function mostrarTela(nome) {
  $('#tela-login').hidden = nome !== 'login';
  $('#tela-senha').hidden = nome !== 'senha';
  $('#tela-app').hidden = nome !== 'app';
  $('#folha').hidden = true;
}

function aplicarUsuario() {
  const info = $('#usuario-info');
  if (usuario) {
    info.hidden = false;
    info.textContent = `${usuario.displayName || usuario.username} · ${usuario.role === 'admin' ? 'Admin' : 'Operador'}`;
  } else info.hidden = true;
  $$('[data-admin]').forEach((el) => { el.hidden = usuario?.role !== 'admin'; });
}

function entrarNoApp() {
  aplicarUsuario();
  if (usuario.mustChangePassword) {
    $('#senha-titulo').textContent = 'Troque sua senha';
    $('#senha-ajuda').textContent = 'Sua senha é temporária. Defina uma nova para continuar.';
    mostrarTela('senha');
    return;
  }
  mostrarTela('app');
  atualizarBannerDia();
  trocarAba('entrada');
  atualizarFaixaFila();
  sincronizar();
}

function sairParaLogin() {
  token = '';
  usuario = null;
  localStorage.removeItem(LS_TOKEN);
  localStorage.removeItem(LS_USUARIO);
  ['entrada', 'meet', 'consultar'].forEach(pararScanner);
  aplicarUsuario();
  mostrarTela('login');
}

async function fazerLogin() {
  const erro = $('#login-erro');
  erro.hidden = true;
  try {
    const r = await api('/api/auth/login', {
      metodo: 'POST',
      corpo: { username: $('#login-usuario').value.trim(), password: $('#login-senha').value },
    });
    token = r.token;
    usuario = r.usuario;
    diaAtual = r.dia || null;
    localStorage.setItem(LS_TOKEN, token);
    localStorage.setItem(LS_USUARIO, JSON.stringify(usuario));
    $('#login-senha').value = '';
    entrarNoApp();
  } catch (e) {
    erro.textContent = e.message;
    erro.hidden = false;
  }
}

async function trocarSenha() {
  const erro = $('#senha-erro');
  erro.hidden = true;
  try {
    await api('/api/auth/change-password', {
      metodo: 'POST',
      corpo: { senhaAtual: $('#senha-atual').value, novaSenha: $('#senha-nova').value },
    });
    usuario.mustChangePassword = false;
    localStorage.setItem(LS_USUARIO, JSON.stringify(usuario));
    $('#senha-atual').value = '';
    $('#senha-nova').value = '';
    entrarNoApp();
  } catch (e) {
    erro.textContent = e.message;
    erro.hidden = false;
  }
}

function trocarAba(nome) {
  $$('.aba').forEach((b) => b.classList.toggle('ativa', b.dataset.aba === nome));
  ['entrada', 'meet', 'consultar', 'painel', 'usuarios'].forEach((n) => { $(`#aba-${n}`).hidden = n !== nome; });
  if (nome === 'entrada') iniciarScanner('entrada');
  else if (nome === 'meet') iniciarScanner('meet');
  else if (nome === 'consultar') iniciarScanner('consultar');
  else {
    ['entrada', 'meet', 'consultar'].forEach(pararScanner);
    if (nome === 'painel') carregarDias().catch(() => {});
    if (nome === 'usuarios') carregarUsuarios().catch(() => {});
  }
}

function atualizarConexao() {
  const el = $('#conexao');
  el.className = 'conexao ' + (navigator.onLine ? 'on' : 'off');
  el.title = navigator.onLine ? 'Online' : 'Offline';
  if (navigator.onLine) sincronizar();
}
window.addEventListener('online', atualizarConexao);
window.addEventListener('offline', atualizarConexao);

document.addEventListener('DOMContentLoaded', async () => {
  atualizarConexao();
  $('#login-entrar').onclick = fazerLogin;
  $('#login-senha').addEventListener('keydown', (e) => { if (e.key === 'Enter') fazerLogin(); });
  $('#senha-salvar').onclick = trocarSenha;
  $('#btn-sair').onclick = async () => {
    try { await api('/api/auth/logout', { metodo: 'POST' }); } catch { /* sai mesmo assim */ }
    sairParaLogin();
  };
  $('#btn-minha-senha').onclick = () => {
    $('#senha-titulo').textContent = 'Trocar minha senha';
    $('#senha-ajuda').textContent = 'Informe a senha atual e a nova.';
    mostrarTela('senha');
  };
  $$('.aba').forEach((b) => { b.onclick = () => trocarAba(b.dataset.aba); });
  ligarFoto();
  $('#btn-apagar-fotos').onclick = async () => {
    if (!sessaoAtual) return;
    if (!confirm(`Apagar as fotos de todas as pulseiras da sessão "${sessaoAtual.atracao}"? Isso não pode ser desfeito.`)) return;
    try {
      const r = await api('/api/admin', { metodo: 'POST', corpo: { acao: 'apagar_fotos', sessionId: sessaoAtual.id, clientEventId: novoId(), ocorridoEm: agoraISO() } });
      alert(`${r.apagadas} foto(s) apagada(s).`);
      await carregarSessao(sessaoAtual.id);
    } catch (e) { alert(e.message); }
  };
  $('#entrada-manual').onclick = () => { escanear('entrada', $('#entrada-codigo').value); $('#entrada-codigo').value = ''; };
  $('#meet-manual').onclick = () => { escanear('meet', $('#meet-codigo').value); $('#meet-codigo').value = ''; };
  $('#consultar-manual').onclick = () => { escanear('consultar', $('#consultar-codigo').value); };
  $('#btn-sincronizar').onclick = sincronizar;

  $('#sess-criar').onclick = async () => {
    try {
      const data = $('#sess-data').value;
      await api('/api/sessions', {
        metodo: 'POST',
        corpo: {
          atracao: $('#sess-atracao').value.trim(),
          dataHora: data ? new Date(data).toISOString() : null,
          capacidade: $('#sess-capacidade').value ? Number($('#sess-capacidade').value) : null,
          eventDayId: $('#sess-dia').value ? Number($('#sess-dia').value) : null,
        },
      });
      $('#sess-atracao').value = '';
      await carregarDias();
    } catch (e) { alert(e.message); }
  };
  $('#dia-criar').onclick = async () => {
    try {
      const r = await api('/api/days', {
        metodo: 'POST',
        corpo: { data: $('#dia-data').value, rotulo: $('#dia-rotulo').value.trim() || null },
      });
      $('#dia-rotulo').value = '';
      diaSelecionadoId = r.dia.id;
      await carregarDias();
    } catch (e) { alert(e.message); }
  };
  $('#btn-csv-dia').onclick = () => exportarCSVDia().catch((e) => alert(e.message));
  $('#btn-teste').onclick = async () => {
    try {
      const r = await api('/api/setup', { metodo: 'POST', corpo: { seedTeste: true } });
      if (r.teste?.dia) diaSelecionadoId = r.teste.dia.id;
      await carregarDias();
      if (r.teste?.sessaoId) await carregarSessao(r.teste.sessaoId);
    } catch (e) { alert(e.message); }
  };
  async function gerarLote(quantidade) {
    if (!sessaoAtual) return;
    const resultado = $('#lote-resultado');
    try {
      const r = await api('/api/batch', { metodo: 'POST', corpo: { sessionId: sessaoAtual.id, quantidade } });
      await carregarSessao(sessaoAtual.id);
      resultado.textContent = `${r.codigos.length} QR Codes gerados para esta sessão. Toque em "Baixar PDF dos QR Codes" para imprimir nas pulseiras.`;
      resultado.hidden = false;
    } catch (e) { alert(e.message); }
  }
  $$('.btn-lote-rapido').forEach((b) => { b.onclick = () => gerarLote(Number(b.dataset.qtd)); });
  $('#btn-lote').onclick = () => gerarLote(Number($('#lote-qtd').value));
  $('#btn-pdf').onclick = baixarPdfQRCodes;
  $('#btn-folha').onclick = async () => {
    const urls = await montarFolha();
    if (!urls?.length) { alert('Gere pulseiras antes de montar a folha.'); return; }
    $('#tela-app').hidden = true;
    $('#folha').hidden = false;
  };
  $('#btn-folha-png').onclick = baixarFolhaPNG;
  $('#btn-csv').onclick = exportarCSV;
  $('#folha-imprimir').onclick = () => window.print();
  $('#folha-fechar').onclick = () => { $('#folha').hidden = true; $('#tela-app').hidden = false; };
  let buscaTimer = null;
  $('#busca').addEventListener('input', () => { clearTimeout(buscaTimer); buscaTimer = setTimeout(carregarPulseiras, 300); });

  $('#usr-criar').onclick = async () => {
    try {
      const r = await api('/api/users', {
        metodo: 'POST',
        corpo: {
          acao: 'criar',
          username: $('#usr-username').value.trim(),
          displayName: $('#usr-display').value.trim() || null,
          role: $('#usr-role').value,
        },
      });
      $('#usr-username').value = '';
      $('#usr-display').value = '';
      if (r.senhaTemporaria) {
        mostrarResultadoUsuario(`Usuário criado. Senha temporária de @${r.usuario.username}: <strong>${r.senhaTemporaria}</strong> — passe para a pessoa; ela troca no primeiro login.`);
      }
      await carregarUsuarios();
    } catch (e) { alert(e.message); }
  };

  // Sessão salva neste aparelho?
  if (token) {
    try {
      const r = await api('/api/auth/me');
      usuario = r.usuario;
      diaAtual = r.dia || null;
      localStorage.setItem(LS_USUARIO, JSON.stringify(usuario));
      entrarNoApp();
    } catch {
      sairParaLogin();
    }
  } else {
    mostrarTela('login');
  }
  setInterval(() => { if (navigator.onLine) sincronizar(); }, 30000);
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => { /* app segue sem SW */ });
}
