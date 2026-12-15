# Media worker

This is the service that **stores and shows images** for the app: for example, the cover image
and icon of an Interest Group (IG).

It runs on **Cloudflare** (a cloud company), not on the backend server. Images are kept
in Cloudflare's file storage, called **R2**.

> **In one sentence:** the backend says *who* may upload an image, and this service checks the
> image, makes it smaller, saves it and shows it to people.

---

## Contents

1. [Words used in this guide](#1-words-used-in-this-guide)
2. [How it works](#2-how-it-works)
3. [Quick start: what you need to do](#3-quick-start-what-you-need-to-do)
4. [The keys and settings](#4-the-keys-and-settings)
5. [How to make the keys](#5-how-to-make-the-keys)
6. [Setup, step by step](#6-setup-step-by-step)
7. [Deploy (put it online)](#7-deploy-put-it-online)
8. [Test that everything works](#8-test-that-everything-works)
9. [Everyday commands](#9-everyday-commands)
10. [If something goes wrong](#10-if-something-goes-wrong)
11. [Changing a key later](#11-changing-a-key-later)
12. [For developers: technical reference](#12-for-developers-technical-reference)

---

## 1. Words used in this guide

You don't need to know these beforehand. Come back here whenever a word is unclear.

| Word | What it means |
|---|---|
| **Backend** | The main app server (Django). It knows the users, IGs and permissions. |
| **Frontend** | The website that people open in the browser. |
| **Worker** | A small program that runs on Cloudflare's servers. **This repository is the worker.** |
| **R2** / **bucket** | Cloudflare's file storage. A *bucket* is one storage folder. Ours is **private**: only the worker can open it. |
| **Deploy** | Putting the latest code online so people can use it. |
| **Wrangler** | Cloudflare's command-line tool. We use it to deploy the worker. |
| **CLI** | Command-line interface: typing commands in a terminal (Git Bash, PowerShell, Terminal). |
| **CI/CD** | GitHub deploying automatically after a push. **Optional** for this project. |
| **`.env` file** | A text file on your computer that holds settings as `NAME=value` lines. It is never committed to git. |
| **Secret** | A setting that must stay private, like a password. |
| **Key pair** | Two linked keys: a **private key** (kept secret, used to *sign*) and a **public key** (safe to share, used to *check* a signature). |
| **Upload pass** | A short-lived permission slip (5 minutes) that the backend gives the browser to upload **one** image. Technically it is a signed JWT, also called a *grant*. |
| **JWT** | A standard format for signed tokens, like a ticket with a tamper-proof stamp. |
| **Media id** | The public name of an image, like `med_Q8vK2…`. It is the only thing the browser sees. |
| **Domain** | A web address such as `media.example.org`. |
| **Cache** | A saved copy kept close to the user, so the image loads fast the next time. |
| **dev / production** | Two separate copies of everything: **dev** for testing, **production** for real users. They use **different keys**. |

---

## 2. How it works

### The short version

```
 ① Browser ──"may I upload?"──────▶ Backend    → gives an upload pass (valid 5 minutes)
 ② Browser ──sends the image──────▶ Worker     → checks it, makes it smaller, saves it in R2
 ③ Worker  ──"it's saved"─────────▶ Backend
 ④ Browser ──saves the IG─────────▶ Backend    → links the image to the IG
 ⑤ Anyone  ──opens the image──────▶ Worker     → shows it (fast, from the cache, after the first time)
 ⑥ Backend ──every 30 minutes─────▶ Worker     → deletes images nobody uses
```

Three important ideas:

- **The image never goes through the backend.** The browser sends it straight to the worker.
- **The browser can't cheat.** The upload pass is signed by the backend, and the worker checks the
  signature. A user can't change where the image is saved, or how big it can be.
- **Storage paths are hidden.** People only ever see a media id, never where the file is stored.

### The full story (example: an admin changes an IG cover)

1. **The admin picks an image**, for example `cover.png` (2 MB), on the IG settings page.
2. **The website asks the backend for permission.** It sends this, together with the user's login:
   ```http
   POST /api/v1/media/uploads/
   Authorization: Bearer <login token>

   {"purpose": "ig_cover", "target_id": "<IG id>", "content_type": "image/png", "size_bytes": 2097152}
   ```
   No image is sent yet. For a brand-new IG, `target_id` is left out.
3. **The backend checks** that:
   - the user is allowed to edit this IG (an admin, or this IG's lead);
   - the file is a JPEG, PNG or WebP;
   - it is 5 MB or less;
   - the user has fewer than 20 unfinished uploads.
4. **The backend makes a record** for the image, with a media id (`med_Q8vK2…`), an upload id
   (`upl_H3pZ…`) and the status **PENDING** ("waiting for the upload"). The backend also decides
   where the file will be saved: `interest_group/cover/7f3a9c….webp`.
5. **The backend makes an upload pass.** It is valid for **5 minutes** and signed with the
   backend's **private key**. The pass says which image this is, how big it may be, and its largest
   side (2000 px). It also holds the storage path, **encrypted**, so nobody can read it or change it.
6. **The backend sends the pass to the website:**
   ```json
   {
     "hasError": false, "statusCode": 200, "message": {"general": []},
     "response": {
       "media_id": "med_Q8vK2…",
       "upload_id": "upl_H3pZ…",
       "upload_url": "https://media-worker.example.org/v1/uploads/upl_H3pZ…",
       "upload_token": "eyJhbGciOiJFUzI1NiIs…",
       "expires_in": 300,
       "max_bytes": 5242880,
       "uploads": [ { …the same fields… } ]
     }
   }
   ```
7. **The website sends the image to the worker** (`PUT upload_url`), with the pass in the header
   `Authorization: Bearer <upload_token>`. The user's login is **not** sent to the worker.
8. **The worker checks the pass** using the backend's **public key**. The worker can check a pass
   but can never make one. It also checks that the pass hasn't expired and belongs to this upload.
9. **The worker checks the image.** It must be 5 MB or less, counted while the file arrives. It
   must really be a JPEG, PNG or WebP: the worker looks at the file's content, not its name. It
   must open correctly and be at most 8192 pixels on each side and 40 megapixels in total.
10. **The worker improves the image.** It shrinks it so no side is over 2000 px (it never makes it
    bigger), turns it into **WebP** (a small, modern image format) and fixes its rotation. It also
    removes hidden information such as the GPS location where the photo was taken.
11. **The worker saves the image in R2**, at exactly the path the backend chose. It never replaces
    an existing file, so one pass can only be used once.
12. **The worker tells the backend "it's saved"** (`POST /api/v1/media/internal/uploads/upl_H3pZ…/complete/`),
    using a shared secret password (`MEDIA_SERVICE_SECRET`). If the backend is briefly down, the
    worker tries again, up to 4 times. The backend marks the image **READY**. The user then has
    **24 hours** to save it on the IG.
13. **The worker replies to the website:**
    ```json
    {"media_id": "med_Q8vK2…", "url": "https://media.example.org/v1/media/med_Q8vK2…",
     "width": 2000, "height": 1333, "size": 184320}
    ```
    Opening `url` now shows **"Not found"**. That is expected: the image isn't on any IG yet.
14. **The website saves the IG** with the normal IG edit request:
    `PATCH /api/v1/dashboard/ig/get/<IG id>/` with `{"cover_media_id": "med_Q8vK2…"}`.
    Creating a new IG works the same way. There is no separate "image" button on the server side.
15. **The backend links the image to the IG.** It checks that the image is READY, was uploaded by
    this user and is a cover (not an icon). Then it marks the image **ATTACHED** and the old cover
    **DELETING**. If any check fails, nothing in the request is saved.
16. **Everyone who opens the IG gets the image link:**
    `"cover_image": "https://media.example.org/v1/media/med_Q8vK2…"`.
17. **The browser loads the image from the worker.** The first time, the worker asks the backend
    "where is this image, and may I show it?" Only attached, public images are shown. After that,
    Cloudflare keeps a copy for a day, and browsers keep it for a year, so it loads fast without
    asking the backend again. If an id is not found, the worker remembers that for 30 seconds, so
    fake links don't overload the backend.
18. **Cleanup runs every 30 minutes.** The backend finds images that are no longer needed:
    - uploads that never finished (still PENDING after 15 minutes);
    - uploads that were never saved on an IG (READY after 24 hours);
    - old covers and icons that were replaced.

    It asks the worker to delete them from R2, then removes their records. At first this runs in
    **dry-run mode** (`MEDIA_CLEANUP_DRY_RUN=True`): it only writes to the log and deletes nothing.

### What can be uploaded

This list lives in the **backend** (`utils/media_purposes.py`), not in the worker.

| Type (`purpose`) | Saved in | Biggest file | Image is shrunk to | Who may upload |
|---|---|---|---|---|
| `ig_cover` | `interest_group/cover/` | 5 MB | 2000 px (largest side) | Admins, or that IG's lead. For a new IG: Admin, IG Lead, Company |
| `ig_icon` | `interest_group/icon/` | 5 MB | 512 px (largest side) | The same as `ig_cover` |

To add a new kind of image, add it in the backend. The worker does not need any change.

---

## 3. Quick start: what you need to do

**We deploy from our own computer with the Wrangler CLI.** The GitHub automatic deploy (CI/CD) is
optional, and you can skip it.

Do this list once for **dev** and once for **production**:

- [ ] **1. Prepare Cloudflare:** turn on Images. The R2 bucket is created automatically on the
  first deploy if it doesn't exist yet ([6.1](#61-prepare-cloudflare)).
- [ ] **2. Make the keys:** run the commands in [section 5](#5-how-to-make-the-keys).
- [ ] **3. Set up the database:** run the SQL file ([6.2](#62-set-up-the-database)).
- [ ] **4. Set up the backend:** add the backend settings and restart it ([6.3](#63-set-up-the-backend)).
- [ ] **5. Choose the web addresses** for the worker ([6.4](#64-choose-the-web-addresses)).
- [ ] **6. Fill in the worker's `.env`** ([6.5](#65-fill-in-the-workers-env)).
- [ ] **7. Deploy with the CLI** ([section 7](#7-deploy-put-it-online)).
- [ ] **8. Test it** ([section 8](#8-test-that-everything-works)).
- [ ] **9. Turn on cleanup** after a day ([6.7](#67-turn-on-automatic-cleanup)).

**What you need on your computer:** Node.js 22 (which includes npm), a terminal, and a login to
your Cloudflare account. OpenSSL is optional: every command has a Node version too.

**First time in this folder?** Install the tools once:

```bash
npm install
```

---

## 4. The keys and settings

> ⚠️ **All keys and secrets in this guide are fake examples.** Never copy them. Make your own
> with [section 5](#5-how-to-make-the-keys). Make **different** keys for dev and production.

### 4.1 Required for a CLI deploy

Without these, the deploy stops and tells you which one is missing.

| Setting | What it is, in plain words | How to get it | Example |
|---|---|---|---|
| `GRANT_PUBLIC_KEYS` | The backend's **public key**. The worker uses it to check that an upload pass is real. Safe to share. | Generate it ([5, step 3](#5-how-to-make-the-keys)) | `[{"kty":"EC","crv":"P-256","x":"f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU","y":"x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0","kid":"media-dev-1"}]` |
| `MEDIA_SERVICE_SECRET` | A **shared password** between the backend and the worker. It must be the **same** on both sides. **Secret.** | Generate it ([5, step 4](#5-how-to-make-the-keys)) | `Xq3v9LmZ0pT7rB2kW5yN8cH1dJ4fG6sA0eU3iO7qR2tY5wE8zX1cV4bN7mK0lP3o` |
| `ALLOWED_ORIGINS` | The website addresses that are allowed to upload. Separate several with commas. | Write it | `https://app.example.org,http://localhost:3000` |
| `PUBLIC_BASE_URL` | The start of every image link. | Write it: `https://` + your image address | `https://media.example.org` |
| `BACKEND_URL` | The backend's address, so the worker can talk to it. | Write it | `https://api.example.org` |
| `WORKER_DOMAIN` | The web address where the worker runs. | Choose it ([6.4](#64-choose-the-web-addresses)) | `media-worker.example.org` |
| `WORKER_NAME` | The worker's name in Cloudflare. **Use the same name every time**: a new name creates a second worker. | Choose it once (lowercase letters, numbers and `-`) | `myapp-media-worker` |
| `R2_BUCKET` | The name of the storage bucket. It is created on the first deploy if it doesn't exist ([6.1](#61-prepare-cloudflare)). | Choose it once | `myapp-media-dev` |
| Cloudflare login | Lets Wrangler deploy to your account. Not a `.env` line. | Run `npx wrangler login` once | — |

### 4.2 Optional for a CLI deploy

| Setting | What it is | When you need it | If you leave it out |
|---|---|---|---|
| `MEDIA_DOMAIN` | A second web address, used only for image links | You want separate upload and image addresses | Only `WORKER_DOMAIN` is used |
| `CLOUDFLARE_ACCOUNT_ID` | Which Cloudflare account to use | Your login can see more than one account | Wrangler uses your only account, or asks you |
| `CLOUDFLARE_API_TOKEN` | A Cloudflare password for tools | You deploy without a browser, for example from a server | The `npx wrangler login` login is used |
| `WEBP_QUALITY` | Image quality, from 1 to 100 | You want smaller or sharper images | It is already set to `85` in `wrangler.toml` |
| `MEDIA_BROWSER_CACHE_SECONDS` | How long browsers cache public media IDs | You need to change browser freshness | Set to `31536000` (one year) in `wrangler.toml` |
| `MEDIA_EDGE_CACHE_SECONDS` | How long the worker edge cache keeps a successful image | You need to change edge freshness | Set to `86400` (one day) in `wrangler.toml` |
| `MEDIA_NOT_FOUND_CACHE_SECONDS` | How long the worker remembers a missing image ID | You need to change 404 freshness | Set to `30` seconds in `wrangler.toml` |

> **Why are `WORKER_NAME` and `R2_BUCKET` required?** `wrangler.toml` only holds **example**
> names (`example-media-worker`, `example-media-dev` and so on). A deploy never uses a name that
> starts with `example-`: it stops and asks for the real one. So no worker or bucket can ever be
> created with an example name by mistake.

### 4.3 Only for the optional GitHub CI/CD

Skip this if you only deploy with the CLI. For CI/CD, GitHub needs `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`, plus every value from 4.1 and 4.2, stored in GitHub ([6.8](#68-optional-github-cicd)).

### 4.4 Backend settings (always required)

These go in the **backend's** `.env`, not in this repository.

| Setting | What it is | How to get it | Example |
|---|---|---|---|
| `MEDIA_GRANT_PRIVATE_KEY` | The **private key** that signs upload passes. **Secret.** | Generate it ([5, step 2](#5-how-to-make-the-keys)) | `-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMG...EXAMPLE...\n-----END PRIVATE KEY-----\n` |
| `MEDIA_GRANT_KEY_ID` | A short name for that key | Choose it. It must match the `kid` in `GRANT_PUBLIC_KEYS` | `media-dev-1` |
| `MEDIA_WORKER_URL` | The worker's address | `https://` + `WORKER_DOMAIN` | `https://media-worker.example.org` |
| `MEDIA_PUBLIC_BASE_URL` | The start of image links | **Exactly** the same as `PUBLIC_BASE_URL` | `https://media.example.org` |
| `MEDIA_SERVICE_SECRET` | The shared password | **Exactly** the same as the worker's `MEDIA_SERVICE_SECRET` | `Xq3v9LmZ0pT7rB2kW5yN8cH1dJ4fG6sA0eU3iO7qR2tY5wE8zX1cV4bN7mK0lP3o` |
| `MEDIA_CLEANUP_DRY_RUN` | Optional. `True` = cleanup only logs and deletes nothing | `True` at first, `False` later ([6.7](#67-turn-on-automatic-cleanup)) | `True` |

### 4.5 Values that must match

Most setup problems come from these pairs not matching:

| Worker | Backend | Rule |
|---|---|---|
| `MEDIA_SERVICE_SECRET` | `MEDIA_SERVICE_SECRET` | Exactly the same |
| `PUBLIC_BASE_URL` | `MEDIA_PUBLIC_BASE_URL` | Exactly the same |
| `WORKER_DOMAIN` | `MEDIA_WORKER_URL` | Backend = `https://` + worker domain |
| The `kid` inside `GRANT_PUBLIC_KEYS` | `MEDIA_GRANT_KEY_ID` | Exactly the same |
| `GRANT_PUBLIC_KEYS` | `MEDIA_GRANT_PRIVATE_KEY` | Made from the same key pair |

### 4.6 How to write the values

- **Addresses with `https://`** (`PUBLIC_BASE_URL`, `BACKEND_URL`, `ALLOWED_ORIGINS`): start with
  `https://` and **don't** end with `/`. Write `BACKEND_URL` without `/api/v1`.
- **Domains** (`WORKER_DOMAIN`, `MEDIA_DOMAIN`): just the name, **no** `https://` and **no** `/`.
- **`BACKEND_URL` must be reachable from the internet.** `localhost` does not work for a deployed
  worker.
- **`MEDIA_SERVICE_SECRET`** must be at least 32 characters.
- **`GRANT_PUBLIC_KEYS`** must never contain a private key. The worker refuses a key with a `"d"`
  field in it.
- If a setting is missing or wrong, the worker answers every request with
  `500 server_misconfigured`. The worker's log says which setting is wrong, but never shows its
  value.

---

## 5. How to make the keys

You generate three values. Run the commands in a terminal **inside this folder**. Do it once for
dev and once for production. For production, use `media-prod-1` instead of `media-dev-1`.

You can use any terminal (Git Bash, PowerShell, cmd, macOS or Linux). The **Node** commands work
everywhere. The **OpenSSL** commands are an alternative for Git Bash, macOS and Linux.

**Step 1: make the key pair.** This creates a file called `grant-key.pem`.

```bash
node -e "const c=require('crypto');const {privateKey}=c.generateKeyPairSync('ec',{namedCurve:'P-256'});require('fs').writeFileSync('grant-key.pem',privateKey.export({type:'pkcs8',format:'pem'}))"
```

The OpenSSL alternative:

```bash
openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out grant-key.pem
```

**Step 2: get `MEDIA_GRANT_PRIVATE_KEY`** (for the **backend**). This prints the private key on
one line:

```bash
node -e "const p=require('fs').readFileSync('grant-key.pem','utf8').trim().split(/\r?\n/);console.log(p.join(String.fromCharCode(92)+'n')+String.fromCharCode(92)+'n')"
```

The Git Bash alternative:

```bash
awk 'NF {sub(/\r/, ""); printf "%s\\n", $0}' grant-key.pem; echo
```

The output looks like `-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMG…\n-----END PRIVATE KEY-----\n`.
Copy the **whole** line. The `\n` parts are meant to be there.

**Step 3: get `GRANT_PUBLIC_KEYS`** (for the **worker**). The last word is the key name, which is
your `MEDIA_GRANT_KEY_ID`:

```bash
node scripts/grant-public-key.mjs grant-key.pem media-dev-1
```

The output looks like `[{"kty":"EC","crv":"P-256","x":"…","y":"…","kid":"media-dev-1"}]`.
This is a public key, so it is safe to share.

**Step 4: get `MEDIA_SERVICE_SECRET`** (for **both** the backend and the worker):

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

The OpenSSL alternative:

```bash
openssl rand -base64 48
```

The output is a random 64-character value. **Run this only once**, and paste the same value in
both places. If you run it twice, you get two different secrets, and uploads will fail.

**Step 5: save the values and delete the key file.** Save all three values in a password manager,
then delete the file:

```bash
rm grant-key.pem               # Git Bash, macOS, Linux
Remove-Item grant-key.pem      # PowerShell
```

**Where each value goes:**

| Value | Backend `.env` | Worker `.env` |
|---|---|---|
| Step 2 output | `MEDIA_GRANT_PRIVATE_KEY` | — |
| The key name from step 3 (`media-dev-1`) | `MEDIA_GRANT_KEY_ID` | — |
| Step 3 output | — | `GRANT_PUBLIC_KEYS` (in single quotes) |
| Step 4 output | `MEDIA_SERVICE_SECRET` | `MEDIA_SERVICE_SECRET` |

> 🔒 **Keep `MEDIA_GRANT_PRIVATE_KEY` and `MEDIA_SERVICE_SECRET` private.** Never paste them in a
> chat, an issue, a commit or a screenshot.

---

## 6. Setup, step by step

First, write down your values. The examples below are used throughout this guide:

| What | Dev example | Production example |
|---|---|---|
| Worker name (`WORKER_NAME`) | `myapp-media-worker` | `myapp-media-worker-prod` |
| Bucket name (`R2_BUCKET`) | `myapp-media-dev` | `myapp-media-prod` |
| Worker address (`WORKER_DOMAIN`) | `media-worker.example.org` | same, on your production domain |
| Image address (`MEDIA_DOMAIN`, optional) | `media.example.org` | same, on your production domain |
| Backend address | `https://api.example.org` | same, on your production domain |
| Website address | `https://app.example.org` | same, on your production domain |
| Key name | `example-dev-1` | `example-prod-1` |

### 6.1 Prepare Cloudflare

1. **The bucket is created for you.** When you deploy ([section 7](#7-deploy-put-it-online)),
   the deploy first checks whether a bucket with that name exists:
   - **It exists:** it is used as it is. Nothing is changed, and no data is touched.
   - **It doesn't exist:** a new, empty, **private** bucket with exactly that name is created.

   The name comes from `R2_BUCKET`: use a different one for dev and for production.

   > ⚠️ **Check the name carefully.** A typo in `R2_BUCKET` creates a **new, empty** bucket with
   > the wrong name, and the existing images then show "Not found". The deploy always prints the
   > name it uses, for example `R2 bucket "myapp-media-dev" exists.` If you see
   > `Creating it...` when you expected the bucket to exist, stop and check the name.

   You can still create the bucket by hand instead: **R2** → **Create bucket**.
2. **Make sure the bucket is private.** New buckets are private by default. If you made the bucket
   by hand, or it is an old one, open it → **Settings** and check:
   - **Public Development URL (r2.dev)** must be **Disabled**.
   - **Custom Domains** must be **empty**. The web addresses belong to the worker, not the bucket.
3. **Turn on Images.** Go to **Images** → **Transformations**, find your domain's row and click
   **Enable**. The worker uses this to shrink and convert images.

✅ **Check (after the first deploy):** the bucket exists, r2.dev is off and the bucket has no
custom domain.

### 6.2 Set up the backend

1. Add these lines to the **backend's** `.env`, with your own values from section 5:

   ```env
   MEDIA_GRANT_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMG...EXAMPLE...\n-----END PRIVATE KEY-----\n
   MEDIA_GRANT_KEY_ID=media-dev-1
   MEDIA_WORKER_URL=https://media-worker.example.org
   MEDIA_PUBLIC_BASE_URL=https://media.example.org
   MEDIA_SERVICE_SECRET=Xq3v9LmZ0pT7rB2kW5yN8cH1dJ4fG6sA0eU3iO7qR2tY5wE8zX1cV4bN7mK0lP3o
   MEDIA_CLEANUP_DRY_RUN=True
   ```

2. If these old lines are there, remove them: `R2_PUBLIC_BASE_URL`, `MEDIA_TOKEN_SECRET` and
   `MEDIA_TOKEN_MAX_AGE_HOURS`.
3. Restart the backend **and** Celery (both the worker and beat). Celery runs the backend's
   background jobs, such as cleanup.

✅ **Check:** the backend starts with no error about a missing `MEDIA_...` setting.

### 6.3 Choose the web addresses

The worker needs its own web address (`WORKER_DOMAIN`).

- **Use a subdomain** of a domain that is already in your Cloudflare account. For example,
  `media-worker.example.org` if `example.org` is in Cloudflare.
- **You don't need to set up DNS yourself.** When you deploy, Cloudflare creates the address and
  its HTTPS certificate for you.
- **The address must be unused.** In Cloudflare, go to the domain → **DNS → Records**, and make
  sure there is **no** record with that name. If there is one, for example an old one for the
  bucket, delete it first, or the deploy fails.

**One address or two?** One is enough. Two only let image links look different from upload links.

| Choice | `WORKER_DOMAIN` | `MEDIA_DOMAIN` | `PUBLIC_BASE_URL` |
|---|---|---|---|
| **One address** (simplest) | `media.example.org` | leave it out | `https://media.example.org` |
| Two addresses | `media-worker.example.org` | `media.example.org` | `https://media.example.org` |

### 6.4 Fill in the worker's `.env`

In this folder, copy `.env.example` to a new file called `.env` and fill it in. `.env` is never
committed, because git ignores it.

```env
# ---- Required ----
GRANT_PUBLIC_KEYS='[{"kty":"EC","crv":"P-256","x":"f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU","y":"x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0","kid":"media-dev-1"}]'
MEDIA_SERVICE_SECRET='Xq3v9LmZ0pT7rB2kW5yN8cH1dJ4fG6sA0eU3iO7qR2tY5wE8zX1cV4bN7mK0lP3o'
ALLOWED_ORIGINS=https://app.example.org,http://localhost:3000
PUBLIC_BASE_URL=https://media.example.org
BACKEND_URL=https://api.example.org
WORKER_DOMAIN=media-worker.example.org
WORKER_NAME=myapp-media-worker
R2_BUCKET=myapp-media-dev

# ---- Optional ----
MEDIA_DOMAIN=media.example.org
```

Tips:

- Put a value in **single quotes** if it contains `#` or `"`. `GRANT_PUBLIC_KEYS` always does.
- If a value contains `$`, write it as `\$`.
- To run the worker on your own computer (`npm run dev`), set
  `PUBLIC_BASE_URL=http://localhost:8787` so image links point at your computer.

### 6.5 Connect the website (frontend)

The website needs **no new setting**: the upload address comes from the backend with each pass.
Just make sure the website's address is in `ALLOWED_ORIGINS`.

The upload code, in short:

```js
// 1. Ask the backend for an upload pass
const pass = (await api.post("/api/v1/media/uploads/", {
  purpose: "ig_cover", target_id: igId, content_type: file.type, size_bytes: file.size,
})).data.response;

// 2. Send the file to the worker (do NOT send the login token here)
const res = await fetch(pass.upload_url, {
  method: "PUT",
  headers: { Authorization: `Bearer ${pass.upload_token}`, "Content-Type": file.type },
  body: file,
});
const { media_id } = await res.json();   // on error: { error: "<message>", code: "<code>" }

// 3. Save the IG with the new image
await api.patch(`/api/v1/dashboard/ig/get/${igId}/`, { cover_media_id: media_id });

// 4. Show it: <img src={ig.cover_image}>  (or ig.icon_image)
```

Remove any use of the old endpoints `.../ig/<id>/cover-image/` and `.../icon-image/`, and the old
fields `cover_image_key` and `icon_image_key`. The full frontend contract is in
`R2_WORKER_CONTRACT.md`.

### 6.6 Turn on automatic cleanup

Cleanup runs every 30 minutes. At first it only **writes to the log** and deletes nothing.

1. After about a day, look in the Celery log for lines like
   `media cleanup (dry run) done: expired=... would_delete=...`.
2. If the numbers look sensible, set `MEDIA_CLEANUP_DRY_RUN=False` in the backend `.env` and
   restart Celery.

### 6.7 (Optional) GitHub CI/CD

**Skip this if you deploy with the CLI.** It is only needed if you want GitHub to deploy
automatically after a push.

1. **Make a Cloudflare API token.** In Cloudflare, click your profile (top right) → **API Tokens**
   → **Create Token**. Use the template **Edit Cloudflare Workers**, add the permission
   **Workers R2 Storage: Edit**, then click **Create**. Copy the token now, because it is shown
   only once.
2. **Find the account ID.** It is the 32-character code in the dashboard address
   (`dash.cloudflare.com/<account id>/…`).
3. **Add the values in GitHub.** Go to the repository → **Settings** → **Environments** → `dev`
   (create it with **New environment** if needed), and add:

   | Add as | Name | Value |
   |---|---|---|
   | **Secret** | `MEDIA_SERVICE_SECRET` | from [5, step 4](#5-how-to-make-the-keys) |
   | **Secret** | `CLOUDFLARE_API_TOKEN` | from step 1 above |
   | **Secret** | `CLOUDFLARE_ACCOUNT_ID` | from step 2 above |
   | Secret or variable | `R2_BUCKET` | `myapp-media-dev` |
   | Variable | `WORKER_NAME` | `myapp-media-worker` |
   | Variable | `GRANT_PUBLIC_KEYS` | from [5, step 3](#5-how-to-make-the-keys) |
   | Variable | `ALLOWED_ORIGINS` | `https://app.example.org,http://localhost:3000` |
   | Variable | `PUBLIC_BASE_URL` | `https://media.example.org` |
   | Variable | `BACKEND_URL` | `https://api.example.org` |
   | Variable | `WORKER_DOMAIN` | `media-worker.example.org` |
   | Variable | `MEDIA_DOMAIN` | `media.example.org` (optional) |

   Do the same in a `production` environment, with the production values.

   - Names are case-sensitive: write `WORKER_DOMAIN`, not `worker_domain`.
   - Anyone with access to the repository can read **variables**. Never put a secret in a variable.
   - You can delete these old values if they are there: `JWT_SECRET`, `MEDIA_TOKEN_SECRET` and
     `BACKEND_API_KEY`.

4. **Deploy** by pushing to the `dev-server` branch (dev) or the `production` branch (production).
   Then open GitHub → **Actions** → **Worker CI/CD**. Both jobs must turn green.

> ⚠️ **Using the CLI and CI/CD together?** A push to `dev-server` deploys with the values stored
> in GitHub, which replaces what you deployed from your computer. Either keep the GitHub values the
> same as yours, or turn off the automatic deploy: **Actions → Worker CI/CD → ⋯ → Disable workflow**.

---

## 7. Deploy (put it online)

This is the **main way** we deploy: with the Wrangler CLI, from your own computer. Run every
command in a terminal **inside this folder**. Wrangler came with `npm install`, so type
`npx wrangler …`. You don't need to install it separately.

### 7.1 Log in to Cloudflare (once per computer)

```bash
npx wrangler login     # opens your browser; click "Allow"
npx wrangler whoami    # shows which account you are logged in to
```

If `whoami` shows more than one account, choose the right one before you deploy:

```bash
export CLOUDFLARE_ACCOUNT_ID=<account id>       # Git Bash, macOS, Linux
$env:CLOUDFLARE_ACCOUNT_ID="<account id>"       # PowerShell
```

### 7.2 Check the code first

```bash
npm ci               # install exactly the versions in package-lock.json
npm run typecheck    # checks the code for type errors
npm test             # runs the automatic tests
```

All three must finish without errors.

### 7.3 Deploy dev

Make sure `.env` is filled in ([6.5](#65-fill-in-the-workers-env)). Then run:

```bash
npm run deploy -- --dry-run   # optional practice run: checks everything, creates and uploads nothing
npm run deploy                # deploys the dev worker
```

Behind the scenes, `npm run deploy`:

1. reads your `.env` and stops if a required setting is missing;
2. uses `WORKER_NAME` and `R2_BUCKET` as the real names, and stops if either is missing or is an
   example name;
3. **checks the R2 bucket** (`R2_BUCKET`):
   - if a bucket with that name **exists**, it is used as it is;
   - if it **doesn't exist**, it is **created** (private);
   - if the check fails for any other reason, for example you're not logged in or it's the wrong
     account, the deploy **stops**, and nothing is created;
   - in a `--dry-run`, nothing is created. It only prints whether the bucket would be created;
4. sends the settings to Cloudflare safely (as a temporary file that it deletes afterwards);
5. connects your `WORKER_DOMAIN` (and `MEDIA_DOMAIN`) to the worker.

What you see when the bucket already exists:

```
Worker for this deploy: myapp-media-worker
R2 bucket "myapp-media-dev" exists.
R2 bucket for this deploy: myapp-media-dev
```

And when it was missing:

```
R2 bucket "myapp-media-dev" does not exist. Creating it...
Created R2 bucket "myapp-media-dev" (private: no public URL, no custom domain).
```

### 7.4 Deploy production

`npm run deploy` only deploys **dev**. For production, run Wrangler yourself, using the
**production** values and keys.

**1. Create a file called `secrets.json` in this folder.** Git ignores this name, so it is never
committed.

```json
{
  "MEDIA_SERVICE_SECRET": "<production secret>",
  "GRANT_PUBLIC_KEYS": "[{\"kty\":\"EC\",\"crv\":\"P-256\",\"x\":\"…\",\"y\":\"…\",\"kid\":\"media-prod-1\"}]",
  "ALLOWED_ORIGINS": "https://app.example.org",
  "PUBLIC_BASE_URL": "https://media.example.org",
  "BACKEND_URL": "https://api.example.org"
}
```

In `GRANT_PUBLIC_KEYS`, each `"` must be written as `\"`, because it sits inside another text
value. To do this automatically, run this in **Git Bash** (PowerShell can't do it reliably):

```bash
node -e "console.log(JSON.stringify(process.argv[1]))" '<paste the output of section 5, step 3>'
```

**2. Make sure the production bucket exists.** This creates the bucket **only if no bucket with
that name exists**. An existing bucket is left as it is.

```bash
node scripts/ensure-bucket.mjs production myapp-media-prod              # check, and create if missing
node scripts/ensure-bucket.mjs production myapp-media-prod --dry-run    # only check; create nothing
```

**Fill in the real names.** Give the production bucket name (the same as above) and the production
worker name. Use the same worker name every time.

```bash
node scripts/deploy-config.mjs production myapp-media-prod myapp-media-worker-prod
```

This creates a temporary file, `wrangler.deploy.toml`, with the real names. `wrangler.toml` itself
is not changed.

**3. Deploy:**

```bash
npx wrangler deploy --config wrangler.deploy.toml --env production --domain media-worker.example.org --domain media.example.org --secrets-file secrets.json
```

- If you use only one address, remove the second `--domain …`.
- To practise first, add `--dry-run` at the end. Nothing is uploaded.

**4. Delete the temporary files.** They contain the production secret.

```bash
rm secrets.json wrangler.deploy.toml                # Git Bash, macOS, Linux
Remove-Item secrets.json, wrangler.deploy.toml      # PowerShell
```

### 7.5 Check that it's online

1. In Cloudflare, go to **Workers & Pages** → the worker → **Settings → Domains & Routes**. Your
   address(es) should be listed.
2. Open `https://<your WORKER_DOMAIN>/v1/media/med_test` in a browser. You should see
   **`Not found`**. That means the worker is running: the image simply doesn't exist.
3. If the browser says the site can't be reached, wait a few minutes while Cloudflare makes the
   HTTPS certificate, then try again.

---

## 8. Test that everything works

Do this once after setup. It uploads a real image and puts it on an IG.

**Before you start, you need two things:**

- **Your login token.** Log in on the website, press F12 to open **DevTools**, and go to the
  **Network** tab. Click any request to the API and copy the text after `Authorization: Bearer`.
- **An IG id** that you are allowed to edit.

On Windows, type `curl.exe` instead of `curl`, and put each command on one line.

```bash
# a) Ask for an upload pass. size_bytes = the size of photo.jpg in bytes.
curl -X POST https://api.example.org/api/v1/media/uploads/ \
  -H "Authorization: Bearer <login token>" -H "Content-Type: application/json" \
  -d '{"purpose":"ig_cover","target_id":"<IG id>","content_type":"image/jpeg","size_bytes":245760}'
# → copy "upload_url" and "upload_token" from the answer

# b) Send the image to the worker
curl -X PUT "<upload_url>" -H "Authorization: Bearer <upload_token>" \
  -H "Content-Type: image/jpeg" --data-binary @photo.jpg
# → copy "media_id" and "url". Opening url now shows "Not found"; that is expected.

# c) Put the image on the IG
curl -X PATCH https://api.example.org/api/v1/dashboard/ig/get/<IG id>/ \
  -H "Authorization: Bearer <login token>" -H "Content-Type: application/json" \
  -d '{"cover_media_id":"<media_id>"}'
```

**d)** Open `url` in the browser. ✅ You should see your image.

---

## 9. Everyday commands

| I want to… | Command |
|---|---|
| Install the tools (first time) | `npm install` |
| Run the worker on my computer | `npm run dev` (opens at `http://localhost:8787`) |
| Run the tests | `npm test` |
| Check the code for type errors | `npm run typecheck` |
| Deploy dev | `npm run deploy` |
| Deploy production | See [7.4](#74-deploy-production) |
| See the worker's live logs | `npx wrangler tail <WORKER_NAME>` |
| See which settings the worker has (names only) | `npx wrangler secret list --name <WORKER_NAME>` |
| Change one setting without deploying | `npx wrangler secret put BACKEND_URL --name <WORKER_NAME>` (it asks for the value) |
| Remove an old setting | `npx wrangler secret delete <NAME> --name <WORKER_NAME>` |
| See recent deploys | `npx wrangler deployments list --name <WORKER_NAME>` |
| Undo the last deploy | `npx wrangler rollback --name <WORKER_NAME>` |

`<WORKER_NAME>` is the real worker name from your `.env` (dev) or the production one. Always
give it: `wrangler.toml` only has example names, so without it these commands look for a worker
called `example-media-worker`, which doesn't exist. Example: `npx wrangler tail myapp-media-worker`.

---

## 10. If something goes wrong

| What you see | Most likely reason | How to fix it |
|---|---|---|
| Every upload fails with **401** | The keys don't match: `GRANT_PUBLIC_KEYS` wasn't made from the backend's private key, the key name differs, or `MEDIA_SERVICE_SECRET` is different on the two sides | Check the table in [4.5](#45-values-that-must-match). Make `GRANT_PUBLIC_KEYS` again from the backend's key |
| Every request fails with **500 server_misconfigured** | A worker setting is missing or written wrongly | Run `npx wrangler tail <WORKER_NAME>` or open Cloudflare → Workers → the worker → **Logs**. The log names the setting |
| The browser shows a **CORS error** when uploading | The website's address is not in `ALLOWED_ORIGINS` | Add it exactly as it appears in the address bar, with no `/` at the end, then deploy again |
| The deploy says **`Could not check R2 bucket`** | Not logged in, the login sees several accounts, or the token lacks R2 permission | Run `npx wrangler whoami`; set `CLOUDFLARE_ACCOUNT_ID` ([7.1](#71-log-in-to-cloudflare-once-per-computer)); for CI, give the token **Workers R2 Storage: Edit** |
| The deploy says **`Creating it...`** but the bucket should already exist | A typo in `R2_BUCKET`, or you're in a different Cloudflare account | Stop. Check the name in **R2 → Overview** and run `npx wrangler whoami`. Delete the wrongly created empty bucket in **R2** |
| The deploy says **`R2 bucket '...' not found`** | The bucket was deleted after the check, or it is in another account | Run the deploy again (it creates the bucket), and check the account with `npx wrangler whoami` |
| The deploy fails on the **domain** | A DNS record with that name already exists | Delete that record ([6.4](#64-choose-the-web-addresses)) and deploy again |
| The deploy says **`Set WORKER_NAME`** or **`Set R2_BUCKET`** | `wrangler.toml` only has example names | Add the real `WORKER_NAME` and `R2_BUCKET` to `.env` ([6.5](#65-fill-in-the-workers-env)) |
| The deploy says a setting **is missing in .env** | `.env` is incomplete | Fill in every required setting ([4.1](#41-required-for-a-cli-deploy)) |
| An upload fails with **502 backend_unavailable** | The worker can't reach the backend | Check `BACKEND_URL`. It must be a public `https://` address. Then try the same upload again |
| An upload fails with **409 upload_not_accepted** | More than 15 minutes passed between getting the pass and uploading | Start the upload again |
| An image link shows **Not found** | The image isn't saved on the IG yet | Save the IG with the media id. The image shows within about 30 seconds |
| Saving the IG says **"This upload has expired"** | More than 24 hours passed since the upload | Upload the image again |
| Old images are never deleted | Cleanup is still in dry-run mode, or Celery beat isn't running | See [6.7](#67-turn-on-automatic-cleanup) |

---

## 11. Changing a key later

### The upload key (no downtime)

1. Make a new key pair ([section 5](#5-how-to-make-the-keys), steps 1 to 3) with a **new name**,
   for example `media-dev-2`.
2. In the worker's `GRANT_PUBLIC_KEYS`, put **both** keys in the list: `[<old key>,<new key>]`.
   Deploy.
3. In the backend, change `MEDIA_GRANT_PRIVATE_KEY` and `MEDIA_GRANT_KEY_ID` to the new ones.
   Restart the backend.
4. Wait 5 minutes, so every old upload pass has expired. Then remove the old key from
   `GRANT_PUBLIC_KEYS` and deploy again.

### The shared secret (`MEDIA_SERVICE_SECRET`)

Change it on the worker and the backend **at the same time**. Until both have the new value,
uploads, first views of new images and cleanup will fail.

---

## 12. For developers: technical reference

### Worker endpoints

| Method | Path | Who calls it | Auth | Notes |
|---|---|---|---|---|
| `PUT` | `/v1/uploads/<upload_id>` | Browser | `Authorization: Bearer <upload pass>` | Raw image bytes. `Content-Length` is required. CORS is allowed for `ALLOWED_ORIGINS` |
| `GET` / `HEAD` | `/v1/media/<media_id>` | Anyone | none | `Cache-Control: public, max-age=31536000, immutable`. The edge keeps a copy for 1 day. A "not found" answer is remembered for 30 s |
| `POST` | `/internal/media/batch-delete` | Backend | `X-Media-Service-Key` | `{"keys": [...1–100 storage keys], "media_ids": [...]}` → `{"deleted": [...]}` |
| `POST` | `/internal/media/<media_id>/invalidate` | Backend | `X-Media-Service-Key` | Drops the cached copy, at this edge location only |

### Backend endpoints the worker calls

Both send the header `X-Media-Service-Key: <MEDIA_SERVICE_SECRET>`.

| Method | Path | When |
|---|---|---|
| `POST` | `/api/v1/media/internal/uploads/<upload_id>/complete/` | After the image is stored. Retried after 0.5 s, 1.5 s and 4 s on a network error or 5xx |
| `GET` | `/api/v1/media/internal/<media_id>/resolve/` | The first time an image is viewed, until it is cached |

### Upload errors

The worker answers errors as `{"error": "<message for the user>", "code": "<code>"}`.

| Status | `code` | Meaning | What to do |
|---|---|---|---|
| 401 | `unauthorized` | The pass is missing, invalid or expired | Ask for a new pass |
| 403 | `wrong_upload` | The pass is for another upload id | Use the `upload_url` that came with the pass |
| 411 | `length_required` | There is no `Content-Length` header | Send the file as the body |
| 413 | `too_large` | The file is bigger than the pass allows | Use a smaller file |
| 400 | `empty_file` / `bad_request` | The body is empty or could not be read | Send the file again |
| 415 | `unsupported_type` / `invalid_image` | Not a JPEG, PNG or WebP, or it cannot be decoded | Use another image |
| 422 | `too_many_pixels` | Over 8192 px per side or 40 megapixels | Use a smaller image |
| 409 | `already_uploaded` / `upload_not_accepted` | The pass was already used, or the backend no longer accepts this upload | Ask for a new pass |
| 502 | `image_service_error` / `backend_unavailable` | A temporary problem | Retry the **same** PUT with the same pass; this is safe |
| 500 | `storage_error` / `server_misconfigured` | A problem in the worker | Check the worker logs |

### Upload pass format

The pass is an ES256 JWT with the header `{"alg":"ES256","typ":"JWT","kid":"media-dev-1"}`:

```json
{
  "iss": "mulearn-api", "aud": "media-worker",
  "sub": "<user id>", "jti": "upl_H3pZ…", "media_id": "med_Q8vK2…",
  "purpose": "ig_cover",
  "storage_key_enc": "<AES-256-GCM, base64url>",
  "max_bytes": 5242880, "max_dim": 2000,
  "iat": 1765530000, "exp": 1765530300
}
```

`storage_key_enc` is encrypted with AES-256-GCM:

- **Key:** `SHA-256("media-grant-key-v1:" + MEDIA_SERVICE_SECRET)`.
- **IV:** 12 bytes. **Additional data:** the upload id. **Tag:** 16 bytes.
- **Value:** `base64url(IV || ciphertext || tag)`.

`test/grant-vector.ts` holds a pass signed by the backend's code, and the backend has the same
vector in `utils/tests/media_grant_vector.py`. If either side changes the format, a test fails.

### Code map

| File | What it does |
|---|---|
| `src/index.ts` | Routing, settings check, CORS |
| `src/upload.ts` | `PUT /v1/uploads/<id>`: check, convert, store, tell the backend |
| `src/grant.ts` | Checks the upload pass and decrypts the storage path |
| `src/serve.ts` | `GET /v1/media/<id>`: ask the backend, read R2, cache |
| `src/internal.ts` | Backend-only delete and invalidate calls |
| `src/backend.ts` | Calls to the backend (complete, resolve) |
| `src/config.ts` | Reads and checks every setting |
| `scripts/grant-public-key.mjs` | Makes `GRANT_PUBLIC_KEYS` from a key file |
| `scripts/deploy-dev.mjs` | `npm run deploy` (dev) |
| `scripts/deploy-config.mjs` | Puts the real worker and bucket names into a temporary deploy config; refuses `example-` names |
| `scripts/ensure-bucket.mjs` | Creates the R2 bucket only if no bucket with that name exists (tests in `test/ensure-bucket.test.ts`) |
| `scripts/wrangler.mjs` | Runs the local Wrangler without a shell |
| `.github/workflows/deploy.yml` | Optional CI/CD: `dev-server` branch → dev, `production` branch → production; pull requests only run the checks |
