---
title: "O e-mail do meu app não chegou"
description: "Como achar por que o e-mail de um projeto não chegou: tentativas recusadas, o cartão Por que nada chegou, o teste de conexão e os casos do Laravel (fila sem worker, MAIL_MAILER=log, LOG_CHANNEL)."
sidebar:
  label: "E-mail não chegou"
---

Quando o app diz que enviou e o e-mail não aparece, o painel mostra o que o servidor de e-mail viu. Abra o
projeto, aba **Envios** (e **E-mail** para o teste de conexão). Para o panorama de todos os projetos, use
**E-mail → Envios → Saídas**.

## 1. Veja a última tentativa do app

Na aba **Envios** do projeto, a linha **Última tentativa de conexão do app** mostra quando o app falou com o
servidor de e-mail pela última vez e se foi aceito ou recusado. **Nunca vista** quer dizer que o servidor de
e-mail não registrou nenhuma tentativa: o app não está chegando até ele (variáveis erradas, e-mail desligado,
projeto não reiniciado).

## 2. Tentativas recusadas

A seção **Tentativas recusadas** lista o que o servidor recusou **antes** de aceitar a mensagem: senha errada,
bloqueio por tentativas demais, falha de TLS, remetente não permitido, limite de envios. Cada linha mostra a
hora, o motivo e o login usado. Só aparecem no projeto as tentativas **vindas da rede interna** (o app do projeto
ou o próprio painel) com o login da caixa do projeto: senha errada que veio da internet, de robôs, nunca é
atribuída ao app. Essas aparecem na página global **E-mail > Envios > Saídas**, numa lista à parte chamada
**Tentativas externas**. O teste "Testar conexão a partir do app" não conta como tentativa do app. Recusas de
TLS não trazem login e aparecem apenas na página global.

Clique na data de uma tentativa para abrir os **detalhes**: motivo, o que fazer, login, projeto, origem (rede
interna ou internet) e o listener de envio que recusou. Como a tentativa foi recusada antes de a mensagem entrar na
fila, não há destinatário nem resposta de entrega: isso só existe nos envios aceitos, na seção de envios acima.
As tentativas ficam guardadas por **30 dias** (até 300 por dia por projeto, e uma só por minuto para o mesmo
motivo e login); a lista mostra as 50 mais recentes e conta o total. Se a gravação falhar, a tentativa é
regravada na rodada seguinte (até 5 rodadas; depois o painel desiste e avisa no log). Se o painel não conseguir ler as
caixas de envio, usa a última lista que leu para ligar a tentativa ao projeto; sem nenhuma lista, ela fica sem projeto.
O teste "Testar conexão a partir do app" é reconhecido só enquanto o painel está no ar: após reiniciá-lo, uma recusa
causada pelo teste pode aparecer como tentativa do app.

| Motivo | O que fazer |
| --- | --- |
| Usuário ou senha recusados | A senha que o app usa não bate com a da caixa no servidor. Em **E-mail**, use **Sincronizar com o servidor de e-mail** (ou troque a senha da caixa) e reinicie o projeto. Confira também `MAIL_USERNAME` e `MAIL_PASSWORD` (ou ligue-os ao e-mail do painel, abaixo). |
| Conexão TLS não fechou | O app não confia no certificado do servidor de e-mail, ou usa uma versão antiga de TLS. Use o host `mail.<seu domínio>` na porta 587 com STARTTLS. |
| Remetente não permitido | O endereço de `MAIL_FROM_ADDRESS` não pertence à caixa do projeto. Use o endereço da caixa. |
| Sem autenticação | O app tentou enviar sem usuário e senha. |

