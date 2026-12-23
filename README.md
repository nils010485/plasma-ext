# Plasma Extension Store

Static extension store for [Plasma](https://plasma.begou.dev). Any HTTPS web server (nginx, Apache, Caddy, S3, Cloudflare Pages, GitHub Pages) can host a Plasma store — no backend server or database required.

## Layout

```text
store.config.json          # Store identity & catalog metadata (category, tags, icon, author)
extensions/<id>/           # One folder per extension (strict plasma-extension.json + source)
scripts/build-store.mjs    # Zero-dependency Node script to pack, hash, sign, verify & serve
dist/                      # Generated static site to upload to your web server:
  plasma-store.json        #   Store index (schema v1)
  plasma-store.json.sig    #   Optional Ed25519 signature over raw bytes of plasma-store.json
  packages/<id>-<ver>.tar.gz
```

## Code Lens

Enable **Code Lens** in Plasma and start a new session in any project:

- `/skill:plasma-review-code` reviews recent changes without editing files.
- `/skill:plasma-simplify-code focus on performance` applies behavior-preserving improvements. The focus is optional.

On hosts with package skill discovery, select the skills in each persistent agent's profile. Give reviewers read access and simplifiers permission to edit and run tests. Disabling the extension removes its commands from new sessions without touching personal skills.

## Quick start

```bash
# 1. Pack all extensions and generate dist/plasma-store.json
node scripts/build-store.mjs build

# 2. Verify every archive SHA-256 (and signature, if signed)
node scripts/build-store.mjs verify

# 3. Preview locally
node scripts/build-store.mjs serve 8787
```

Upload the contents of `dist/` to any HTTPS web server, then add `https://your-host/path/plasma-store.json` in **Plasma → Settings → Extensions → Stores**.

## Optional Ed25519 signing

Signing lets Plasma verify the index has not been tampered with (TOFU pinning for third-party stores, embedded key for the official store):

```bash
# Generate a keypair once (keep store-key.pem secret, never commit it)
node scripts/build-store.mjs keygen store-key.pem

# Build + sign
node scripts/build-store.mjs build --key store-key.pem
node scripts/build-store.mjs verify
```

In GitHub Actions, save the PEM content into the `PLASMA_STORE_SIGNING_KEY` repository secret and enable GitHub Pages (Source: GitHub Actions).

## Adding an extension

1. Create `extensions/<id>/` with a valid `plasma-extension.json` (`id` must be lowercase kebab-case and cannot start with `plasma-`).
2. Add optional catalog metadata (`author`, `category`, `tags`, `icon`, `homepage`) under `catalog.<id>` in `store.config.json` (never add custom fields to `plasma-extension.json`, which is strict).
3. Run `node scripts/build-store.mjs build && node scripts/build-store.mjs verify`.

> Note: `plasma-ext-sdk.ts` is excluded from packed tarballs automatically — Plasma injects its own matching SDK copy at install time.
