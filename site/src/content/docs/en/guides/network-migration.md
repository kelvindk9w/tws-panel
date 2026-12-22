---
title: "Migrating to separated networks: VPS runbook and rollback"
description: "Runbook for updating an existing installation to the version with separated Docker networks, with checks, failure handling and how to roll back."
sidebar:
  label: "Network migration"
---

Applies to an installation that already runs the panel (folder `/opt/tws-panel`, projects in `/opt/tws-projects`) and is going to
receive the version with separated networks. A new installation does not need this: the networks are created correctly.

> [!NOTE]
> **Interface language.** The panel is available in English and Portuguese ([how to choose](../getting-started/complete-guide.md#idioma-da-interface)). This page quotes the English labels exactly as they appear on screen. The log lines and notices this page quotes come from the server and are still in Portuguese in both languages; each one comes with its English meaning.

## What changes in the networks

| Network | Who is on it |
|---|---|
| `paas-net` | Caddy (`paas-caddy`) only. **The panel, Stalwart, webmail and the projects' web services leave it.** |
| `paas-proxy-<slug>` | One per project that receives traffic: Caddy and **that** project's web service (own `/26` subnet; not internal, because a single-container app reaches the internet through it). |
| `paas-panel` | Only Caddy and the panel (`tws-panel`). |
| `paas-mail-admin` | Only the panel and Stalwart (`paas-stalwart`): the email administration. |
| `paas-mail` | Only Stalwart (internet egress and published ports). |
| `paas-mailweb` | Only webmail and Stalwart (internal). |
| `paas-mailfront` | Only Caddy and webmail (internal): a compromised webmail cannot reach the panel. |
| `paas-mail-<slug>` | One per project with email: Stalwart and the services of **that** project (internal, its own `/26` subnet). |

> **Per-project email network.** Before, the services of every project with email shared `paas-mail`: one project's php-fpm, nginx and workers were reachable from another project's containers. Now each project has its own (`paas-mail-<slug>`), and Stalwart is on all of them with the same names (`paas-stalwart` and `mail.<domain>`), so the projects' `SMTP_HOST` **does not change**. Subnets come from a range reserved by the panel (`10.213.0.0/16`, one `/26` block per project); if your VPS already uses that range, set another one in `.env` with `PAAS_MAIL_SUBNET_POOL=172.30.0.0/16` (private range, `/26` or larger) before updating. A project with slug `admin` gets `paas-mail--admin` (so it never takes `paas-mail-admin`).

> **Per-project proxy network.** Before, every project's web service sat on `paas-net`, and through it one project could reach any other project's web container without going through Caddy. Now each project has its own (`paas-proxy-<slug>`), and Caddy joins all of them: the upstream (`<slug>:<port>`) does not change. Subnets come from `10.214.0.0/16` (change it with `PAAS_PROXY_SUBNET_POOL` in `.env`, a private range of `/26` or larger; an invalid range logs a warning and the panel uses the default). Caddy has a fixed address on each network (the block's base+2 address, outside the automatic address range), so `PAAS_PROXY_IP` no longer changes when Caddy is recreated. A compose file that declares `paas-net` is now blocked on deploy (`network-hijack`, no override): remove the network that points to `paas-net` from the compose file (from the `networks:` block at the end and from the services' `networks:`); the panel attaches the web service to the project's network on its own.

> A compose service with `network_mode: service:X` (sharing another service's network) gets no network of its own: the panel attaches the owner service (`X`) to the project's email network, and the services sharing its network reach the mail server through it.

> Databases and caches (recognised image, or `tws.mail=false`) do **not** join the email network and do not receive `SMTP_*`; any already attached by an older deploy are disconnected from it during the migration (only from it: the project's own network, which the database uses to talk to the app, is untouched). To keep a database-image service that sends mail, use the `tws.mail=true` label. A service that shares a database's network (`network_mode: service:db`) has no other way to reach the mail server: it is left out together with it, without `SMTP_*`, and the deploy log tells you to label the **owner** (`db`) with `tws.mail=true`; once the owner is labelled, both join. The panel stamps each service with `tws.mail.decided` (`in`/`out`) and on restart only follows the stamp; containers from before the stamp (no stamp) are attached to the project's email network, so they do not lose email when Stalwart leaves `paas-net`, except those with a recognised database image, which are disconnected from it.

What happens on its own (nothing is recreated, only `docker network connect/disconnect`):

1. Panel up and served by domain: at boot (and on every deploy or proxy update) Caddy joins
   `paas-panel`, the panel joins it and, **only after Caddy's reload**, the panel leaves `paas-net`. With access by
   tunnel (no panel domain) the panel leaves `paas-net` immediately.
2. About 1 minute after boot (and again on every certificate renewal, until it succeeds), if there is a mail
   server: Stalwart joins `paas-mail-admin`, `paas-mail`, `paas-mailweb` and every project network; the panel joins
   `paas-mail-admin`; for each project with email, `paas-mail-<slug>` is created, Stalwart joins it, the project's
   containers (running or stopped) join it with the same aliases and **only then** leave `paas-mail`; webmail joins
   `paas-mailweb` and leaves `paas-mail`; Stalwart leaves `paas-net`; lastly, anything left on `paas-mail` (except
   Stalwart) leaves it. No container is stopped or recreated, and no redeploy is needed. If Stalwart does not join
   the new networks, **nothing** is moved; a project that fails stays on `paas-mail` (with working email) and the
   next round tries again.
3. At boot, the panel log warns about old containers on `paas-net` that carry a panel name
   (`tws-panel`, `paas-*`, `tws-*`) as an alias. The panel only warns; you decide.
4. About 1 minute after boot: for each project, `paas-proxy-<slug>` is created, Caddy joins it, the project's
   containers (running or stopped) join it with the `<slug>` alias and **only then** leave `paas-net`; at the end
   Caddy reloads once (closing old connections). **These stay on `paas-net`, up, until their next deploy** (warning
   in the log and in the "Network and proxy" card of the project's Variables section): a project whose container
   received `PAAS_PROXY_IP`/`PAAS_PROXY_SUBNET`, or a compose project whose compose file or any example file (`.env.example` or the production one, such as
   `.env.prod.example`) cites those variables (changing network would change the proxy IP the app sees), and a compose project that declares
   `paas-net`. Their deploy moves them to their own network only after the new version is up: if the build fails,
   the live version stays as it was.

Effects you will notice: projects are now checked against a closed list of compose fields
(an unknown field, `privileged`, a bind outside the folder, a volume or network of the panel, `docker.sock` etc. block
the deploy), and every container starts without `NET_RAW` and with `no-new-privileges`. A compose that relied on this is
blocked **on the next deploy** (containers that are already running stay as they are).

## Runbook

Sign in to the VPS over SSH with your user. All the commands below run with `sudo`.

### Step 0 — note the current state (this is what lets you go back)

```
cd /opt/tws-panel
sudo git status -sb | head -1
sudo git log --oneline -1
sudo docker network ls --format '{{.Name}}' | grep -E '^paas'
sudo docker inspect -f '{{json .NetworkSettings.Networks}}' tws-panel
sudo docker inspect -f '{{json .NetworkSettings.Networks}}' paas-stalwart
sudo docker network inspect paas-net --format '{{range .Containers}}{{.Name}}{{"\n"}}{{end}}'
```

Write down: the **branch** (first line of `git status -sb`), the **commit hash** and who is on `paas-net`. If you
do not use email, the `paas-stalwart` commands will say "No such object": that is normal.

### Step 1 — update

```
cd /opt/tws-panel && sudo git pull && sudo git log --oneline -1 && sudo docker compose up -d --build
```

The first time it downloads the Alpine, Caddy, nginx, node and Stalwart images **by digest** (it needs access to the
registry). To verify: the command finishes without error and `sudo docker ps --filter name=tws-panel --format '{{.Status}}'`
shows `Up`. If the `build` fails, the old panel keeps running and **nothing changed**: see the "If it fails midway" section.

Installation outside `/opt/tws-panel` that only does `git pull`: the panel does not know where its folder is and keeps protecting
`/opt/tws-panel` (the `.env` with the secrets could be mounted by a project compose with an override). Run
`./scripts/install.sh` again, or add `PAAS_HOST_REPO_DIR=<real path of the folder, without symlinks>` to `.env` and run
`docker compose up -d`.

### Step 2 — panel and Caddy

Wait about 1 minute and check:

```
sudo docker logs --tail 40 tws-panel
sudo docker network inspect paas-panel --format '{{range .Containers}}{{.Name}}{{"\n"}}{{end}}'
sudo docker network inspect paas-net --format '{{range .Containers}}{{.Name}}{{"\n"}}{{end}}'
```

Expected: `paas-panel` with `paas-caddy` and `tws-panel`; `paas-net` **without** `tws-panel`; in the log, no
"falha ao conectar" (failed to connect) or "o painel continua na rede paas-net" (the panel is still on the paas-net network) line. Then:

- open `https://<panel domain>` and sign in with your credentials (the sign-in screen has to respond);
- open a project's site in another tab (Caddy responds);
- `sudo docker logs --tail 40 paas-caddy` must not show any "no such host" error.

### Step 3 — email (only if you use the mail server)

Wait another 1 or 2 minutes (the migration runs on certificate renewal) and check:

```
sudo docker network inspect paas-mail-admin --format '{{range .Containers}}{{.Name}}{{"\n"}}{{end}}'
sudo docker network inspect paas-mail --format '{{range .Containers}}{{.Name}}{{"\n"}}{{end}}'
sudo docker network inspect paas-mailweb --format '{{range .Containers}}{{.Name}}{{"\n"}}{{end}}'
sudo docker network ls --filter label=paas.mail.project --format '{{.Name}}'
sudo docker network inspect paas-mail-<slug> --format '{{range .Containers}}{{.Name}}{{"\n"}}{{end}}'
sudo docker network inspect paas-net --format '{{range .Containers}}{{.Name}}{{"\n"}}{{end}}'
```

Expected: `paas-mail-admin` = `tws-panel` + `paas-stalwart`; `paas-mail` = **only** `paas-stalwart`; `paas-mailweb` =
`paas-stalwart` + `paas-webmail` (if enabled); one `paas-mail-<slug>` per project with email, each with `paas-stalwart`
and the containers of **that** project (never another's); `paas-net` without `paas-stalwart` or `paas-webmail`. In the
panel log, each migrated container shows up as "passou da paas-mail (dividida com outros projetos) para
paas-mail-<slug>" (moved from paas-mail, shared with other projects, to paas-mail-<slug>).

Real tests:

1. On the panel's **Email** page, the server status shows as running (the panel talks to Stalwart
   over `paas-mail-admin`).
2. A project's SMTP: use the send test of the project itself / of the panel's **Email** page. To check only the network
   (replace `<domain>` with yours):
   `sudo docker run --rm --network paas-mail-<slug> alpine:3 nc -zv -w 5 mail.<domain> 587` — it should say `open`.
3. Webmail (if enabled): open its address; it has to load and let you sign in.
4. Isolation proof (name resolution should **fail**):
   `sudo docker run --rm --network paas-net alpine:3 sh -c 'nslookup paas-stalwart; nslookup tws-panel'`
5. Isolation between projects (should **fail**: project B's service does not exist on project A's network):
   `sudo docker run --rm --network paas-mail-<slug-of-A> alpine:3 nslookup <service-of-B>`

### Step 4 — projects

Wait about 1 minute after startup and check the proxy network:

```
sudo docker logs tws-panel 2>&1 | grep "Rede do proxy"
sudo docker network ls --filter label=paas.proxy.project --format '{{.Name}}'
sudo docker network inspect paas-net --format '{{range .Containers}}{{.Name}}{{"\n"}}{{end}}'
sudo docker network inspect paas-proxy-<slug> --format '{{range .Containers}}{{.Name}} {{.IPv4Address}}{{"\n"}}{{end}}'
```

Expected: one `paas-proxy-<slug>` per project, each with `paas-caddy` (on the block's base+2 address, e.g.
`10.214.3.66/26` in a `10.214.3.64/26` block) and the containers of **that** project; on `paas-net`, `paas-caddy`
and only the projects waiting for a deploy, which the log lists in the line "N projeto(s) ficaram na paas-net
esperando um novo deploy: …" (N project(s) stayed on paas-net waiting for a new deploy; the reason for each comes
just before, in "o projeto X segue na paas-net, no ar: …"). Deploy each of them (if the reason is the compose file
declaring `paas-net`, fix the compose file first). Isolation check (must **fail**):
`sudo docker run --rm --network paas-proxy-<slug-of-A> alpine:3 nslookup <slug-of-B>`.

Check the panel log and look for the reserved alias warning (item "3" above):
`sudo docker logs tws-panel 2>&1 | grep -i "responde pelo nome"` (the log message is in Portuguese; the text means "answers to the name"). For each container mentioned, fix the project's
compose and deploy again (or, to take it off the network now, the command the warning itself shows).

Do a test deploy of an ordinary project. If the panel blocks it (`guardrail_blocked`), the screen shows which field; the
rules that protect the panel (`reserved-name`, `network-hijack`, `panel-image`, `panel-resource`) have no
override.

## If it fails midway

| What happened | State | What to do |
|---|---|---|
| `docker compose up -d --build` failed (for example, no registry access to download by digest) | The old panel keeps running; nothing changed. | Fix the access and run the step 1 line again. |
| Log: "falha ao conectar … à rede paas-panel" (failed to connect … to the paas-panel network) or "falha ao criar a rede" (failed to create the network) | The panel **stays on `paas-net`**; the site stays up. | Usually there is no free address for the new network: `sudo docker network create --label paas.managed=true --subnet 172.29.0.0/24 paas-panel` (pick a range that `docker network inspect` of the other networks does not use). Restart the panel: `cd /opt/tws-panel && sudo docker compose restart`. |
| Log: "o painel continua na rede paas-net" (the panel is still on the paas-net network) | The panel is on both networks. | No urgency. Try `sudo docker network disconnect paas-net tws-panel` once Caddy already answers on the panel's domain. |
| Log: "E-mail: migração para as redes separadas falhou" (Email: migration to the separate networks failed) | Stalwart **did not** move; email stays as before. | The migration repeats on the next certificate renewal. To force it: `sudo docker network connect paas-mail-admin paas-stalwart` and `sudo docker network connect paas-mail paas-stalwart` (with the aliases: see "Rolling back" below), then `sudo docker restart tws-panel`. |
| Log: "não consegui passar o projeto X para a rede de e-mail dele" (could not move project X to its email network) | That project stays on `paas-mail` with working email; the next round tries again. | Wait for the next round or deploy project X (the deploy already starts it on its own network). |
| Log: "o servidor de e-mail não entrou numa rede de projeto agora" (the mail server did not join a project network now) | Stalwart is off that project's network: the project has no SMTP until the next round. | `sudo docker network connect --alias paas-stalwart --alias mail.<domain> paas-mail-<slug> paas-stalwart` (repeat `--alias` for each domain and the mail server's hostname). |
| Log: "a faixa das redes de e-mail (…) está cheia" (the email network range is full) or the new network collides with a VPS network | The project's deploy stops before touching what is live. | Set another private range in `.env` (`PAAS_MAIL_SUBNET_POOL=172.30.0.0/16`) and run `sudo docker compose up -d`. |
| Log: "o webmail não mudou de rede agora" (webmail did not change network now) | Webmail stays on the old network. | `sudo docker network connect paas-mailfront paas-caddy`, `sudo docker network connect paas-mailfront paas-webmail` and `sudo docker network connect paas-mailweb paas-webmail`; then `sudo docker network disconnect paas-net paas-webmail` and `sudo docker network disconnect paas-panel paas-webmail`. |
| Log: "não consegui passar o projeto X para a rede dele" (could not move project X to its network) | That project stays on `paas-net`, up; the next round (every 10 minutes) tries again. | Wait for the next round or deploy project X. |
| Log: "o proxy (Caddy) não pôde entrar na rede … com o endereço fixo" (Caddy could not join … with the fixed address) | Caddy joined with another address (network created without the reservation): `PAAS_PROXY_IP` may change if Caddy is recreated. | No urgency; `PAAS_PROXY_SUBNET` stays stable. |
| Log: "PAAS_PROXY_SUBNET_POOL=… foi descartada" (was discarded; or `PAAS_MAIL_SUBNET_POOL`) | The panel uses the default range. | Fix the value in `.env` (a private IPv4 range, `/26` or larger) and run `cd /opt/tws-panel && sudo docker compose up -d`. |
| Panel does not open by domain after step 1 | Caddy must reach `tws-panel` through `paas-panel`. | `sudo docker network connect paas-panel paas-caddy` and `sudo docker network connect paas-panel tws-panel` ("already exists" message is normal). If it still does not open, connect the panel to the old network again: `sudo docker network connect paas-net tws-panel` and go on to "Rolling back". |

## Rolling back to the previous version

What the panel does on its own when going back is **not everything** (checked by reading the previous version's code):

- **Panel ↔ Caddy:** the old version, at boot and on every proxy update, connects the panel to `paas-net` again
  (only if the panel is served by domain). This is automatic.
- **Stalwart:** the old version only connects it back to `paas-net` when `mail.<domain>` hosts exist (it reconnects
  it with the aliases when starting the mail server or renewing certificates). With no mail domains
  registered, it **does not reconnect**. Do it by hand (below).
- **Webmail:** the old version does **not** reconnect its network. Do it by hand.
- **Projects with email:** they stay connected to their `paas-mail-<slug>` (harmless); they reach Stalwart again as
  soon as it returns to `paas-net`. The next deploy on the old version recreates them without it.
- **Per-project proxy network:** sites stay up while Caddy is on the `paas-proxy-<slug>` networks (the old version
  does not remove it). If Caddy is recreated on the old version, it comes back on `paas-net` only: reconnect each web
  container to it by hand (below) or deploy the project on the old version.

Steps:

```
cd /opt/tws-panel
sudo git checkout <hash noted in step 0>
sudo docker compose up -d --build
```

Then, **by hand** (whatever applies; "already exists" is normal):

```
sudo docker network connect paas-net tws-panel
sudo docker network connect --alias paas-stalwart --alias mail.<domain> paas-net paas-stalwart
sudo docker network connect paas-net paas-webmail
```

For each project (its web service; `sudo docker network inspect paas-proxy-<slug>` shows the name):

```
sudo docker network connect --alias <slug> paas-net <project-web-container>
```

On the Stalwart line repeat `--alias mail.<domain>` for each registered mail domain and the mail
server's hostname (it is by these names that projects find SMTP in the old version). If Stalwart is already on
`paas-net` without the aliases, first run `sudo docker network disconnect paas-net paas-stalwart`.

To verify: panel sign-in; `sudo docker network inspect paas-net --format '{{range .Containers}}{{.Name}}{{"\n"}}{{end}}'`
lists `tws-panel`, `paas-stalwart` and `paas-webmail` again; a project's SMTP and webmail respond.

To go back to the new version later: `sudo git checkout <branch noted in step 0> && sudo git pull` and the step 1
line. (While on a `checkout` of a hash, `git pull` does not work: that is expected.)

The `paas-panel`, `paas-mail-admin`, `paas-mail`, `paas-mailweb`, `paas-mailfront` and `paas-mail-<slug>` networks can stay: the old
version ignores them. To delete them later (only if they are empty): `sudo docker network rm paas-panel paas-mail-admin
paas-mail paas-mailweb paas-mailfront` and `sudo docker network rm $(sudo docker network ls -q --filter label=paas.mail.project)`.
The `paas-proxy-<slug>` networks only after reconnecting the projects to `paas-net`: `sudo docker network disconnect
paas-proxy-<slug> paas-caddy` and `sudo docker network rm paas-proxy-<slug>`.

Going back from a version with per-project networks to the one right before it (still with the shared `paas-mail`):
projects are only on `paas-mail-<slug>`, which that version does not know; their SMTP returns on each one's next
deploy (which attaches them to `paas-mail`), or by hand: `sudo docker network connect paas-mail <project-container>`.

Data: the migration does not touch volumes. The panel writes new files outside the projects' `src` folder
(`paas.canonical.json`, `paas.up.env`, `repo.git`); the old version ignores them. Note: projects that were already
updated by the new version have the `src` `.git` converted into a pointer to `repo.git`; the old version's git
follows that pointer, but **this was not tested** with the old version.

## What was not really tested

- None of these steps was run on a VPS or with real Docker (the developer's Docker Desktop became
  unresponsive and its network address pool is exhausted): the order of the `docker network connect/disconnect` commands, the
  migration on a live installation and the rollback were verified by reading the code and with Docker test doubles in the tests.
  Run the runbook first on a test server or in a window where a minute of instability is acceptable.
- A project's end-to-end SMTP through its email network and the real reading of Caddy's IPs for `trustProxy`.
- The migration to the per-project email network (`paas-mail-<slug>`, explicit subnet, `docker network connect` with
  the aliases and emptying `paas-mail`) was verified with Docker test doubles, not on a VPS.
- The real `docker compose` was used only for `config` (canonical model, round trip of the JSON written outside `src`);
  `up` of the canonical JSON was not run.
