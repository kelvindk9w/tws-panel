# Estado do trabalho — TWS Panel

Atualizado em: 2026-12-22

Este arquivo cobre **só o trabalho do painel** (este repositório público) e só o que é **de longa
duração**: itens parados, pendências, ideias, decisões e uma lista curta do que entrou por último. A
parte operacional (servidores, instalações, outros projetos) fica num plano privado, fora deste
repositório.

**Tarefa em curso não aparece aqui.** Ela é descoberta por `git worktree list` (worktrees em
`.claude/worktrees/`) e por `gh pr list`; o que está em cada etapa aparece em
`git log origin/sandbox..origin/dev` (falta ir para a sandbox) e `git log origin/main..origin/sandbox`
(falta lançar). Quem edita este arquivo é só o guardião, com commit na `dev`, quando o orquestrador
pede (veja [`docs/processo/forma-de-trabalhar.md`](../processo/forma-de-trabalhar.md#o-estadomd)).

## Para retomar

Leia esta seção primeiro. Ela foi escrita no fim da terceira etapa (15/11/2026).

### a) Onde parou

- Etapa encerrada. A `main`, a `sandbox` e a `dev` estão iguais, exceto o(s) commit(s) do próprio
  `estado.md` que ficam só na `dev` até o próximo lançamento (não precisam de PR sozinhos).
- Nada em andamento: nenhuma tarefa em curso, nenhum worktree de tarefa.
- A `dev` já tem o **#30** (documentação em `docs.tws.tec.br/tws-panel/`, aprovado no hash `091a711c`)
  e espera o DNS para o próximo lançamento; a `sandbox` e a `main` não o têm ainda.

### b) O que depende do Kelvin

- **Domínio da documentação (PR #30), nesta ordem:** (1) o registro TXT de verificação do GitHub
  Pages no perfil; (2) o CNAME `docs` apontando para `<usuário>.github.io`, com a nuvem cinza (só DNS)
  na Cloudflare, sem curinga; (3) criar o repositório `<usuário>.github.io` e configurar nele o
  domínio `docs.tws.tec.br` em Settings → Pages, marcando **Enforce HTTPS**. O lançamento que levar o
  #30 para a `main` só acontece depois que `https://docs.tws.tec.br/tws-panel/` responder; depois da
  troca, conferir com `curl -sI` se o endereço antigo `<usuário>.github.io/tws-panel/en/`
  redireciona. Não há domínio no repositório do painel.
- **Decidir** se as adaptações do starter kit Laravel para o painel serão feitas (compose próprio,
  nginx atrás de proxy, `.env.prod.example`; é trabalho fora deste repositório).
- **Decidir quando** fazer a melhoria do aviso de segredo no código (item 3 da próxima etapa).

### c) Próxima etapa, em ordem de prioridade

1. **Aviso "Deploy bloqueado" que fica aberto depois de remover o projeto, e erro do `compose down`
   ao remover projeto nunca publicado** (`deploy-service.ts`). Resolve: o alerta some junto com o
   projeto, e remover um projeto que nunca foi publicado deixa de dar erro.
2. **Campo opcional de pasta e compose para monorepo.** Resolve: projeto com o app numa subpasta
   funciona, e a aba Banco e o diagnóstico passam a achar o banco (por exemplo, Laravel em subpasta).
3. **Melhoria do aviso de segredo no código** (`secret-in-code`): `pk_` fora, `rk_` dentro, PEM só
   com corpo de 64 caracteres ou mais, dispensa pelo hash do valor exato, mensagem mais clara e aviso
   ao bater no limite de 2.000 arquivos. Resolve: menos falso positivo e um aviso que se entende.
4. **Juntar ou investigar as recargas do Caddy** (4 por deploy; cada uma pode derrubar uma conexão
   em andamento). Resolve: menos "connection reset" durante o deploy.
5. **Dica no guia do compose: nginx com `resolver 127.0.0.11`** para não guardar o IP antigo do app
   (`fastcgi_pass app:9000` fixo). Resolve: o site de um compose com nginx próprio não quebra quando
   o app é recriado.
6. **Linha "troca dos containers começou" aparece mesmo sem recriar nada.** Resolve: o log deixa de
   sugerir uma troca que não houve (inofensivo).
7. **Caracteres UTF-8 partidos em `packages/deploy/src/exec.ts`**: usar um decodificador em fluxo
   (`TextDecoder` com `stream: true`, ou `StringDecoder`). Resolve: acento ou emoji dividido entre
   dois pedaços da saída deixa de virar "�" no log do deploy.
8. **Aviso "fatal: Needed a single revision" nos testes do pacote core.** Resolve: some o ruído; achar
   qual teste chama o git. Nada falha hoje.
9. **Comentário da linha 21 do `Dockerfile`** (22.23.4 → 22.23.5). Resolve: o comentário volta a
   dizer a versão da imagem fixada.
10. **As quatro decisões de porta publicada:** (1) gravidade quando o padrão da variável de endereço
    é `0.0.0.0` ou vazio (hoje só avisa; o executor acha que deveria bloquear); (2) a prévia do
    assistente marca "crítico" quando o deploy só avisa; (3) colchetes em endereço que vem de variável
    no modal de portas (`apps/web/src/lib/ports.ts`, `bindingText`); (4) dois-pontos duplos na
    evidência de porta aleatória. Resolve: o aviso de porta fica coerente em toda a tela.
11. **Sugestões não bloqueantes do revisor sobre o #30 (24/11):** (i) a lista "Today those are" em
    `site/README.md` não cita o `package.json` (citá-lo ou trocar pela referência ao `--list`);
    (ii) `sitePageExists` em `scripts/site-config.mjs` deveria aceitar arquivos de `site/public`;
    (iii) a detecção de "chamado direto" em `scripts/check-site-url.mjs`,
    `scripts/check-no-real-hosts.mjs` e `scripts/check-commit-authors.mjs` deveria comparar caminhos
    reais (link simbólico); (iv) uma frase no passo 2 do `site/README.md` explicando por que o DNS
    antes do Settings é seguro aqui (a verificação do passo 1). Resolve: documentação e verificadores
    mais precisos; nada disso bloqueia o lançamento.
12. **Normalização de IP no limite de tentativas (rate-limit):** IPv6 agrupado por /64 com o
    `normalizeIP` da biblioteca (`@fastify/rate-limit` 11.2.2), nos `keyGenerator` de
    `apps/server/src/app.ts`, `routes/projects.ts`, `routes/mcp.ts` e no `services/login-limiter.ts`,
    com testes. Resolve: quem troca de endereço IPv6 não escapa do limite.
13. **Saltos de versão maior (major):** xterm 6 (com teste manual do terminal web no navegador) e
    TypeScript 7, além de `react`/`react-dom` e React Router. O Dependabot ignora majors; fazer à mão,
    cada uma como tarefa própria. Resolve: dependências em dia sem PR quebrado.
14. **Lançamento open source v0.2.0.** Depende do #30. Resolve: abre o projeto ao público. Falta:
    - release `v0.2.0` com notas em inglês (o selo de release do README hoje mostra erro porque não
      há release);
    - teste de instalação do zero na VPS de testes, com o comando exato do README (Ubuntu 22.04 e
      24.04);
    - enviar a imagem de prévia social (só pela interface do GitHub);
    - abrir as issues para iniciantes;
    - post de boas-vindas fixado no Discussions;
    - página do projeto no site da TWS;
    - para a onda internacional: capturas e vídeo com a interface em inglês e as mensagens do
      servidor traduzidas.
15. **Ideias de backup:** botão "Fazer backup de tudo agora" e backup de projeto sem nada a copiar
    não aparecer como "Falhou".

### d) Decisões já tomadas, que não se refazem

- Fluxo `dev` → `sandbox` → `main`, com **merge commit** na `main` (detalhes na seção *Decisões do
  Kelvin*).
- **Dependabot sem saltos de versão maior.**
- A página "Atualizando" só aparece na **fase de troca** dos containers (o limite de 5 s termina antes
  do health check).

### e) Como retomar

Leia [`docs/processo/forma-de-trabalhar.md`](../processo/forma-de-trabalhar.md) e esta seção. A
primeira tarefa sai da `dev`, num worktree em `.claude/worktrees/`.

## Em andamento

Plano de lançamento aprovado pelo Kelvin em 2026-12-02. Tarefas despachadas em 2026-12-02, todas a
partir da `origin/dev`, cada uma no worktree `.claude/worktrees/<branch sem o prefixo>`:

| Tarefa | Branch | Situação |
| --- | --- | --- |
| Trivy do CI: tirar o `cross-spawn` 7.0.6 (CRITICAL) da imagem final, vindo do npm/pnpm, e incorporar os bumps dos PRs do Dependabot #46, #47 e #48 (o #48 foi aberto contra a `main` por engano) | `chore/ci-trivy-dependencias` | integrada na `dev` em 2026-12-02 (aprovada em `afd8894d`; merge `fba8186a`); fora da `sandbox` e da `main` |
| Stalwart da v0.11.8 para 0.13.4 ou mais novo (CVE-2025-61600, IMAP, CVSS 7.5), com caminho de atualização para instalações existentes; validação final na sandbox | `fix/stalwart-0-13` | parcialmente integrada na `dev` em 2026-12-02: só o limite de memória do Stalwart (aprovada em `1efab213`; merge `bc02f57c65f83b3a7f0fa0612d9f8969fd726bb5`); a troca de versão não está nela |
| `docs/security/threat-model.json` desatualizado e em contradição com o código | `docs/threat-model-atualizado` | integrada na `dev` em 2026-12-02 (aprovada em `7d388edf`; merge `cc61edb1`); fora da `sandbox` e da `main` |
| Guia cobre SSH fora da 22 e o firewall do provedor; o comando de túnel do `install.sh` ganha `-p`; x86_64 nos requisitos e o instalador confere a arquitetura | `fix/instalador-porta-ssh-arquitetura` | integrada na `dev` em 2026-12-02 (aprovada em `79fe8e6f`; merge `478637e9`); fora da `sandbox` e da `main` |
| A1: tipos `scope` e `progress` do backup e sufixo `-banco` no nome do arquivo, em `packages/core` (base da parte A e da parte B) | `feat/backup-escopo-base` | integrada na `dev` em 2026-12-02 (aprovada em `bd09c09f`; merge `2b875d0b`); fora da `sandbox` e da `main` |
| Deploy de site estático (static-node) com pnpm ou yarn falha na produção com `EACCES ... symlink ... /usr/local/bin/pnpm`: `deployStatic` (`packages/deploy/src/engine.ts`) roda `corepack enable` num `docker run --user` sem root. Atinge todo site estático com pnpm/yarn desde o primeiro lançamento (ainda igual na `main`). Validação pendente na sandbox, junto com o resto, antes do lançamento | `fix/build-estatico-corepack` | integrada na `dev` em 2026-12-14 (aprovada em `f4b58df9`, ciclo 1; merge `b634096e`); fora da `sandbox` e da `main` |

### Fila depois (ainda não despachada)

- **Parte A, "backup só do banco", em sequência depois do A1:** A2 (serviço e rota com escopo,
  retenção separada, sem mexer em `lastSuccessAt`, `lastRemoteSentAt` e `lastSlot`); A3 (botão "Só o
  banco" e selos nas telas, com i18n); A4 (documentação comoFuncionaSistema/backups).
- **Parte B, barra de progresso do backup, logo depois:** B1 (bytes no 7z `-bsp1`, nas partes do S3 e
  nos streams do docker); B2 (fases e previsão no serviço); B3 (componente de progresso, consulta a
  cada 1,5 s).
- **Fechamento:** validação na sandbox (porta SSH 2222; o Kelvin ainda está instalando), release
  `v0.2.0` e o vídeo.

### Pendências pequenas de documentação (tarefa futura)

- `comoFuncionaSistema/global/estado-atual.json` repete afirmações antigas (Trivy bloqueia,
  Dependabot sem arquivo) e cita versão e CVE do Stalwart.
- `site/src/content/docs/pt-br/reference/host-bridge.md` e o comentário do `docker-compose.yml` dizem
  que a ponte do host só roda checks e scripts, mas ela também faz o acesso à VPS e a instalação do
  Lynis.
- Sugestões do revisor no `docs/security/threat-model.json`: na linha 182, a porta publicada pelo
  painel em 127.0.0.1 gera só aviso; também na 182, faltam duas regras de bloqueio (porta interna
  publicada e conflito com as portas 80/443); na linha 203, a frase sobre o token precisa da
  ressalva "fora da instalação"; em `SECURITY.md:214`, a linha ficou longa.

### Tarefas despachadas e integradas em 2026-12-02 (continuação)

- **A3 concluída:** `feat/backup-so-banco-tela` integrada na `dev` em 2026-12-02 (aprovada em `a09487f6`, ciclo 2; merge `4c31262c7e84128bde29e52c85bb6694ef5f5c4e`); fora da `sandbox` e da `main`. A **A4** (docs do site) está coberta pela própria A3, que atualizou o guia de funcionalidades e o "Restaurar de outro servidor", em pt-br e en. **Parte B:** B1 + B2 concluídas (ver abaixo); a B3 (tela da barra de progresso) foi despachada.
- `fix/stalwart-0-15` (0.11.8 para 0.15.5, com aviso público): **integrada na `dev` em 2026-12-03** (aprovada em `a671a696`, ciclo 2; reprovada no ciclo 1 em `0c579acc`; merge `dc394970d6a615039294a24367297bf0ca9c075d`); **fora da `sandbox` e da `main`**, porque a VPS de testes ainda não foi confirmada pelo Kelvin. Pendências e validação na seção "Tarefas pequenas pendentes".
- **PRs do Dependabot (2026-12-03):** o **#48** (react-router 7.18.5, aberto contra a `main`) está **superado**, porque a `dev` já está na 7.18.6; fica para o Kelvin fechar. O **#49** (npm-minor-patch: react-router 7.18.7, lucide-react 1.80.0, @types/node 22.20.7) foi **integrado na `dev` em 2026-12-03** (aprovado em `a424fa42`, ciclo 1; merge `0da70ce032910ac18ed3d36962ef4b4e0be5171c`); fora da `sandbox` e da `main`.
- **Alertas do Dependabot no GitHub (2026-12-03):** os 4 alertas moderados (react-router <7.18.3 e <7.18.4, glob <14.0.6, minimatch <11.0.1) só existem na `main`; a `dev` já tem as versões corrigidas. Fecham no próximo lançamento.
- **CI da `dev` com o Stalwart 0.15 (testes com Docker real):** a execução do commit `55c57302` (estado do plano após a integração da Stalwart 0.15) terminou com sucesso. A execução do merge do #49 estava em andamento ao registrar.
- `test/troca-sem-queda-docker-real`: integrada na `dev` (aprovada em `21e58192`, ciclo 3; merge
  `1abf905f7a1a39653aec4c4b49ee7963486dc514`); fora da `sandbox` e da `main`. Medição: com a troca ligada, 0 falhas e no máximo cerca de
  60 a 140 ms sem resposta; sem a troca, de 6 a 14 s de "Atualizando".
- `chore/medidor-de-queda`: integrada na `dev` (aprovada em `77e1fb66`, ciclo 3; merge `0faa70ebef68ffdaac0841811f9fe12991381d56`). O medidor está pronto para a validação na sandbox.

- **B1 + B2 concluídas:** `feat/backup-progresso-servico` integrada na `dev` em 2026-12-02 (aprovada
  em `f2db9f5e`, ciclo 2; merge `b5c1f385f6953e27fc29e864917c192f51c99770`); fora da `sandbox` e da `main`. **B3 concluída:** `feat/backup-progresso-tela` integrada na `dev` em 2026-12-03 (aprovada em
  `3cd292d2`, ciclo 2; merge `54a84ed973661bc905ed987118cbc67eadf6db66`). **Parte B (progresso do backup) fechada na `dev`**; fora da
  `sandbox` e da `main`.

### Tarefas pequenas pendentes

- **Pendência de processo (sugestão do revisor, 2026-12-03):** o `forma-de-trabalhar.md` manda o revisor simular a mescla num worktree, mas a trava do revisor recusa `git worktree add`, `merge` e `rm`. Caminho usado: `git merge-tree --write-tree` + `git archive` numa pasta temporária; e a suíte do core falha (`public-suffixes`) se essa pasta ficar dentro de `.claude/worktrees/` (o `.gitignore` do repositório principal a ignora). Ajustar o processo ou a trava.
- **Pendência de processo (guardião, 2026-12-03):** no worktree do guardião o `pnpm`/`node` não estão no `PATH` padrão (o Node fica no nvm; o pnpm vem pelo corepack) e o pre-push falha sem isso. Documentar o `PATH` no processo.

- **B3, pendências pequenas:** (1) levar para `apps/web/tests/backup-progress.test.tsx` o caso "backup
  novo começa com o contador de falhas zerado"; (2) no servidor, zerar o medidor ao entrar em "Cifrar
  e enviar", para não mostrar por instantes os 100% da primeira compactação; (3) avaliar se os bytes
  em base 1024 devem aparecer como MiB/GiB, para ficar coerente com o resto do painel; (4) olhar a
  barra num navegador real na sandbox.

- **Cobertura do server:** a cobertura de funções do `apps/server` está em 98,05%, só 0,05 ponto
  acima do mínimo de 98%; avisar as próximas tarefas do server (adicionar testes ao tocar em código).

- **A3, sugestões do revisor:** (1) o `setTimeout` do `CopyButton` (e do `mail/CopyButton.tsx`, se for
  igual) não é cancelado quando o componente sai da tela, o que causa a instabilidade do
  `project-proxy-card.test.tsx`; (2) em `ProjectBackupsCard.tsx:205-209`, o comentário de `runBackup`
  está em cima de `detectFromRun`; (3) o aviso "Detecção atualizada." pode aparecer nos dois lugares.

- **Medidor de queda (`scripts/processo/medir-queda.sh`):** (1) quando a requisição pendente no fim
  fica abaixo do limite de travado, o tempo desde a última 2xx não entra no maior intervalo do
  resumo; mostrar esse trecho como "em andamento no fim". (2) Dar mais folga ao `-d` do teste do
  `--limite-travado 0.5`, por exemplo 3,4 s.

- **`-p` nos comandos de túnel:** em `scripts/show-token.sh` e em `apps/web/src/lib/terminal-info.ts`,
  reaproveitando a escolha de porta do instalador. Junto, duas sugestões do revisor: (a) em
  `packages/security/tests/phase02-socket-porta-script.test.ts`, a função que roda a reversão
  automática deve definir `PAAS_BACKUPS_MIGRATED=1`, como o helper `lib()`, para não varrer o `/etc`
  real se o teste rodar como root; (b) a marca `/etc/paas/ssh-socket-port-written` continua depois
  do `--confirm`.
- **Testes do web estáveis:** `env-clear-import`, `security-step` e `test-email-card` (entre outros)
  estouram o tempo sob carga e reprovam o pre-push; passam isolados. Merecem uma tarefa própria.

- **Sugestões do revisor da tarefa do Trivy:** o comentário do `Dockerfile` (linhas 21-23) cita a tag
  errada para o `NODE_BUILD_IMAGE`; `comoFuncionaSistema/global/infraestrutura.json:10` com as versões
  do Docker CLI, compose e buildx desatualizadas; passar o `tsx` para `dependencies` em `apps/server`;
  registrar o tratamento de SIGTERM antes do `listen` (`apps/server/src/index.ts:55`) ou usar
  `init: true` no compose; o `NODE_BUILD_IMAGE` está com o digest antigo.
- **Nota do CHANGELOG da v0.2.0:** a imagem não traz mais npm, npx, corepack, pnpm nem yarn.

- **A2 concluída:** `feat/backup-so-banco-servico` integrada na `dev` em 2026-12-02 (reprovada no ciclo 1, aprovada no ciclo 2 em `d6d6f63d`; merge `910d9127c5e72b1f09c29ffd4112ef9e879169cb`); fora da `sandbox` e da `main`. 
- **Dockerfile com a Porta trocada** (`fix/dockerfile-guarda-anterior`): integrada na `dev` em
  2026-12-02 (aprovada em `3df4ff49`, ciclo 2; merge `eeb04f26ddf99fd54bd36aa96fa3cf5d0f59578e`). Pendência que ficou: se o deploy
  reprova, a versão anterior volta na porta antiga, mas o Caddy aponta para a nova, e o aviso "segue
  no ar" fica falso.
- **Restauração com manifesto forjado** (item `database` com motor `redis`): grava em `/data` de um
  serviço que não foi conferido na detecção. É anterior à A2.
- **A3:** mostrar o botão só quando a detecção guardada tiver banco; em "Restaurar de outro servidor", não deixar um `-banco` como escolha padrão. A tela deve preferir um backup completo em "Restaurar de outro servidor" (`points[0]` pode
  ser `-banco`).
- **Teste `env-clear-import` ("mais de 1000 variáveis"):** dar um prazo próprio ou deixá-lo mais leve
  (estoura o tempo com a máquina carregada).
- **Pendência do A2:** trocar a leitura do número de colisão em `backup-service.ts` (~648), que não
  reconhece `-2-banco`, e atualizar `comoFuncionaSistema/backups/index.json` (~128).

- **Sugestões do revisor (MCP, chamada interna):** conferir no primeiro teste que nenhum job de
  segurança foi criado; um teste com a instalação pendente sem `PAAS_MCP_SETUP_LEVEL`; um teste e uma
  linha na documentação sobre o ator `setup-token` na Auditoria; o comentário de
  `deriveMcpSetupCredential` em `setup-token.ts` ficou desatualizado; o `x-setup-token` sobrou em
  `internal-call.ts`.

- **Sugestão do revisor (MCP, argumentos de caminho):** "dois pontos" usado para `..` na mensagem e no
  rótulo do teste `mcp-argumentos-id.test.ts:20`.

- **Troca de versão do Stalwart (não está na `fix/stalwart-0-13`):** T2 `fix/stalwart-0-15`
  (0.11.8 para 0.15.5, já na `dev`, veja abaixo) e T3 (para 1.x, depois do lançamento). Correção de
  uma afirmação antiga: os caches padrão da versão nova **não** somam 2,4 GiB. O revisor conferiu no
  código da v0.15.5 (`crates/common/src/config/inner.rs`) que somam cerca de **125 MiB**; o teto de
  1 GiB fica. **Risco não medido:** buffers de escrita do RocksDB (cerca de 28 famílias de colunas
  × 64 MiB) sob carga; medir numa instalação grande.

- **Sugestões do revisor (remetente do e-mail):** a recusa do script aparecer em "Tentativas
  recusadas" (hoje aparece como "Sem confirmação" em Envios); o painel avisar quando o script
  `paas-sender-check` não compilar, porque a regra falha aberta; fixar a `node:22-alpine` por digest
  no CI e no teste.
- **T2 `fix/stalwart-0-15`: integrada na `dev` em 2026-12-03** (aprovada em `a671a696`, ciclo 2; merge
  `dc394970d6a615039294a24367297bf0ca9c075d`); fora da `sandbox` e da `main`.
  - **Validação na sandbox ainda pendente:** conversão real de um Stalwart v0.11.8 com dados para a
    v0.15.5 e restauração de um backup do e-mail feito na v0.11. Nada disso rodou com Docker real
    localmente; o CI roda os `*.docker-real.test.ts`.
  - **Nota da v0.2.0 (para as notas da release):** servidor de e-mail na linha 0.15 do Stalwart, que
    não recebe mais atualizações; o teto de memória contém o risco; 1.x depois do lançamento.
  - **Pendências pequenas (sugestões do revisor, ciclo 2): (1) a (4) resolvidas pela `fix/stalwart-pendencia-conversao` (abaixo); só a (5) continua.** (1) `mail-service.ts:2041-2044`: o
    Sincronizar com a v0.11 no ar embrulha o `mail_upgrade_pending` do reparo da senha em
    `mail_auth_repair_incomplete` (mensagem cortada e "pare e inicie"); repassar o código. (2)
    `mail-service.ts:971-981`: o registro da conversão da restauração fica fora da fila de reinícios e
    pode ser sobrescrito por uma sincronização concorrente, fazendo a restauração pular o fim da
    troca; pôr na mesma fila. (3) `app.ts:308-313`: o reparo da senha numa instância à parte pode
    apagar a pendência no caminho de reserva. (4) `tar-entry.ts:468`: comparar a marca POSIX exata
    (`ustar\0`) para não confundir com o formato GNU antigo. (5) Opcional: tradução de
    `errors.code.mail_upgrade_pending` em en e pt-BR.
- **`fix/stalwart-pendencia-conversao`: integrada na `dev` em 2026-12-03** (aprovada em `9c5b1d30`,
  ciclo 1; merge `0c8f67cafcf83f8152c7303868cf938b1bd73df7`); fora da `sandbox` e da `main`. Resolve
  as pendências (1) a (4) acima; a (5), tradução opcional de `mail_upgrade_pending`, continua.
  - **Pendências novas do revisor:** (a) **anterior a esta branch:** em
    `apps/server/src/services/backup-service.ts:3675-3692` a restauração do e-mail para, devolve os
    dados e religa fora da fila única; se começar no meio de uma troca de versão, grava os dados da
    v0.11 por cima da v0.15 já ligada. Janela rara (logo depois de atualizar o painel). Correção
    proposta: pôr "parar, registrar, devolver, ligar" dentro da fila, ou recusar a restauração do
    e-mail enquanto houver troca em andamento. (b) Passar `log: (m) => app.log.warn(m)` ao serviço da
    tela em `apps/server/src/routes/mail.ts:320` (muda o destino de todos os avisos do e-mail; tarefa
    à parte).
  - **VPS de testes:** reinstalada e sem SSH (a porta 22 está bloqueada pelo provedor e a
    configuração da 2222 se perdeu); o Kelvin vai liberar pelo console do provedor. A `sandbox` e a
    `main` não avançam até lá.

### Backup: escolher quais bancos entram (2026-12-03)

- `feat/backup-escolher-bancos` integrada na `dev` em 2026-12-03 (aprovada em `848621ce`, ciclo 1; merge `a3ea059a47ecc802d968c8c4b81f14f5ce72d68d`); **fora da `sandbox` e da `main`**. Origem: na produção, um projeto com um banco de dados públicos de 11 GB dentro do mesmo Postgres fez o backup passar de 1h40 na compactação 7-Zip (cerca de 0,5 MB/s) até ser encerrado à mão; a escolha era por servidor, não por banco.
- **Decisão pendente com o Kelvin (o revisor discorda de manter como está):** a "cópia antes" de uma ação da aba Banco (`database-service.ts`, `backupFirst`) segue a escolha salva e pode não incluir o banco em que a ação mexe. Proposta: incluir sempre o banco alvo (escolha "só desta vez") e, se for grande demais para o prazo de 30 min, avisar na confirmação.
- **Pendências do revisor (próxima tarefa pequena):**
  1. `backup-service.ts:177`: a escolha "só desta vez" é ignorada em silêncio se cair num backup do mesmo escopo já rodando, e um pedido sem escolha na fila não volta à escolha salva.
  2. `backup-service.ts:3513`: nomes de banco lidos do manifesto (que pode vir de arquivo enviado) sem `isValidDatabaseName` e sem limite de quantidade.
  3. MySQL 8 guarda os tamanhos de `information_schema.TABLES` em cache por até 24 h: dar folga ou aviso na conta de espaço.
  4. Documentar que restaurar os papéis do Postgres redefine senhas e atributos, o que afeta também o banco que ficou de fora.
  5. Recuo e linhas em branco em `ProjectBackupsCard.tsx`.
  6. Segurança, anterior a esta tarefa: `apps/server/src/services/database-sql.ts:65` passa o nome do banco solto em `psql -d "$1"`; aplicar a conninfo entre aspas.
- **Validação na sandbox (Docker real):** listagem dos bancos com tamanho no Postgres e no MySQL 8/MariaDB (`ONLY_FULL_GROUP_BY`); `pg_dump` com nome com espaço, aspas e acento; usuário não-superusuário (imagem Bitnami); `--` no `mysqldump`/`mariadb-dump`; restauração com um banco de fora conferindo que ficou intacto nos dois motores; restauração que falha no meio; backup MySQL antigo; "Restaurar de outro servidor"; e um banco de alguns GB medindo o tempo.
- **Próxima tarefa do backup:** a compactação rápida já foi integrada (abaixo); o botão de cancelar (C2) também já foi integrado (abaixo).

### Backup: compactação rápida (2026-12-04)

- C1 `fix/backup-compactacao-rapida` integrada na `dev` em 2026-12-04 (aprovada em `9dfe100f`, ciclo 2; reprovada no ciclo 1 em `df8b223a`; merge `1a5c6602ee700bf37dcb5758ac3e6589c9c878ed`); **fora da `sandbox` e da `main`**.
- **O que muda, pelo comportamento:** os dumps passam a ser comprimidos com zstd -3 no próprio painel (`.sql.zst`); o `.7z` é feito em duas etapas (o resto em LZMA2 -mx=1, os dumps só guardados, sem recomprimir); a cópia externa cifrada usa nomes cifrados; o `7zz` e o `zstd` rodam com nice 10; na restauração, cada `.zst` é conferido com `zstd -t` antes de parar o projeto; backups antigos (`.sql`) continuam restaurando.
- **Medição local de referência (1 GB, 2 vCPU):** 7-Zip -mx=5 a 0,7 MB/s contra zstd -3 a cerca de 186 MB/s; o arquivo fica cerca de 35% maior.
- **Nota para o CHANGELOG e as notas da v0.2.0:** os dumps passam a `.zst`; para abrir à mão, 7-Zip 24.01 ou mais novo e `zstd -dc ... | psql`; um painel ANTIGO não restaura backups novos.
- **Próximas:** C2 integrada (seção abaixo); falta a C3 `feat/backup-sem-progresso`.
- **Pendências do revisor (pequenas):** (1) `compressedFiles` trata `compression: null` como comprimido, diferente de `dumpCompressionOf`; usar `dumpCompressionOf(...) !== null`; (2) teste `*.docker-real` com dump `.zst` usando o zstd do runner do CI; (3) registrar onde rodar o teste com `7zz` real (`PAAS_TEST_7Z`), que o CI não roda.
- **Validação na sandbox (acrescentar à lista acima):** `zstd` e `7zz` presentes na imagem; Postgres 17 e um antigo (12/13) com 3 a 5 GB (tempo por fase, tamanho, nice com `medir-queda.sh`, tempo do `zstd -t`); restaurar local e externo cifrado, teste de restauração, "Restaurar de outro servidor" e "Restaurar de um arquivo"; restaurar um backup ANTIGO da `main`; MySQL 8, MariaDB 11 com bancos desmarcados e Mongo 7; abrir à mão; `.7z` com o `.zst` cortado de propósito (recusado sem parar o projeto); `ps -o pid,ni,cmd` mostrando NI 10; espaço em disco no acréscimo ao `.7z`.

### Backup: cancelar (2026-12-04)

- C2 `feat/backup-cancelar` integrada na `dev` em 2026-12-04 (aprovada em `715f863c`, ciclo 2; reprovada no ciclo 1 em `d9888fd3`; merge `5f1ef220a3d616a7115d7c2753fff6f8f1f90ec5`); **fora da `sandbox` e da `main`**.
- **O que muda, pelo comportamento:** botão "Cancelar backup" (também para o que está na fila) com confirmação por etapa; situação "Cancelado", sem alerta de falha; rota `POST /api/backups/records/:id/cancel` com alcance de token e auditoria; o dump é encerrado dentro do container, pela marca `TWS_BACKUP_JOB`; a cópia da VPS já salva fica e conta; a religação do e-mail sempre roda; o pedido é gravado em disco na hora (um reinício mostra "Cancelado").
- **Próxima:** C3 `feat/backup-sem-progresso`. Números propostos ao Kelvin (aviso na tela com 10 min sem avanço, alerta com 30 min, encerra com 60 min sem avanço, teto de 12 h); aguardando confirmação.
- **Pendências do revisor:** (1) depois de um reinício no meio de um envio cancelado pode sobrar envio em partes aberto ou objeto completo no armazenamento externo (regra de expiração de envios incompletos ou limpeza na subida); (2) o gerador da raiz do script aceita `..` (só os testes usam outra raiz). Do ciclo 1, não bloqueantes: (3) backup só do banco na fila atrás de um completo do mesmo projeto não mostra o botão até começar; (4) envio em partes órfão, sem partes, se o pedido que o abre for interrompido.
- **Validação na sandbox (acrescentar à lista acima):** cancelar no dump (Postgres, MySQL/MariaDB e Mongo, inclusive imagem com usuário não-root; `docker top` e `pg_stat_activity` limpos), com o e-mail parado (o Stalwart volta), em `local.7z`, em `externo.7z`, no envio em partes (nada aberto no armazenamento) e na conferência externa; reiniciar o painel logo depois de pedir o cancelamento com um dump grande rodando (fica "Cancelado"); a fila anda e não sobra pasta temporária.

### CI da `dev` vermelho por teste instável (2026-12-14)

- O `ci` da `dev` em `b634096e` (run 49437394047, job `ci`) falhou só no teste `apps/server/tests/backup-cancelar.test.ts`, "cancelar em cada etapa" > "dump…": esperava `running` e recebeu `cancelled`. Os demais testes e os jobs `image-scan` e `commit-authors` passaram. Enquanto o `ci` não ficar verde, a `sandbox` não avança até a `dev`.
- Corrigido: `fix/teste-backup-cancelar-instavel` integrada na `dev` em 2026-12-22 (aprovada em `d1d420a4`, ciclo 1; merge `8b34a86f`); **fora da `sandbox` e da `main`**. O `ci` da `dev` voltou ao verde (run 51134975633, em `8b34a86f`). O run de `7cf60d82` (49430957632) tinha falhado no mesmo teste.
- **Pendências pequenas:** (1) em `apps/server/tests/backup-cancelar.test.ts`, linhas 909 a 914, o caso do disco lento ainda supõe que o backup termina nos 20 ms da gravação: esperar o registro virar "cancelado" em vez de usar prazo fixo; (2) em `apps/server/src/services/backup-service.ts`, linha 2097, o caminho da fila ainda devolve o registro vivo: copiar ali deixa os três caminhos iguais.
- **Outros testes instáveis com a máquina local carregada (2026-12-22, passaram no `ci`; sem tarefa):** `tests/routes-terminal.test.ts`, "pedido de senha na saída vira frame de controle…" (passou 3 vezes sozinho) e `tests/backup-restore-check.test.ts`, "cancelar MATA o processo em andamento…".

### Lacunas de segurança triadas

- `fix/mcp-chamada-interna`: integrada na `dev` em 2026-12-02 (aprovada em `3d865f2b`; merge `d633690afb422b394470c2988d2ead2ff3936ebc`). `fix/mcp-argumentos-caminho`: integrada em 2026-12-02 (aprovada em `742191d4`; merge `1fefa21c55a291082c0c5adbbfe277ee0cb6cf98`).
- `fix/email-cabecalho-remetente` (lacuna d): integrada na `dev` em 2026-12-02 (aprovada em `46877e3e`, ciclo 2; merge `2092c523dfd91d16f024140eaabd05a5e3fed8d9`); o servidor de e-mail passa a exigir que o remetente da mensagem seja a própria caixa.
- Para depois do lançamento: `fix/webmail-rede-propria`, `fix/s3-redirecionamento`,
  `fix/banco-copy-programa` e um registro final no threat model.

### Sites estáticos: cabeçalhos de segurança e 404 (2026-12-14, sem tarefa ainda)

- Sites estáticos publicados pelo painel saem sem cabeçalhos de segurança (CSP, HSTS, X-Frame-Options etc.), e caminho inexistente mostra a 404 genérica do nginx, não a `404.html` do site.
- Proposta a decidir com o Kelvin: cabeçalhos seguros por padrão e campo de CSP por site.

### Pendências do Kelvin

- DNS de `docs.tws.tec.br` na Cloudflare e o repositório do site de usuário; em 2026-12-03 `https://docs.tws.tec.br/tws-panel/` ainda não respondia.
- Confirmar se a VPS de testes (sandbox) terminou de ser instalada.
- Fechar o PR #48 do Dependabot (superado pela 7.18.6 que já está na `dev`).
- Conferir de onde vêm os 1,4 GB do backup do projeto grande.

## Itens parados

- Nenhum.

## Decisões do Kelvin

- 2026-11-14 — Fluxo `dev` → `sandbox` → `main`: tarefas integradas na `dev` pelo guardião (merge
  `--no-ff`); a `sandbox` só avança por fast-forward até a `dev` com o `ci` verde e é o que roda na
  VPS de testes; a `main` só recebe o PR `sandbox → main`, mesclado pelo Kelvin com merge commit
  (ruleset `protect-main` só aceita merge); depois do lançamento, a `main` volta para a `dev` e a
  `sandbox`. Substitui a decisão de 2026-11-13 (PR com squash direto na `main`, `dev` sem uso).
- 2026-11-14 — **Dependabot ignora saltos de versão maior** em `.github/dependabot.yml`; major é
  sempre tarefa própria.
- 2026-11-15 — Etapa fechada só com o que estava pronto; o resto virou a lista da próxima etapa
  (*Para retomar*, item c). Regra da leva: os executores não editam o `CHANGELOG.md`; uma tarefa
  escreve as entradas do lançamento de uma vez.

- 2026-11-24 — **Documentação dos projetos open source em `docs.tws.tec.br/<repositório>/`**, pelo
  recurso de domínio herdado do GitHub Pages: o domínio `docs.tws.tec.br` fica no site de usuário
  (`<usuário>.github.io`) e os sites de projeto sem domínio próprio aparecem como pasta. A do painel
  fica em `https://docs.tws.tec.br/tws-panel/`; o repositório do painel não tem domínio próprio em
  Settings → Pages. A raiz `docs.tws.tec.br` mostra a lista dos projetos.
- 2026-11-24 — O repositório continua na conta pessoal por enquanto; reavaliar uma organização quando
  houver dois ou mais projetos com contribuidores de fora ou outra pessoa na equipe.
- 2026-11-24 — **Lançamento open source em duas ondas:** primeiro o público brasileiro (português),
  depois o internacional (inglês), com a primeira release pública `v0.2.0`.

- 2026-12-02 — **Stalwart:** o Kelvin aprovou a T2 `fix/stalwart-0-15` (0.11.8 para 0.15.5) **antes do
  lançamento**, com aviso público; a T3 (para 1.x) fica para depois do lançamento. A T2 só começa
  depois que a `fix/email-cabecalho-remetente` entrar na `dev`, porque as duas mexem em
  `packages/mailer`. O aviso público vai no `SECURITY.md` (inglês e pt-BR) e nas notas da v0.2.0: a
  linha 0.15 não recebe mais atualizações, e o limite de memória contém o risco até a 1.x. Ele entra
  na própria T2.
- 2026-12-02 — **Deploy sem queda:** o Kelvin pediu para avançar na troca sem queda (itens 3 e 4 da
  ordem aprovada em 01/11: container único, depois o serviço de entrada no compose) e para ver se a
  atualização do painel ainda derruba os projetos. A análise e o projeto estão em andamento; as
  tarefas entram quando houver o plano.

## Concluído (recente)

Lista curta, pode ficar defasada; a fonte é `gh pr list --state merged` e o `git log` da `dev` e da
`main`.

- 2026-11-24 — PR #30 integrado na `dev` (documentação em `docs.tws.tec.br/tws-panel/`; aprovado em
  `091a711c`; merge `e76d81a6`). Ainda não está na `sandbox` nem na `main`.

- 2026-11-15 — Terceiro lançamento: PR #44 (`sandbox` → `main`, merge commit `faafb195`), instalado
  na produção em 15/11/2026: página "Atualizando" no redeploy, log do deploy com começo e fim, aviso
  de porta publicada, textos do reparo do AOF e imagem Node 22.23.5. A `main` voltou para a `sandbox`
  e para a `dev`.
- 2026-11-14 — Segundo lançamento: PR #43 (`sandbox` → `main`, merge commit `025ad1c5`) em
  produção, com o aviso de disco não ampliado, a barreira de testes contra o Docker real (PR #40) e
  o Dependabot sem saltos de major.
- 2026-11-14 — Primeiro lançamento pelo fluxo novo: PR #41 (`sandbox` → `main`, merge commit
  `d9b9511a`) em produção, com os PRs #33, #35, #37, #38, #39, o instalador sem `continuar` na
  reinstalação, o script da sandbox e os testes sem Docker real.
- 2026-11-14 — `dev` e `sandbox` iguais à `main` (merge de reconciliação), ruleset
  `protect-sandbox`, `protect-main` só com merge commit e PRs abertos redirecionados para a `dev`.
- 2026-11-13 — Alertas do code scanning corrigidos e envio SMTP do painel com certificado conferido
  (PR #32).
- 2026-11-13 — Botão "Copiar instruções para o agente" no novo projeto e no menu de Ajuda (PR #31).
- 2026-11-13 — Instruções para agentes de IA, `llms.txt` e Easypanel na comparação (PR #29).
- 2026-11-13 — Webmail na versão de segurança do Roundcube 1.7.6 (PR #28).
- 2026-11-13 — `@fastify/rate-limit` 11.2.2 (PR #23).
