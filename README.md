# ANAC NERD — Comic Nerd · Meet & Greet (controle de pulseiras)

App web multi-celular de controle de pulseiras do meet & greet por QR Code.
Versão 0 (teste). Vários celulares da equipe escaneiam contra o mesmo banco Postgres em tempo real, cada pessoa com o seu usuário.

- **App no ar:** https://meet-greet-pulseiras-tcz.vercel.app
- **Código:** https://github.com/TensaCrazy/meet-greet-pulseiras (público)
- **Hospedagem:** Vercel (equipe TCZ, plano Hobby) + Neon Postgres gratuito (São Paulo). Deploy automático a cada push na `main`.

## Como funciona

1. **Entrada (duas etapas)** — a equipe escaneia o QR da pulseira ao colocá-la no braço da pessoa. Primeiro o app mostra o código e quantas vezes ele já foi escaneado (consulta, sem registrar evento); depois pede o nome (obrigatório) e ativa a pulseira (`emitida` → `ativada`). Em seguida abre a **foto da pessoa** (câmera do aparelho, com opção de pular — pulseira sem foto mostra aviso no Meet).
2. **Meet & Greet** — escaneia de novo: se estiver `ativada`, libera **uma única vez** (tela verde com o código em destaque, QR pequeno, foto grande e nome vinculado para conferência) e a pulseira vira `utilizada`.
3. **Terceira leitura** — negada (tela vermelha), mostrando quando e por quem foi utilizada. Pulseira que nunca passou pela entrada também é negada, assim como pulseira de outro dia e código inexistente. Toda tentativa vai ao log (horário, operador, ponto, resultado).
4. **Consultar** — qualquer usuário logado consulta um código: estado atual, quantas vezes o QR já foi escaneado e o histórico resumido.
5. **Sem internet** — o escaneamento fica numa fila no aparelho (veredito âmbar "registrado no aparelho") e sincroniza quando a conexão voltar, atribuído ao usuário que escaneou. Se a sessão expirar, a fila espera o novo login do mesmo usuário. Offline, a garantia de uso único depende de um validador por sessão até sincronizar.

Regras que fecham a fraude: pulseira com lacre inviolável + QR no pulso (foto/print não vale) + conferência do rosto e do nome na tela verde.

## QR Codes das pulseiras (só admin)

No **Painel**, ao abrir uma sessão, a seção **"QR Codes das pulseiras"** gera os códigos da sessão (**Gerar 50 / 100 / 200** ou outra quantidade, até 2000) e baixa o **PDF para imprimir nas pulseiras** (A4, 16 QR Codes por página com o código sob cada um e moldura de recorte; o PDF traz todos os códigos da sessão). Também há folha na tela, PNG e CSV. Códigos no formato `MG-XXXX-XXXX`, aleatórios e sem caracteres ambíguos. Geração, listagem e PDF são exclusivos do administrador — a API responde 403 para operadores.

## Usuários e papéis

- **Administrador** (`admin`): tudo — sessões, gerar lotes, folha de impressão de QRs, planilha de códigos com exportação CSV, contadores, log, bloquear/reativar pulseiras e gestão de usuários (criar, desativar/reativar, redefinir senha).
- **Operador** (`operador`): escanear na Entrada, validar no Meet e consultar códigos. Não acessa painel, lotes, folha, planilha, sessões nem usuários (a API responde 403).

O operador registrado em cada escaneamento é o usuário logado. Senhas são guardadas com scrypt (salt aleatório, comparação timing-safe); sessões usam token aleatório guardado só como hash, com validade de 30 dias; 10 falhas de login bloqueiam a conta por 15 minutos.

### Administrador inicial

O setup cria o admin inicial a partir de `ADMIN_USERNAME` / `ADMIN_PASSWORD` **apenas se ainda não existir nenhum usuário**, com troca de senha obrigatória no primeiro login. No deploy da ANAC NERD, `ADMIN_USERNAME=mateus` (nome de exibição "Mateus"). Depois que existe usuário, o bootstrap fica desativado.

## Stack

- Frontend: Vite + JavaScript vanilla, PWA instalável (manifest + service worker), identidade ANAC NERD laranja/branco. QR: `qrcode` (gerar) e `jsqr` (ler no iPhone/Safari); leitura principal com `BarcodeDetector` quando disponível.
- Backend: funções serverless da Vercel em `/api` (Node ESM) com `@neondatabase/serverless`.
- Banco: Postgres (Neon). Tabelas `event_days`, `sessions`, `wristbands`, `scans`, `users`, `auth_sessions`, criadas de forma idempotente.
- Validação do meet é **atômica no SQL** (`UPDATE ... WHERE status='ativada'`): duas validações simultâneas liberam só uma.
- Idempotência por `client_event_id` único: reenvio (ex.: sincronização offline) devolve o veredito já registrado, sem duplicar.

