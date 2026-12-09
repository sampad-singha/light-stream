# Staging on an Oracle Cloud free VM

A step-by-step guide to running the Streaming Service on one Oracle Cloud **Always Free** Arm VM
(2 OCPUs, 12 GB), for staging and testing. **Never production**: one VM, no backups, and Oracle
may reclaim it.

What you end up with:

```text
your laptop                                    Oracle VM (Ubuntu, Docker)
───────────                                    ──────────────────────────
npm run staging:push  ── code + .env.staging ─▶ builds the images, migrates, runs:
                                                 api, worker (FFmpeg), PostgreSQL, Redis
npm run staging:tunnel ═══ SSH tunnel ════════▶ api on 127.0.0.1:3000 (nothing public)
npm run console  ◀─── webhooks (through the tunnel)
browser: http://localhost:4200
      │ upload / play
      ▼
Cloudflare R2, Queue, KV (and the Worker, once you have a domain): unchanged
```

Only SSH (port 22) is reachable from the internet. The database passwords are generated on the
VM and never leave it. Main's private key stays on your laptop (the console runs there).

You run commands in two places. Each block says where:

- **Laptop**: PowerShell, in the repository folder (`d:\NestJS\light-stream`).
- **VM**: after `ssh light-stream-staging` (step 3), until you type `exit`.

## Before you start

- [ ] `.env.staging` is complete: `npm run check:staging` passes
      ([cloudflare-staging-setup.md](cloudflare-staging-setup.md)).
- [ ] Optional but useful: the console works locally first ([console.md](console.md)). Then any
      problem on the VM is about the VM, not the setup.
- [ ] An Oracle Cloud account with the Always Free tier. Create everything in your **home
      region** (the one you chose at sign-up): Always Free resources live only there.

## 1. Create the network (once)

The VM needs a network with internet access. Oracle's wizard makes one in a minute.

1. Open the Oracle Cloud console. In the **navigation menu** (☰, top left), select
   **Networking** → **Virtual cloud networks**.
2. Click **Start VCN Wizard**, choose **Create VCN with Internet Connectivity**, then click
   **Start VCN Wizard**.
3. Name it `light-stream-staging-vcn`. Leave everything else as it is.
4. Click **Next**, then **Create**, then **View VCN**.

The wizard makes a public and a private subnet. The VM goes in the **public** one.

## 2. Create the VM

In the **navigation menu**, select **Compute** → **Instances**, then click **Create instance**.
Fill the form from top to bottom:

| Section | What to set |
|---|---|
| **Name** | `light-stream-staging` |
| **Placement** | Any availability domain marked **Always Free Eligible** |
| **Image and shape** | Click **Edit**, then follow the two steps below the table |
| **Networking** | **Virtual cloud network**: `light-stream-staging-vcn`. **Subnet**: its **public** subnet. **Assign a public IPv4 address**: **Yes** |
| **Add SSH keys** | **Generate a key pair for me**, then click **Save Private Key** (and **Save Public Key**). **Do this before you click Create**: you can't download the key later |
| **Boot volume** | Choose to specify a custom boot volume size: **100** GB (the free limit is 200 GB in total). Leave the rest as it is |

The two steps under **Image and shape**:

1. **Shape first.** Click **Change shape**, then select **Virtual Machine** → **Ampere** →
   **VM.Standard.A1.Flex**. Set **OCPU** to **2** and **Memory (GB)** to **12**, then click
   **Select Shape**.
2. **Then the image.** Click **Change image**, select **Ubuntu**, then **Canonical Ubuntu
   24.04**. Pick the normal one, not "Minimal". Confirm.

Click **Create**. The instance shows **Provisioning**, then **Running** after a few minutes.
Give Ubuntu another minute or two to boot.

On the instance's page, copy the **Public IPv4 address** (four numbers, like
`140.238.12.34`). The username for Ubuntu is always `ubuntu`.