O app recebeu `550 5.7.1` com um motivo sobre o cabeçalho `From` ou `Sender`? O servidor confere a própria
mensagem: o endereço do `From` (e do `Sender`, se houver) precisa ser o mesmo de onde o app envia, e esse endereço
precisa ser a caixa ou um alias dela. Faça o app usar `MAIL_FROM` no cabeçalho `From` e como remetente do envelope
(veja [E-mail do projeto](prepare-project.md#e-mail-do-projeto)); para a resposta ir a outra pessoa, como o visitante
de um formulário de contato, use o cabeçalho `Reply-To` em vez do `From`. Essa recusa acontece depois de a mensagem já ter
sido avisada ao painel, então ela não aparece nesta lista: o envio aparece na seção de envios sem resultado de
entrega e termina como **Sem confirmação**.

## 3. Por que nada chegou?

Sem nenhum envio nas últimas 24 horas, a aba **Envios** mostra o cartão **Por que nada chegou?** com o que
se aplica ao projeto:

- o e-mail do projeto não está ligado, ou a caixa não tem senha;
- a **caixa de teste** está ligada: as mensagens estão lá, não saíram;
- o e-mail foi ligado ou mudou, mas o projeto **não foi publicado de novo**;
- `MAIL_MAILER` está como `log` ou `array`: o Laravel só escreve o e-mail num arquivo ou o descarta;
- `MAIL_HOST`, `MAIL_USERNAME` ou `MAIL_PASSWORD` não estão ligados ao SMTP do painel (em **E-mail →
  Ligar variáveis**, ligue-os a `SMTP_HOST`, `SMTP_USER` e `SMTP_PASS`);
- a **fila sem worker** (item 5);
- o servidor recusou tentativas recentes (item 2).

## 4. Testar conexão a partir do app

Na aba **E-mail** do projeto, **Testar conexão a partir do app** faz o mesmo caminho que o app: conecta em
`mail.<seu domínio>:587`, STARTTLS com **verificação do certificado** e login com a caixa do projeto. Não envia
nenhuma mensagem e nunca mostra a senha. Ele para no primeiro passo que falha e explica o motivo. O teste roda
no próprio painel, que está na mesma rede Docker dos projetos; uma regra de rede só do container do app não
é coberta.

## 5. Laravel: fila sem worker

Se `QUEUE_CONNECTION` for diferente de `sync` (por exemplo `database` ou `redis`; no Laravel 11 o padrão é
`database`) e nenhum processo rodar `queue:work`, `queue:listen` ou `horizon`, o painel avisa **Não encontramos um
worker da fila — e-mails e tarefas enfileiradas podem ficar parados**. A busca é estática (compose, Dockerfiles,
supervisor e scripts, inclusive em subpastas como `docker/` e `scripts/`, e os valores definidos em `environment:`,
`env_file` e `ENV` do Dockerfile), então um worker iniciado de outro jeito não é visto. Sem worker, os e-mails ficam
na tabela de jobs.
Duas saídas:

1. Defina `QUEUE_CONNECTION=sync` nas Variáveis do projeto (envia na hora da requisição, mais simples, mais
   lento para o usuário).
2. Adicione um serviço worker ao `docker-compose.yml`:

```yaml
services:
  worker:
    build: .
    command: php artisan queue:work --sleep=3 --tries=3 --max-time=3600
    restart: unless-stopped
    depends_on:
      - app
```

Use a mesma imagem e as mesmas variáveis do serviço do app. Os containers recebem as variáveis do projeto no
próximo deploy.

## 6. Laravel: `LOG_CHANNEL=stderr`

Por padrão o Laravel escreve os erros em `storage/logs/laravel.log`, dentro do container, e a aba **Logs** do
projeto não os vê. Defina `LOG_CHANNEL=stderr` nas Variáveis e as exceções passam a aparecer na aba Logs. É
só uma sugestão, não um erro.

## O servidor de e-mail reiniciou sozinho

O container do servidor de e-mail (`paas-stalwart`) tem um teto de memória de 1 GiB. Se ele passar disso (um ataque
que tenta esgotar a memória pelo IMAP, por exemplo), o sistema encerra só esse container e o Docker o sobe de novo em
seguida. As mensagens e as caixas ficam guardadas; quem estava conectado só precisa reconectar. Sem o teto, o mesmo
ataque poderia deixar a VPS inteira sem memória, com o painel e os projetos juntos.

Para conferir se foi isso, rode na VPS:

```bash
docker inspect -f '{{.State.OOMKilled}} {{.RestartCount}} {{.HostConfig.Memory}}' paas-stalwart
```

`true` no primeiro valor quer dizer que o último encerramento foi por falta de memória. Se isso acontecer com uso
normal, e não num ataque, abra uma issue com o número de caixas e o volume de mensagens.

## O servidor de e-mail foi atualizado (v0.11 para v0.15)

Desde a versão 0.2.0 do painel, o servidor de e-mail roda o Stalwart 0.15.5, que traz as correções de segurança da
própria Stalwart. Em quem já tinha o e-mail funcionando, o painel faz a troca sozinho, na primeira sincronização depois
da atualização (cerca de 1 minuto depois de o painel subir) ou quando você clica em **Iniciar servidor**:

1. baixa a versão nova antes de parar qualquer coisa;
2. confere se há espaço em disco para uma cópia dos dados;
3. para o servidor, copia a pasta inteira dele (configuração e dados) para o volume
   `paas_stalwart_data_copia_v0_11`, confere a cópia (arquivos, bytes e a data de cada arquivo), grava no disco e só
   então marca a cópia como completa;
4. sobe a versão nova, que converte os dados na primeira partida, e depois regrava os nomes de exibição das caixas,
   pede ao servidor que reconstrua o índice de busca (sem isso, a busca do webmail não acharia as mensagens antigas)
   e recalcula a cota usada de cada caixa.

Durante a troca o e-mail fica fora do ar: alguns minutos, mais quando há muito e-mail guardado. Quem enviar mensagem
nesse tempo tem o envio repetido pelo próprio servidor de quem enviou. A página **E-mail** avisa que está atualizando.
Se o painel ou a VPS reiniciar no meio, o painel continua a troca sozinho na sincronização seguinte, ou religa a
versão anterior se ela não puder seguir.

Se a troca não puder ser feita, a página diz o motivo e o que fazer. Sem espaço em disco ou sem conseguir baixar a
versão nova, o servidor continua na versão anterior, funcionando, e o painel tenta de novo depois. Se a cópia falhar,
a cópia parcial é descartada e o servidor antigo volta a rodar. Se a cópia ficou pronta e o que falhou foi a troca do
container (antes de remover o servidor antigo), a cópia completa fica guardada e o servidor antigo volta a rodar. Com
o servidor parado, **Iniciar servidor** sempre o deixa ligado: se a troca não puder ser feita, ele sobe na versão
anterior e a página diz que a atualização segue pendente, com o motivo. O backup do e-mail continua funcionando
enquanto o servidor estiver na versão anterior. A cópia nunca é apagada
pelo painel; depois de alguns dias com o e-mail funcionando, você pode removê-la para liberar espaço:

```bash
sudo docker volume rm paas_stalwart_data_copia_v0_11
```

**Backup do e-mail feito antes da versão 0.2.0, restaurado depois da atualização:** os dados dele estão no formato da
versão anterior. O painel reconhece isso na restauração e faz o mesmo fim da troca (espera a conversão e refaz nomes de
exibição, regras de spam, índice de busca e cota). Sem o servidor de e-mail criado, isso acontece no **Iniciar
servidor**. Detalhes em [Restaurar numa VPS nova](restore-new-server.md#se-algo-falhar).

### Voltar para a versão anterior

Só se a versão nova não subir e não houver correção. Você perde o que o servidor recebeu **depois** da troca, porque a
cópia é de antes. O painel volta junto, porque a versão nova do painel não opera o servidor antigo. Na VPS:

```bash
# 1. a cópia precisa ter a marca de completa (arquivos, bytes e assinatura conferidos); sem ela, pare aqui
sudo docker run --rm --network none -v paas_stalwart_data_copia_v0_11:/copia:ro --entrypoint sh \
  stalwartlabs/mail-server:v0.11.8@sha256:a5ce0615640b29a01c0a55b9fff6dd2c9dfa261ec87862c22e4db7e0254cdb1f \
  -c 'cat /copia/COPIA-COMPLETA && ls /copia/stalwart-mail/data | head'

# 2. painel na versão em que estava antes da atualização (o commit anterior aparece no reflog)
cd /opt/tws-panel && sudo git reflog | head
sudo git checkout -B main <commit-anterior> && sudo docker compose up -d --build

# 3. remove o servidor de e-mail novo (o volume de dados fica)
sudo docker rm -f paas-stalwart

# 4. guarda os dados convertidos num volume à parte e põe de volta os dados da cópia
sudo docker volume create paas_stalwart_data_v0_15
sudo docker run --rm --network none -v paas_stalwart_data:/dados -v paas_stalwart_data_v0_15:/migrados \
  -v paas_stalwart_data_copia_v0_11:/copia:ro --entrypoint sh \
  stalwartlabs/mail-server:v0.11.8@sha256:a5ce0615640b29a01c0a55b9fff6dd2c9dfa261ec87862c22e4db7e0254cdb1f \
  -c 'test -f /copia/COPIA-COMPLETA && cp -a /dados/. /migrados/ && find /dados -mindepth 1 -delete && cp -a /copia/stalwart-mail/data/. /dados/ && echo pronto'
```

Depois, na página **E-mail**, clique em **Iniciar servidor** (o painel anterior cria o servidor na versão 0.11.8 com os
dados de volta) e em **Sincronizar com o servidor de e-mail**. Confira que a página mostra a versão 0.11.8, que as
caixas entram no webmail e que um e-mail de teste sai. Os volumes `paas_stalwart_data_copia_v0_11` e
`paas_stalwart_data_v0_15` ficam até você decidir apagá-los.

**E se o painel for atualizado de novo depois?** A troca volta a rodar sozinha. Antes de converter, o painel confere
a cópia guardada com os dados de agora: como o servidor recebeu e-mail depois da volta, ela não é mais igual, e o
painel **apaga a cópia antiga e copia de novo** os dados de agora. Se quiser guardar a cópia de antes da primeira
troca, copie-a para outro volume antes de atualizar o painel:

```bash
sudo docker volume create paas_stalwart_data_copia_v0_11_antiga
sudo docker run --rm --network none -v paas_stalwart_data_copia_v0_11:/de:ro -v paas_stalwart_data_copia_v0_11_antiga:/para \
  --entrypoint sh stalwartlabs/mail-server:v0.11.8@sha256:a5ce0615640b29a01c0a55b9fff6dd2c9dfa261ec87862c22e4db7e0254cdb1f -c 'cp -a /de/. /para/ && echo pronto'
```

## Logs do servidor

Se o problema parecer do servidor de e-mail ou do proxy, veja [Logs do servidor](server-logs.md).