## Variáveis de ambiente

| Variável | Descrição |
|---|---|
| `DATABASE_URL` | String de conexão do Postgres (Neon). Sem ela, a API responde erro claro de configuração (503). |
| `ADMIN_USERNAME` | Usuário do administrador inicial (bootstrap). No deploy: `mateus`. |
| `ADMIN_PASSWORD` | Senha inicial do administrador (trocada obrigatoriamente no primeiro login). |
| `CRON_SECRET` | Segredo do cron diário que encerra o dia às 23h59 (apaga as fotos e fecha a planilha). A Vercel envia `Authorization: Bearer <CRON_SECRET>` automaticamente; sem segredo válido, `/api/cron/fechar-dia` responde 401. |

Nenhum segredo fica no código; as variáveis vivem só no painel da Vercel (e num `.env` local, fora do Git).

## Dias do evento (uma planilha e um log por dia)

O evento tem 3 dias, e **cada dia tem sua própria planilha e seu próprio log**:

- Toda sessão (e suas pulseiras) pertence a um dia; todo escaneamento é registrado no dia em que ocorreu.
- O **primeiro login do dia abre a planilha daquele dia** automaticamente (o dia nasce com o rótulo "Dia N"). O admin também pode criar dias futuros com rótulo próprio no Painel (ex.: "Dia 2 — Sábado") e já preparar as sessões deles.
- **Às 23h59 o dia se encerra**: as fotos do dia são apagadas e a planilha fecha. Dia encerrado é **imutável** — ativação, validação, foto, gerar lote, bloquear/reativar e criar sessão são recusados; o admin continua podendo ler e exportar a planilha (CSV do dia) e o log. Não existe reabrir dia.
- Pulseira de outro dia escaneada hoje é negada ("Pulseira do Dia 1 — dia encerrado") e a tentativa fica registrada no log do dia corrente, nunca alterando o dia fechado.
- Rede de segurança: se o cron falhar, qualquer chamada operacional fecha na hora um dia vencido ainda aberto (fotos apagadas + trava), então nenhuma foto e nenhuma planilha aberta sobrevive à meia-noite.

No Painel, o admin navega pelos dias (rótulo + data + selo Aberto/Encerrado), com sessões, planilha, CSV, log e contadores próprios de cada dia. As telas de Entrada, Meet e Consultar operam sempre no dia corrente e mostram o rótulo do dia.

## Foto da pessoa e expiração diária

Na ativação, o app pede a foto da pessoa (com opção de pular). A foto aparece na tela do Meet para comparar o rosto. **As fotos se apagam automaticamente às 23h59 de America/Rio_Branco**, no fechamento do dia (cron diário às 04:59 UTC, em `vercel.json`, endpoint `/api/cron/fechar-dia`): some só o conteúdo da foto — nome, código, contagens e log permanecem, e a tela passa a mostrar "Foto apagada no fim do dia". Como rede de segurança, scan e consulta também executam o fechamento oportunista de dias vencidos. O admin pode ainda apagar as fotos de uma sessão a qualquer momento no Painel (em dias abertos).

## Deploy (Vercel + Neon)

1. Suba este repositório para o GitHub.
2. Na Vercel, **Add New → Project** e importe o repositório (framework: Vite; build `npm run build`, output `dist`).
3. No projeto, aba **Storage → Create Database → Neon** (Postgres). A integração cria a variável `DATABASE_URL` automaticamente.
4. Em **Settings → Environment Variables**, crie `ADMIN_USERNAME=mateus`, `ADMIN_PASSWORD` com uma senha inicial forte e `CRON_SECRET` com um segredo longo e aleatório, para Production (e Preview, se quiser testar).
5. Faça o deploy e chame o setup uma vez para criar as tabelas e o admin inicial:

   ```bash
   curl -X POST https://SEU-APP.vercel.app/api/setup -H 'Content-Type: application/json' -d '{"seedTeste": true}'
   ```

   (Com `seedTeste`, já nasce a sessão "Meet & Greet — Teste" com 20 pulseiras.)
