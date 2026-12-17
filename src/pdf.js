// Geração do PDF com os QR Codes das pulseiras (A4, grade para recorte).
// Usado pelo app no navegador e testável em Node.
import { jsPDF } from 'jspdf';
import QRCode from 'qrcode';

export const PDF_LAYOUT = {
  paginaW: 210,
  paginaH: 297,
  margem: 12,
  cabecalho: 20,
  colunas: 4,
  qr: 40,
  celulaH: 52,
};

export function paginasPara(quantidade) {
  const { paginaH, margem, cabecalho, celulaH, colunas } = PDF_LAYOUT;
  const linhas = Math.floor((paginaH - margem - cabecalho - 8) / celulaH);
  const porPagina = linhas * colunas;
  return Math.max(1, Math.ceil(quantidade / porPagina));
}

export async function gerarPdfQRCodes({ codigos, atracao, diaRotulo = '', diaData = '' }) {
  const { paginaW, paginaH, margem, cabecalho, colunas, qr, celulaH } = PDF_LAYOUT;
  const celulaW = (paginaW - margem * 2) / colunas;
  const linhas = Math.floor((paginaH - margem - cabecalho - 8) / celulaH);
  const porPagina = linhas * colunas;
  const totalPaginas = Math.max(1, Math.ceil(codigos.length / porPagina));

  const doc = new jsPDF({ unit: 'mm', format: 'a4' });

  for (let i = 0; i < codigos.length; i++) {
    const naPagina = i % porPagina;
    if (i > 0 && naPagina === 0) doc.addPage();
    if (naPagina === 0) {
      const pagina = Math.floor(i / porPagina) + 1;
      doc.setTextColor(234, 88, 12);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(16);
      doc.text('ANAC NERD — Comic Nerd', paginaW / 2, margem + 2, { align: 'center' });
      doc.setTextColor(26, 26, 26);
      doc.setFontSize(11);
      const sub = ['Meet & Greet', atracao, diaRotulo, diaData].filter(Boolean).join(' · ');
      doc.text(sub, paginaW / 2, margem + 9, { align: 'center' });
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(107, 114, 128);
      doc.text(`QR Codes das pulseiras — página ${pagina} de ${totalPaginas}`, paginaW / 2, margem + 15, { align: 'center' });
    }

    const col = naPagina % colunas;
    const lin = Math.floor(naPagina / colunas);
    const x = margem + col * celulaW;
    const y = margem + cabecalho + lin * celulaH;

    doc.setDrawColor(209, 213, 219);
    doc.setLineWidth(0.2);
    doc.rect(x + 1, y, celulaW - 2, celulaH - 2);

    const url = await QRCode.toDataURL(codigos[i], { width: 320, margin: 1 });
    doc.addImage(url, 'PNG', x + (celulaW - qr) / 2, y + 2, qr, qr);

    doc.setTextColor(26, 26, 26);
    doc.setFont('courier', 'bold');
    doc.setFontSize(10);
    doc.text(codigos[i], x + celulaW / 2, y + qr + 8, { align: 'center' });
  }

  return { blob: doc.output('blob'), paginas: totalPaginas };
}