> **"Out of host capacity"?** Oracle has no free Arm VMs left in that availability domain right
> now. Pick another availability domain, or try again later (Oracle's own advice).

## 3. Connect from your laptop (once)

Windows 11 has SSH built in.

**Laptop**, in PowerShell. Replace the file name with the one you downloaded:

```powershell
New-Item -ItemType Directory -Force "$HOME\.ssh" | Out-Null
Move-Item "$HOME\Downloads\ssh-key-2026-12-08.key" "$HOME\.ssh\light-stream-staging.key"
# ssh refuses a private key that other Windows users can read: make it yours only
icacls "$HOME\.ssh\light-stream-staging.key" /inheritance:r /grant:r "${env:USERNAME}:R"
notepad "$HOME\.ssh\config"
```

Notepad opens (say **Yes** if it offers to create the file). Paste this, put your VM's IP on the
`HostName` line, and save:

```text
Host light-stream-staging
    HostName 140.238.12.34
    User ubuntu
    IdentityFile ~/.ssh/light-stream-staging.key
    ServerAliveInterval 30
```

Now connect:

```powershell
ssh light-stream-staging
```

The first time, it asks `Are you sure you want to continue connecting`: type `yes`. You
should see a welcome message and a prompt like `ubuntu@light-stream-staging:~$`. You're on the
VM.

## 4. Prepare the VM (once)

**VM**: update Ubuntu, install Docker, and allow the `ubuntu` user to use it:

```bash
sudo DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -y update
sudo DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -y upgrade
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker ubuntu
sudo reboot
```

The reboot disconnects you. Wait a minute, then reconnect from the **laptop** and check Docker:

```powershell
ssh light-stream-staging
```

```bash
docker run --rm hello-world     # should print "Hello from Docker!"
exit
```

That's all the VM needs. Don't open any port in Oracle's security lists or the VM's firewall:
nothing here needs one.

## 5. Check `.env.staging` for the VM

The same `.env.staging` that works on your laptop works on the VM: `npm run staging:push`
copies it. Until Main and a domain exist, these lines should read:

```ini
WEBHOOK_URL=http://localhost:4200/webhooks/streaming   # the console, through the tunnel
DELIVERY_BASE_URL=http://127.0.0.1:8787                 # without a domain: the console's edge
CHECK_LMS_ORIGIN=http://localhost:4200
PIPELINE_VIDEO_ENABLED=true
```

`DATABASE_URL` and `REDIS_URL` don't matter on the VM: it has its own PostgreSQL and Redis,
with passwords generated there. With a domain and the Worker deployed (setup doc §9), use
`DELIVERY_BASE_URL=https://media-staging.<your-domain>` instead.

## 6. Deploy

**Laptop.** First stop anything that runs the staging **worker** on your laptop: only one
worker may pull from the staging queue.

```powershell
npm run staging:push
```

It checks `.env.staging` (no empty lines, every value valid), uploads the code and the env
file, then on the VM: builds the images, starts PostgreSQL and Redis, applies the migrations,
and starts the api and the worker. **The first run takes 10–20 minutes** (building on 2 Arm
cores). Later pushes reuse the cached layers and are much faster.

It ends with a table like this. `api` and `worker` must say `healthy`:

```text
NAME                          STATUS
light-stream-staging-api-1      Up 20 seconds (healthy)
light-stream-staging-worker-1   Up 20 seconds (healthy)
light-stream-staging-postgres-1 Up 1 minute (healthy)
light-stream-staging-redis-1    Up 1 minute (healthy)
```

## 7. Test it from the browser

**Laptop**, two terminals:

```powershell
npm run staging:tunnel      # terminal 1: keep it open while you test
```

```powershell
npm run console             # terminal 2
```

Open <http://localhost:4200>. The header should show the api, the worker and the edge as up.
The page is the same as in local testing, but now the work happens on the VM. Start with a
short video (1–2 minutes): 2 Arm cores transcode slowly, and a long lecture takes hours. Then go
through the checks in [console.md](console.md) ("What to check").

## Everyday commands (laptop)

| Command | What it does |
|---|---|
| `npm run staging:push` | Deploy your current code and `.env.staging` again (data and passwords stay) |
| `npm run staging:tunnel` | Open the tunnel for the console (Ctrl+C closes it) |
| `npm run staging:status` | Containers, memory and disk of the VM |
| `npm run staging:logs` | Live logs of the api and the worker (`-- worker` for one; Ctrl+C stops) |
| `npm run staging:stop` / `staging:start` | Stop or start the api and the worker |
| `ssh light-stream-staging` | A shell on the VM |

On the VM, by hand:

```bash
cd ~/light-stream
docker compose -f docker-compose.staging.yml --env-file ~/light-stream-config/compose.env ps
```

Where things are on the VM:

- `~/light-stream`: the code, replaced on every push.
- `~/light-stream-config/app.env`: your `.env.staging`.
- `~/light-stream-config/compose.env`: the generated database and Redis passwords.
- The database, Redis and the worker's scratch space are Docker volumes.

The two config files are readable by `ubuntu` only; never copy them anywhere else.

## Rules to keep in mind

- **One worker per queue.** Don't run the staging worker on your laptop while the VM's runs.
  `npm run check:staging` pulls from the same queue: run `npm run staging:stop` first and
  `npm run staging:start` after.
- **Webhooks need the tunnel** while `WEBHOOK_URL` points at the console. They wait and retry
  while it's closed, and arrive once you open it again.
- **Oracle may reclaim an idle VM.** Its docs say an Always Free instance can be reclaimed if,
  over 7 days, CPU use (95th percentile), network use and, for Arm, memory use all stay under
  20%. Everything on the VM can be rebuilt with steps 4 and 6. The files in R2 stay, but the
  staging database's rows would be lost.
- **Nothing public.** The api, the health ports, PostgreSQL and Redis listen on `127.0.0.1`
  only. Don't change that or open ports. Main gets access through a Cloudflare Tunnel (below).

## When Main's team is ready

Main must reach the api over HTTPS, and the LMS must play videos from the real edge. Both need a
domain on your Cloudflare account.

1. **The Worker**: deploy it on `media-staging.<your-domain>` and set
   `DELIVERY_BASE_URL` (setup doc §9).
2. **A Cloudflare Tunnel to the api**: in the Cloudflare dashboard, create a tunnel with the
   **cloudflared** connector. Cloudflare shows a **token**: it's a secret.
   - Copy it into the VM's `~/light-stream-config/compose.env` with `nano`, as
     `CLOUDFLARE_TUNNEL_TOKEN=…`. Never put it in chat or git.
   - In the tunnel, publish `streaming-staging.<your-domain>` with the service `http://127.0.0.1:3000`.
   - Start the connector on the VM:
     ```bash
     cd ~/light-stream
     docker compose -f docker-compose.staging.yml --env-file ~/light-stream-config/compose.env --profile tunnel up -d cloudflared
     ```

   Cloudflare's guide: [Set up Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/get-started/).
3. **Point the service at Main** in `.env.staging`, then run `npm run staging:push`:
   - `WEBHOOK_URL`: Main's staging webhook URL.
   - The LMS origin goes in the R2 CORS rule and the Worker's `ALLOWED_ORIGINS` (setup doc §2, §9).
4. **Give Main's team** what they need, through a password manager or their secret store, never
   chat or email:
   - the api URL: `https://streaming-staging.<your-domain>/internal/v1`;
   - their service-token private key and key id (`.keys/staging/service-auth/`);
   - the webhook key id and secret (`WEBHOOK_SIGNING_*`).

## Troubleshooting

| You see | Do this |
|---|---|
| `Out of host capacity` when creating the VM | Another availability domain, or try later |
| `UNPROTECTED PRIVATE KEY FILE` | Run the `icacls` line of step 3 again |
| `Permission denied (publickey)` | Wrong key file or user: check `IdentityFile` and `User ubuntu` in `~/.ssh/config` |
| `ssh: connect to host … timed out` | The VM is stopped, the IP changed, or it's not in the **public** subnet |
| `Docker isn't usable by ubuntu` during a push | Step 4: `sudo usermod -aG docker ubuntu`, then reconnect |
| The push stops at "has empty lines" or "would not start the service" | Fix the named lines in `.env.staging`, push again |
| The push stops after "Starting the api and the worker" | `npm run staging:logs`: the first error line says why (often a value in `.env.staging`) |
| `Address already in use` from `staging:tunnel` | Something on the laptop uses port 3000, 3001 or 4200: stop the local api, worker or e2e stack |
| The console shows the api as down | `staging:tunnel` isn't running, or the api is stopped (`staging:status`) |
| No webhooks in the console | The tunnel was closed. They arrive once it's open again |
| An upload fails in the browser (CORS) | The R2 CORS rule must list `http://localhost:4200` (setup doc §2) |
| The build fails downloading packages (`npm ci`, network errors) | **VM**: `sudo systemctl restart docker`, then push again (Docker's firewall rules were reset) |
| The VM's disk is full (`staging:status`) | **VM**: `docker system prune -f` (old images and build cache; data volumes stay) |

## Removing it

In the Oracle console: **Compute** → **Instances** → your instance → **Terminate**, and choose
to delete its boot volume too. Delete the VCN afterwards if you don't need it. The files in R2
stay until you delete them.