6. Abra o app, faça login como `mateus` com a senha inicial e **troque a senha** quando o app pedir.
7. No **Painel**, imprima a folha de QRs da sessão de teste e teste o fluxo: ativar na Entrada, liberar no Meet, tentar reusar e ver a negação.
8. Na aba **Usuários**, crie os operadores da equipe (a senha temporária aparece uma vez; cada pessoa troca no primeiro login).
9. Nos celulares da equipe, abra o endereço do app e use **"Adicionar à tela inicial"** para instalar como aplicativo.

## Desenvolvimento local

```bash
npm install
npm test        # testes da lógica e da autenticação contra Postgres embutido (PGlite)
npm run build   # build do frontend em dist/
```

Para rodar a API localmente com banco de verdade, use `vercel dev` com `DATABASE_URL`, `ADMIN_USERNAME` e `ADMIN_PASSWORD` num arquivo `.env` local (não commitar).

## Estrutura

```
api/
  index.js            roteador único (via rewrite em vercel.json) — única Serverless Function; despacha todas as rotas /api/...
  _logic.js            lógica compartilhada (scan atômico, lote, admin, usuários/auth, consulta)
  _db.js               conexão Neon + autenticação/papéis + erros
  _handlers/           handlers de cada rota (prefixo _ = não viram funções; o plano Hobby permite no máximo 12)
    auth-login.js        POST /api/auth/login
    auth-logout.js       POST /api/auth/logout
    auth-me.js           GET  /api/auth/me
    auth-change-password.js POST /api/auth/change-password
    users.js             GET/POST /api/users (admin)
    consulta.js          GET  /api/consulta?codigo= (qualquer papel)
    scan.js              POST /api/scan
    days.js              GET/POST /api/days (admin — dias do evento e contadores)
    sessions.js          GET/POST /api/sessions (admin; ?eventDayId= filtra por dia)
    batch.js             POST /api/batch (admin)
    wristbands.js        GET  /api/wristbands (admin — planilha por sessionId ou eventDayId)
    log.js               GET  /api/log (admin; ?eventDayId= e ?sessionId=)
    foto.js              GET/POST /api/foto (foto da pessoa)
    cron-fechar-dia.js   GET  /api/cron/fechar-dia (cron 23h59 — encerra o dia)
    admin.js             POST /api/admin (admin — bloquear/reativar, apagar fotos)
    setup.js             POST /api/setup (tabelas + bootstrap do admin + sessão de teste opcional)
src/main.js            app (login, Entrada, Meet, Consultar, Painel, Usuários, câmera, fila offline)
src/pdf.js             geração do PDF de QR Codes (A4, grade para recorte)
public/                manifest, service worker, ícones
tests/                 testes com PGlite (lógica/auth/dias) + testes do PDF
```

## Estado e pendências (handoff — 17/12/2026)

A v0 está publicada e testada no endereço público (ativação com nome, foto no Meet, liberação única, negações, contagem, simultaneidade liberando só uma, operador barrado nas rotas de admin). O administrador `mateus` já fez o primeiro login e trocou a senha.

Pendências conhecidas para a próxima rodada:

- **Câmera em aparelho real:** a leitura de QR e a foto só foram exercitadas via API e testes locais; validar velocidade de leitura e qualidade da foto nos celulares da equipe (roteiro de teste com 9 cenários no kit da equipe).
- **Foto pulável:** hoje a foto pode ser pulada com toque explícito ("Pular foto") e o Meet avisa "Sem foto — confira o documento". Decidir, após o teste com a equipe, se a foto vira obrigatória.
- **Cadastro no primeiro escaneamento (proposta):** hoje os códigos são pré-gerados em lote (o que recusa QR inventado). Alternativa desenhada: códigos assinados (assinatura secreta no servidor), banco limpo e cadastro no primeiro escaneamento, mantendo a recusa a QR forjado. Não implementado.
- **Sessões de teste no banco:** além da "Meet & Greet — Teste" (20 pulseiras), existem sessões "Teste de publicação (Muse)" dos testes de publicação no Dia 1 de 17/12/2026, que se encerra às 23h59 do mesmo dia.
- **Operação do evento:** definir sessões/vagas por atração, operadores por sessão e a pulseira física com lacre inviolável e QR variável (cotação pendente; referência Tyvek base ~R$ 0,35/unidade sem QR variável).

Para contribuir: o repositório é público (clone livre). Para enviar alterações, fork + pull request, ou peça ao Mateus para adicionar você como colaborador em GitHub → Settings → Collaborators. Para testar no app no ar, o Mateus cria seu usuário na aba **Usuários** (admin ou operador); senhas temporárias são trocadas no primeiro login.
