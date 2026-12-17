// Testes do PDF de QR Codes das pulseiras.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gerarPdfQRCodes, paginasPara } from '../src/pdf.js';

const codigos = (n) => Array.from({ length: n }, (_, i) => `MG-TST${String(i).padStart(4, '0')}-ABCD`);

test('PDF de 50 QR Codes: arquivo válido com o nº de páginas esperado', async () => {
  const { blob, paginas } = await gerarPdfQRCodes({ codigos: codigos(50), atracao: 'Teste', diaRotulo: 'Dia 1', diaData: '17/12/2026' });
  const bytes = Buffer.from(await blob.arrayBuffer());
  assert.equal(bytes.subarray(0, 4).toString(), '%PDF');
  assert.ok(bytes.length > 10000, `PDF pequeno demais: ${bytes.length}`);
  assert.equal(paginas, paginasPara(50));
  assert.equal(paginas, 4); // 16 por página (4×4)
});

test('PDF de 200 QR Codes pagina sem erro', async () => {
  const { blob, paginas } = await gerarPdfQRCodes({ codigos: codigos(200), atracao: 'Teste' });
  const bytes = Buffer.from(await blob.arrayBuffer());
  assert.equal(bytes.subarray(0, 4).toString(), '%PDF');
  assert.equal(paginas, 13);
});
