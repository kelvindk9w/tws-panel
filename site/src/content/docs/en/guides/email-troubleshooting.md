---
title: "My app's email did not arrive"
description: "How to find out why a project's email did not arrive: refused attempts, the Why nothing arrived card, the connection test and the Laravel cases (queue without a worker, MAIL_MAILER=log, LOG_CHANNEL)."
sidebar:
  label: "Email did not arrive"
---

When the app says it sent an email and it never shows up, the panel shows what the mail server saw. Open the
project, **Sends** tab (and **Email** for the connection test). For all projects at once use **Email → Sends →
Outgoing**.

## 1. Check the app's last attempt

On the project's **Sends** tab, **Last connection attempt from the app** shows when the app last talked to the
mail server and whether it was accepted or refused. **Never seen** means the mail server logged no attempt at
all: the app is not reaching it (wrong variables, email turned off, project not restarted).

## 2. Refused attempts

The **Refused attempts** section lists what the server refused **before** accepting a message: wrong password,
a temporary ban for too many attempts, TLS failure, sender not allowed, sending limit. Each row shows the time,
the reason and the login used. Only attempts **coming from the internal network** (the project's app or the panel itself) with the project
mailbox login appear on the project: wrong passwords that came from the internet, from bots, are never blamed on
the app. They show up on the global **E-mail > Envios > Saídas** page, in a separate list called **External
attempts**. The "Test connection from the app" button does not count as an app attempt. TLS refusals carry no
login and appear only on the global page.

Click the date of an attempt to open its **details**: reason, what to do, login, project, origin (internal network
or internet) and the submission listener that refused it. Because the attempt was refused before the message entered the
queue, there is no recipient or delivery response: those exist only for accepted sends, in the sends section above.
Attempts are kept for **30 days** (up to 300 a day per project, and one per minute for the same reason and login);
the list shows the 50 most recent and counts the total. If saving fails, the attempt is saved again on the next round
(up to 5 rounds; then the panel gives up and logs it). If the panel cannot read the sending mailboxes, it uses the last
list it read to tie the attempt to a project; with no list at all, the attempt is kept without a project. The "Test
connection from the app" button is recognised only while the panel stays up: after a restart, a refusal caused by the
test may show up as an app attempt.

| Reason | What to do |
| --- | --- |
| Username or password refused | The password the app uses does not match the mailbox on the server. In **E-mail**, use **Sync with the mail server** (or reset the mailbox password) and restart the project. Also check `MAIL_USERNAME` and `MAIL_PASSWORD` (or link them to the panel's email, below). |
| TLS connection did not complete | The app does not trust the mail server certificate, or uses an old TLS version. Use host `mail.<your domain>` on port 587 with STARTTLS. |
| Sender not allowed | The `MAIL_FROM_ADDRESS` address does not belong to the project's mailbox. Use the mailbox address. |
| Not authenticated | The app tried to send without a username and password. |

Did the app get `550 5.7.1` with a reason about the `From` or `Sender` header? The server checks the message
itself: the `From` address (and `Sender`, if present) must be the same address the app sends from, and that
address must be the mailbox or one of its aliases. Make the app use `MAIL_FROM` in the `From` header and as the
envelope sender (see [Project email](prepare-project.md#project-email)); to let the recipient reply to someone else,
such as a contact form visitor, use the `Reply-To` header instead of `From`. This refusal happens after the message
was already announced to the panel, so it does not appear in this list: the send shows up in the sends section
without a delivery result and ends as **Unconfirmed**.

## 3. Why nothing arrived?

With no sends in the last 24 hours, the **Sends** tab shows the **Why nothing arrived?** card with whatever
applies to the project:

- the project's email is off, or the mailbox has no password;
- the **test inbox** is on: the messages are there, they were not delivered;
- email was turned on or changed but the project was **not redeployed**;
- `MAIL_MAILER` is `log` or `array`: Laravel only writes the email to a file or discards it;
- `MAIL_HOST`, `MAIL_USERNAME` or `MAIL_PASSWORD` are not linked to the panel's SMTP (in **Email → Link
  variables**, link them to `SMTP_HOST`, `SMTP_USER` and `SMTP_PASS`);
- the **queue without a worker** (item 5);
- the server refused recent attempts (item 2).

## 4. Test the connection from the app

On the project's **Email** tab, **Test connection from the app** follows the same path as the app: it connects
to `mail.<your domain>:587`, runs STARTTLS with **certificate verification** and logs in with the project's
mailbox. It sends no message and never shows the password. It stops at the first failing step and explains why.
The test runs in the panel itself, which sits on the same Docker network as the projects; a network rule that
exists only inside the app's container is not covered.

## 5. Laravel: queue without a worker

If `QUEUE_CONNECTION` is not `sync` (for example `database` or `redis`; the Laravel 11 default is `database`)
and no process runs `queue:work`, `queue:listen` or `horizon`, the panel warns **We could not
find a queue worker — queued e-mails and jobs may stay stuck**. The search is static (compose files, Dockerfiles,
supervisor configs and scripts, including subfolders such as `docker/` and `scripts/`, and the values set in
`environment:`, `env_file` and Dockerfile `ENV`), so a worker started some other way is not seen. Without a worker
the emails sit in the jobs table. Two fixes:

1. Set `QUEUE_CONNECTION=sync` in the project Variables (sends during the request: simplest, slower for the
   user).
2. Add a worker service to `docker-compose.yml`:

```yaml
services:
  worker:
    build: .
    command: php artisan queue:work --sleep=3 --tries=3 --max-time=3600
    restart: unless-stopped
    depends_on:
      - app
```

Use the same image and variables as the app service. Containers get the project variables on the next
deploy.

## 6. Laravel: `LOG_CHANNEL=stderr`

By default Laravel writes errors to `storage/logs/laravel.log` inside the container, and the project's **Logs**
tab cannot see them. Set `LOG_CHANNEL=stderr` in the Variables and exceptions show up in the Logs tab. This is
only a suggestion, not an error.

## The mail server restarted on its own

The mail server container (`paas-stalwart`) has a 1 GiB memory cap. If it goes past that (an attack that tries to
exhaust memory over IMAP, for example), the system stops only that container and Docker starts it again right away.
Messages and mailboxes are kept; connected clients just reconnect. Without the cap, the same attack could leave the
whole VPS out of memory, taking the panel and the projects down with it.

To check whether that happened, run on the VPS:

```bash
docker inspect -f '{{.State.OOMKilled}} {{.RestartCount}} {{.HostConfig.Memory}}' paas-stalwart
```

`true` as the first value means the last stop was caused by running out of memory. If it happens under normal use,
not during an attack, open an issue with the number of mailboxes and the message volume.

## The mail server was updated (v0.11 to v0.15)

Since panel version 0.2.0, the mail server runs Stalwart 0.15.5, which brings Stalwart's own security fixes. If you
already had mail running, the panel switches on its own, on the first sync after the update (about 1 minute after the
panel starts) or when you click **Start server**:

1. it downloads the new version before stopping anything;
2. it checks that there is disk space for a copy of the data;
3. it stops the server, copies its whole folder (configuration and data) to the `paas_stalwart_data_copia_v0_11`
   volume, checks the copy (files, bytes and the date of each file), flushes it to disk and only then marks the copy as
   complete;
4. it starts the new version, which converts the data on its first start, and then writes back the mailbox display
   names, asks the server to rebuild the search index (without it, webmail search would not find older messages) and
   recalculates the used quota of each mailbox.

During the switch, mail is down: a few minutes, longer when a lot of mail is stored. Whoever sends a message in that
time has it retried by their own server. The **Email** page says it is updating. If the panel or the VPS restarts in
the middle, the panel resumes the switch on its own at the next sync, or starts the previous version again if it
cannot go on.

If the switch cannot be done, the page shows the reason and what to do. Without disk space, or when the new version
cannot be downloaded, the server stays on the previous version, working, and the panel tries again later. If the copy
fails, the partial copy is discarded and the old server runs again. If the copy finished and what failed was the
container swap (before the old server was removed), the complete copy is kept and the old server runs again. With the
server stopped, **Start server** always leaves it running: if the switch cannot be done, it starts on the previous
version and the page says the update is still pending, with the reason. The mail backup keeps working while the
server is on the previous version. The panel never deletes the copy;
after a few days with mail working, you can remove it to free space:

```bash
sudo docker volume rm paas_stalwart_data_copia_v0_11
```

**Email backup made before version 0.2.0, restored after the update:** its data is in the previous version's format.
The panel recognizes this during the restore and runs the same end of the update (waits for the conversion and redoes
display names, spam rules, search index and quota). Without the mail server created, this happens on **Start
server**. Details in [Restore on a new VPS](restore-new-server.md#if-something-fails).

### Going back to the previous version

Only if the new version does not start and there is no fix. You lose what the server received **after** the switch,
because the copy is from before. The panel goes back too, because the new panel does not operate the old server. On
the VPS:

```bash
# 1. the copy must have the complete marker (files, bytes and signature checked); without it, stop here
sudo docker run --rm --network none -v paas_stalwart_data_copia_v0_11:/copia:ro --entrypoint sh \
  stalwartlabs/mail-server:v0.11.8@sha256:a5ce0615640b29a01c0a55b9fff6dd2c9dfa261ec87862c22e4db7e0254cdb1f \
  -c 'cat /copia/COPIA-COMPLETA && ls /copia/stalwart-mail/data | head'

# 2. panel back on the version it had before the update (the previous commit shows in the reflog)
cd /opt/tws-panel && sudo git reflog | head
sudo git checkout -B main <previous-commit> && sudo docker compose up -d --build

# 3. remove the new mail server (the data volume stays)
sudo docker rm -f paas-stalwart

# 4. keep the converted data in a separate volume and put the copy's data back
sudo docker volume create paas_stalwart_data_v0_15
sudo docker run --rm --network none -v paas_stalwart_data:/dados -v paas_stalwart_data_v0_15:/migrados \
  -v paas_stalwart_data_copia_v0_11:/copia:ro --entrypoint sh \
  stalwartlabs/mail-server:v0.11.8@sha256:a5ce0615640b29a01c0a55b9fff6dd2c9dfa261ec87862c22e4db7e0254cdb1f \
  -c 'test -f /copia/COPIA-COMPLETA && cp -a /dados/. /migrados/ && find /dados -mindepth 1 -delete && cp -a /copia/stalwart-mail/data/. /dados/ && echo pronto'
```

Then, on the **Email** page, click **Start server** (the previous panel creates the server on version 0.11.8 with the
data back) and **Sync with the mail server**. Check that the page shows version 0.11.8, that mailboxes log in to the
webmail and that a test email goes out. The `paas_stalwart_data_copia_v0_11` and `paas_stalwart_data_v0_15` volumes
stay until you decide to delete them.

**What if the panel is updated again later?** The switch runs again on its own. Before converting, the panel compares
the stored copy with the current data: since the server received mail after going back, they no longer match, and the
panel **deletes the old copy and copies again** the current data. To keep the copy from before the first switch, copy
it to another volume before updating the panel:

```bash
sudo docker volume create paas_stalwart_data_copia_v0_11_antiga
sudo docker run --rm --network none -v paas_stalwart_data_copia_v0_11:/de:ro -v paas_stalwart_data_copia_v0_11_antiga:/para \
  --entrypoint sh stalwartlabs/mail-server:v0.11.8@sha256:a5ce0615640b29a01c0a55b9fff6dd2c9dfa261ec87862c22e4db7e0254cdb1f -c 'cp -a /de/. /para/ && echo pronto'
```

## Server logs

If the problem looks like the mail server or the proxy, see [Server logs](server-logs.md).
