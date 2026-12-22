**English** · [한국어](README.ko.md) · [日本語](README.ja.md) · [简体中文](README.zh-CN.md)

# NASlack

**A self-hosted Slack alternative that runs on a Mac mini — messenger, NAS, meetings and search that actually finds things.**

🌐 **[Website](https://naslack.spade6.dev/)** · **[Product tour](https://naslack.spade6.dev/#tour)** · **[Download apps](https://naslack.spade6.dev/#apps)**

NASlack turns one Mac mini into your team's messenger, file drive (NAS), video meeting server and search engine. Everything stays on a disk you own. It is free to use, with unlimited users, and the source code is public.

---

## Why NASlack

| With Slack | With NASlack |
|---|---|
| Videos buffer and load slowly. | Uploaded videos are encoded with the Mac's hardware encoder (VideoToolbox) into **multi-bitrate HLS**. They start playing right away over your office network. |
| Search only matches words typed in messages. You can't find what someone said in a recording, wrote on a whiteboard photo, or showed in a video. | **Multimodal semantic search.** EmbeddingGemma 2 runs locally on the Mac mini (via Ollama) and indexes text, documents, photos, scans, audio and video by meaning. Keyword search runs alongside it. |
| The free plan hides history older than 90 days. Paid plans charge per seat, every month. | Your history is yours, forever. No seat pricing. All features are free. |
| Files and conversations live on someone else's cloud, with limited storage. | Everything lives on your own disks. The same machine is your office NAS, with RAID, SMB and an S3-compatible API. |

## Features

**Messenger**
- Channels, threads, DMs, mentions, reactions, pins and saved items.
- Slack-style search filters: `in:#channel` `from:@person` `has:image` `before:` `after:` `on:`.
- **Slack migration**: import a Slack export ZIP (users, channels, DMs, threads, reactions, attachments). Invite links hand each old account over to its owner.

**Search**
- One search box for messages, files on the drive, meeting minutes, tasks and calendar events.
- Finds text inside PDF, Word, PowerPoint, Excel, Korean HWP/HWPX, photos and scanned documents (OCR), audio recordings and videos.
- Search by image, and get an AI answer built from your own data (RAG).
- Results respect permissions on channels, drives, meetings and projects.

**Video and meetings**
- Videos stream instantly as HLS, encoded on your Mac's hardware.
- Video meetings with the Mac mini as the SFU (mediasoup). Record the screen, audio only, or minutes only.
- Speaker-separated transcripts, and optional minutes written by an LLM.
- Guests without an account can join by link, through a waiting room.
- Retention settings delete old recordings automatically.

**Drive / NAS**
- Personal and team drives, share links and trash.
- Files dropped in over SMB are indexed automatically.
- **S3-compatible API** with per-user API keys (aws CLI, rclone, SDKs).
- Disk and RAID management: mirrors, RAID-Z2 via OpenZFS, RAID 10. SMART monitoring and daily database backups.

**Work**
- Calendar (ICS feeds, two-way Google Calendar sync), project kanban, attendance and leave requests.

## How search works

NASlack runs **hybrid search**. Every message and file is split into chunks and embedded with **EmbeddingGemma 2**, which runs on the Mac mini through **Ollama**. Vectors are stored in SQLite with **sqlite-vec**. Next to that, **SQLite FTS5 with a trigram tokenizer** handles keywords, so short Korean, Japanese and Chinese words still match.

Images get image embeddings, and the text in photos and scanned PDFs is read with **macOS Vision OCR**. Audio gets audio embeddings plus a timestamped transcript from **whisper.cpp** (Metal GPU), so you can search for what was said. Videos are split into keyframes and audio, and a result jumps straight to that moment in the video.

Photo and voice embeddings tend to look a little similar to every query. To keep unrelated photos and recordings out of your results, NASlack applies **relevance calibration**: it compares each result with a typical chunk of the same kind and only shows results that stand clearly above it. Matching keywords add a bonus on top. The defaults were tuned on a real evaluation set and can be adjusted in the admin settings.

If Ollama is off, keyword search keeps working. Embeddings catch up automatically once the model is back.

## Quick start

You need a Mac (Apple Silicon recommended), [Homebrew](https://brew.sh), the Xcode Command Line Tools (`xcode-select --install`) and about 10 GB of free disk space. In Terminal on the Mac mini:

```bash
git clone https://github.com/HyeokjuJang/naslack.git
cd naslack
scripts/setup-mac.sh           # installs ffmpeg, Ollama, whisper.cpp, Node, pnpm and the models, then builds
scripts/install-launchd.sh     # starts NASlack now and at every login
```

Open `http://<mac-mini-ip>:8787`. On your first visit you create the company and the admin account. To run it in the foreground instead of installing auto-start, use `pnpm start`.

**Update** with `scripts/update.sh`. It backs up the database, pulls the latest source, rebuilds and restarts. No license is needed.

### Let an AI agent install it

Open a coding agent that can run commands on the Mac mini (Claude Code, Codex, …) and paste this:

```text
Install NASlack (a self-hosted team messenger, NAS and meeting server) on this Mac and get it running.

1. Check for the Xcode Command Line Tools and Homebrew. If either is missing, or anything needs sudo or a password, give me the exact command to run myself and wait.
2. Clone https://github.com/HyeokjuJang/naslack.git into ~/naslack. If it is already there, do not overwrite it; continue from its current state. Read README.md and docs/guide.ko.md (Korean).
3. Run scripts/setup-mac.sh. Downloads are about 2 GB, so allow plenty of time. If it fails, read the error, fix the cause and run it again; it is safe to repeat. Report every warning it prints.
4. Make sure ports 8787, 9000 and 40000 are free. If another program uses one, ask me; do not stop it.
5. Run scripts/install-launchd.sh, then confirm that http://localhost:8787/api/health returns "ok":true. If not, read data/logs/server.err.log and fix it.
6. Tell me the http://<LAN IP>:8787 address to open. I will create the admin account myself; do not create it or ask for my password.
7. Then ask how we will use it: office only, Tailscale, Cloudflare Tunnel or port forwarding, and whether we need phones or video meetings (these need HTTPS). Explain the steps for my choice and make changes only after I agree.

Rules: never format disks, create RAID volumes, delete existing data, or change router, firewall or macOS security settings. Do not edit NASlack's source code. Finish with a short summary: what was installed, the address, how to update (scripts/update.sh), and anything left to do.
```

**HTTPS.** Browsers only allow camera and microphone on `https://` or `localhost`, and phones need a trusted certificate to install the app and receive push notifications.

```bash
HTTPS=1 pnpm start                                           # self-signed certificate → https://<ip>:8443
TLS_CERT=cert.pem TLS_KEY=key.pem HTTPS_PORT=443 pnpm start  # mkcert / Tailscale / Let's Encrypt certificate
```

For access from outside the office you can choose office-only, port forwarding, Cloudflare Tunnel or Tailscale. The admin screen walks you through it with your Mac's real addresses.

📖 The full install and operations guide (RAID, OpenZFS, backups, S3 API, meetings network, AI settings) is in [docs/guide.ko.md](docs/guide.ko.md). It is currently written in Korean.

## Mobile and desktop apps

- **Web app (PWA)**: install NASlack from the browser on any phone or computer. Web push notifications are sent directly by your own server, for free.
- **iOS and Android app**: the official NASlack app on the App Store and Google Play. Its source is not part of this repository.
- **Desktop app** for macOS and Windows (Tauri).

## Pricing

Every NASlack feature and the official apps are free, for any number of users. You only need a subscription for **push notifications in the official iOS/Android app**.

| On your phone | Using it | Push notifications |
|---|---|---|
| Web app (PWA, installed from the browser) | Free | **Free, unlimited** |
| Official iOS / Android app | Free | **Needs a subscription** (Team or Business) |

Without a subscription the official app still gives you chat, drive, search and the rest, and new messages appear in real time while it is open. Notifications that arrive while the app is closed have to come from the app's publisher, because that is all Apple and Google accept, so they go through the NASlack push relay. The subscription pays for that service.

| | Free | Team | Business |
|---|---|---|---|
| Price | $0 | **$3.99 / month** or **$29.99 / year** | **$9.99 / month** or **$89.99 / year** |
| All features, unlimited users | ✅ | ✅ | ✅ |
| Web / PWA push (sent by your own server) | ✅ unlimited | ✅ unlimited | ✅ unlimited |
| Official app push (iOS / Android) | — | **50,000 per month** (about 10 people) | **150,000 per month** (about 50 people) |

- Each push delivered to one device counts as one notification. 50,000 a month works out to about 160 notifications per person per day for 10 people.
- One subscription covers one NASlack server: all of its users and devices.
- The counter resets on the 1st of every month (UTC).
- If you reach the limit, app push pauses until next month. Web push and real-time updates inside the app keep working.
- You subscribe **inside the NASlack mobile app** through the App Store or Google Play. It works worldwide, in your local currency, and the store handles taxes. Cancel any time from your App Store or Google Play subscription settings.

## Activating official app push

1. Open the NASlack app → **More** (더보기) → **Official app push** (공식 앱 알림) → choose a plan and pay with the App Store or Google Play.
2. The app shows an **activation code** such as `NSP-7K2Q-M9XD-4HTR-PW3C`, with a copy button. If you are signed in as an admin, **Apply to this server** does step 3 for you.
3. Otherwise, on the web: **Admin → App push** (관리 → 앱 알림) → paste the code → **Save**.
4. Lost the code? Tap **Restore purchases** in the app and the same code comes back.

> The NASlack interface is currently in Korean, so the Korean menu labels are shown in parentheses.

## Phone notifications for free

You don't have to buy anything to get push notifications on phones. Install the web app (PWA) and your server sends web push directly, with no relay and no limit.

## Architecture

| Directory | What it is |
|---|---|
| `server/` | Fastify 5 + better-sqlite3 + sqlite-vec (vectors) + FTS5 (keywords) + mediasoup (SFU) + ffmpeg |
| `web/` | React 19 + Vite + Tailwind v4 web app |
| `app/` | Desktop app (Tauri 2) |
| `push-relay/` | App push relay (Cloudflare Worker, APNs / FCM) |
| `update-server/` | Signed update server (Cloudflare Worker) |
| `site/` | Website at naslack.spade6.dev (Cloudflare static Worker) |
| `scripts/` | Mac mini setup (`setup-mac.sh`) and auto-start (`install-launchd.sh`), updates (`update.sh`) |
| `shared/` | Code shared by the Workers (license verification) |
| `tools/` | Release tooling |

## Privacy

- Your messages, files and recordings stay on your own machine.
- Search models (EmbeddingGemma 2, whisper.cpp, macOS Vision) run locally on the Mac mini.
- App push content is **end-to-end encrypted** with a key unique to each device. The relay only forwards ciphertext and stores no message content, tokens or logs.

## License

NASlack is **free and source-available** under the [PolyForm Shield License 1.0.0](LICENSE). It is not an OSI "open source" license. In plain words:

- ✅ You may use, modify and self-host NASlack for free, including inside your company.
- ❌ You may not sell NASlack, or offer it (or a fork of it) as a product or service that competes with NASlack.

The [LICENSE](LICENSE) file is the binding text.

## Contributing

Issues and pull requests are welcome. Bug reports, ideas and translations all help.
