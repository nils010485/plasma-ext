#!/usr/bin/env node
/**
 * Plasma Static Extension Store builder, verifier, signer and local server.
 * Zero external dependencies — requires Node >= 18 and `tar`.
 *
 * Commands:
 *   node scripts/build-store.mjs [build] [--out dist] [--base-url https://...] [--key key.pem]
 *   node scripts/build-store.mjs keygen [store-key.pem]
 *   node scripts/build-store.mjs verify [dist]
 *   node scripts/build-store.mjs serve [port] [--out dist]
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSIONS_DIR = path.join(ROOT, "extensions");
const CONFIG_PATH = path.join(ROOT, "store.config.json");
const SCHEMA_VERSION = 1;
const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Files excluded from packed extension tarballs:
// - `plasma-ext-sdk.ts` is injected by Plasma at install time (always fresh)
// - tests and local TS configs are dev-only
const PACK_EXCLUDES = new Set([
  "node_modules",
  ".git",
  ".DS_Store",
  "plasma-ext-sdk.ts",
  "tsconfig.json",
]);

function parseArgs(argv) {
  const args = [...argv];
  let command = "build";
  if (args[0] && !args[0].startsWith("-")) {
    command = args.shift();
  }
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { command, flags, positional };
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function ed25519RawPublicKeyBase64(keyObject) {
  // SPKI DER for Ed25519 is always a 12-byte header + 32-byte raw key.
  const spki = keyObject.export({ type: "spki", format: "der" });
  return spki.subarray(spki.length - 32).toString("base64");
}

function ed25519PublicKeyFromRawBase64(b64) {
  const raw = Buffer.from(b64, "base64");
  if (raw.length !== 32) {
    throw new Error(`Invalid Ed25519 public key length: expected 32 bytes, got ${raw.length}`);
  }
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  return crypto.createPublicKey({
    key: Buffer.concat([spkiPrefix, raw]),
    format: "der",
    type: "spki",
  });
}

function loadPrivateKey(keyFlag) {
  if (keyFlag && typeof keyFlag === "string") {
    return crypto.createPrivateKey(fs.readFileSync(path.resolve(keyFlag), "utf8"));
  }
  const envPem = process.env.PLASMA_STORE_SIGNING_KEY;
  if (envPem && envPem.trim()) {
    const pem = envPem.includes("-----BEGIN")
      ? envPem
      : Buffer.from(envPem.trim(), "base64").toString("utf8");
    return crypto.createPrivateKey(pem);
  }
  return null;
}

function validateExtension(extDir) {
  const manifestPath = path.join(extDir, "plasma-extension.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing plasma-extension.json in ${extDir}`);
  }
  const manifest = readJson(manifestPath);

  if (typeof manifest.id !== "string" || !ID_RE.test(manifest.id) || manifest.id.length > 64) {
    throw new Error(`Invalid extension id "${manifest.id}" in ${manifestPath}`);
  }
  if (manifest.id.startsWith("plasma-")) {
    throw new Error(
      `Extension id "${manifest.id}" uses reserved "plasma-" prefix (bundled extensions only)`,
    );
  }

  const version = typeof manifest.version === "string" && manifest.version.trim()
    ? manifest.version.trim()
    : "0.1.0";

  const runtime = Array.isArray(manifest.runtime) ? manifest.runtime : ["pi"];
  if (runtime.includes("pi")) {
    const pkgPath = path.join(extDir, "package.json");
    const indexPath = path.join(extDir, "index.ts");
    if (!fs.existsSync(indexPath) && !fs.existsSync(pkgPath)) {
      throw new Error(`Extension "${manifest.id}" declares pi runtime but has no index.ts or package.json`);
    }
  }

  const permissions = {
    network: Array.isArray(manifest.permissions?.network) ? manifest.permissions.network : [],
    exec: Array.isArray(manifest.permissions?.exec) ? manifest.permissions.exec : [],
  };

  return { manifest, version, runtime, permissions };
}

function collectFiles(dir, relBase = "") {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (PACK_EXCLUDES.has(entry.name)) continue;
    if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".spec.ts")) continue;
    const abs = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      throw new Error(`Symlink not allowed in extension package: ${abs}`);
    }
    if (entry.isDirectory()) {
      results.push(...collectFiles(abs, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

function packExtension(extDir, outTarGz) {
  const files = collectFiles(extDir);
  if (files.length === 0) {
    throw new Error(`No files to pack in ${extDir}`);
  }
  fs.mkdirSync(path.dirname(outTarGz), { recursive: true });
  try {
    execFileSync(
      "tar",
      [
        "--sort=name",
        "--mtime=@0",
        "--owner=0",
        "--group=0",
        "--numeric-owner",
        "-czf",
        outTarGz,
        "-C",
        extDir,
        "--",
        ...files,
      ],
      { stdio: "pipe", env: { ...process.env, GZIP: "-n" } },
    );
  } catch {
    execFileSync("tar", ["-czf", outTarGz, "-C", extDir, "--", ...files], { stdio: "inherit" });
  }
}

function cmdBuild(flags) {
  const config = readJson(CONFIG_PATH);
  const outDir = path.resolve(ROOT, typeof flags.out === "string" ? flags.out : "dist");
  const packagesDir = path.join(outDir, "packages");
  const baseUrlRaw = typeof flags["base-url"] === "string" ? flags["base-url"] : (config.baseUrl ?? "");
  const baseUrl = baseUrlRaw.replace(/\/+$/, "");

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(packagesDir, { recursive: true });

  const entries = [];
  const seenIds = new Set();

  if (fs.existsSync(EXTENSIONS_DIR)) {
    const dirs = fs
      .readdirSync(EXTENSIONS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !d.name.startsWith("_"))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const dir of dirs) {
      const extDir = path.join(EXTENSIONS_DIR, dir.name);
      const { manifest, version, runtime, permissions } = validateExtension(extDir);
      if (seenIds.has(manifest.id)) {
        throw new Error(`Duplicate extension id "${manifest.id}"`);
      }
      seenIds.add(manifest.id);

      const archiveRel = `packages/${manifest.id}-${version}.tar.gz`;
      const archiveAbs = path.join(outDir, archiveRel);
      packExtension(extDir, archiveAbs);

      const sha256 = sha256File(archiveAbs);
      const bytes = fs.statSync(archiveAbs).size;
      const meta = config.catalog?.[manifest.id] ?? {};

      entries.push({
        id: manifest.id,
        name: manifest.name ?? manifest.id,
        description: manifest.description ?? "",
        version,
        author: meta.author ?? config.maintainer ?? "",
        category: meta.category ?? "general",
        tags: Array.isArray(meta.tags) ? meta.tags : [],
        icon: meta.icon ?? null,
        homepage: meta.homepage ?? config.homepage ?? null,
        runtime,
        engines: manifest.engines ?? {},
        sdk: manifest.sdk ?? null,
        permissions,
        archiveUrl: baseUrl ? `${baseUrl}/${archiveRel}` : archiveRel,
        sha256,
        bytes,
      });

      console.log(`  packed ${manifest.id}@${version} (${bytes} B, sha256:${sha256.slice(0, 12)}…)`);
    }
  }

  const privateKey = loadPrivateKey(flags.key);
  const publicKeyB64 = privateKey
    ? ed25519RawPublicKeyBase64(crypto.createPublicKey(privateKey))
    : null;

  const index = {
    schema: SCHEMA_VERSION,
    store: {
      id: config.id,
      name: config.name,
      description: config.description ?? "",
      maintainer: config.maintainer ?? "",
      homepage: config.homepage ?? null,
    },
    generatedAt: new Date().toISOString(),
    ...(publicKeyB64 ? { publicKey: publicKeyB64 } : {}),
    extensions: entries,
  };

  const indexPath = path.join(outDir, "plasma-store.json");
  const indexBytes = Buffer.from(`${JSON.stringify(index, null, 2)}\n`, "utf8");
  fs.writeFileSync(indexPath, indexBytes);

  if (privateKey && publicKeyB64) {
    const signature = crypto.sign(null, indexBytes, privateKey).toString("base64");
    const sigPath = path.join(outDir, "plasma-store.json.sig");
    fs.writeFileSync(
      sigPath,
      `${JSON.stringify({ algorithm: "ed25519", publicKey: publicKeyB64, signature }, null, 2)}\n`,
      "utf8",
    );
    console.log(`Signed index with Ed25519 key (${publicKeyB64.slice(0, 12)}…) → ${path.relative(ROOT, sigPath)}`);
  }

  console.log(`Built store with ${entries.length} extension(s) → ${path.relative(ROOT, indexPath)}`);
}

function cmdKeygen(positional) {
  const outPath = path.resolve(ROOT, positional[0] ?? "store-key.pem");
  if (fs.existsSync(outPath)) {
    throw new Error(`Refusing to overwrite existing key: ${outPath}`);
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  fs.writeFileSync(outPath, pem, { mode: 0o600 });
  const pubB64 = ed25519RawPublicKeyBase64(publicKey);
  console.log(`Private key written to ${outPath} (mode 0600 — keep secret, never commit!)`);
  console.log(`Public key (base64): ${pubB64}`);
}

function cmdVerify(positional, flags = {}) {
  const outDir = path.resolve(ROOT, positional[0] ?? "dist");
  const indexPath = path.join(outDir, "plasma-store.json");
  const indexBytes = fs.readFileSync(indexPath);
  const index = JSON.parse(indexBytes.toString("utf8"));

  if (index.schema !== SCHEMA_VERSION) {
    throw new Error(`Unsupported schema version: ${index.schema}`);
  }

  for (const ext of index.extensions ?? []) {
    if (ext.archiveUrl.startsWith("https://") || ext.archiveUrl.startsWith("http://")) {
      const localGuess = path.join(outDir, "packages", `${ext.id}-${ext.version}.tar.gz`);
      if (fs.existsSync(localGuess)) {
        const actual = sha256File(localGuess);
        if (actual !== ext.sha256) {
          throw new Error(`SHA-256 mismatch for ${ext.id}@${ext.version}`);
        }
      }
    } else {
      const archivePath = path.resolve(outDir, ext.archiveUrl);
      if (!archivePath.startsWith(outDir + path.sep)) {
        throw new Error(`Path traversal refused in archiveUrl for ${ext.id}: ${ext.archiveUrl}`);
      }
      const actual = sha256File(archivePath);
      if (actual !== ext.sha256) {
        throw new Error(`SHA-256 mismatch for ${ext.id}@${ext.version}: expected ${ext.sha256}, got ${actual}`);
      }
      const bytes = fs.statSync(archivePath).size;
      if (bytes !== ext.bytes) {
        throw new Error(`Byte size mismatch for ${ext.id}@${ext.version}: expected ${ext.bytes}, got ${bytes}`);
      }
    }
  }

  const requireSigned = Boolean(flags["require-signed"]);
  const expectedPubkey = typeof flags["expected-pubkey"] === "string"
    ? flags["expected-pubkey"].trim()
    : null;
  const sigPath = path.join(outDir, "plasma-store.json.sig");
  if (fs.existsSync(sigPath)) {
    const sig = readJson(sigPath);
    if (sig.algorithm !== "ed25519") {
      throw new Error(`Unsupported signature algorithm: ${sig.algorithm}`);
    }
    const sigPub = String(sig.publicKey ?? "").trim();
    if (index.publicKey && String(index.publicKey).trim() !== sigPub) {
      throw new Error("Public key mismatch between plasma-store.json and plasma-store.json.sig");
    }
    if (expectedPubkey && sigPub !== expectedPubkey) {
      throw new Error(`Public key mismatch: expected ${expectedPubkey}, got ${sigPub}`);
    }
    const pubKey = ed25519PublicKeyFromRawBase64(sigPub);
    const ok = crypto.verify(null, indexBytes, pubKey, Buffer.from(sig.signature, "base64"));
    if (!ok) {
      throw new Error("Ed25519 signature verification FAILED");
    }
    console.log(`Signature OK (ed25519, key ${sigPub.slice(0, 12)}…)`);
  } else if (requireSigned || expectedPubkey || index.publicKey) {
    throw new Error("plasma-store.json.sig is required but missing");
  } else {
    console.log("Unsigned index (SHA-256 package hashes verified)");
  }

  console.log(`Verified ${index.extensions.length} extension(s) in ${outDir}`);
}

function cmdServe(positional, flags) {
  const port = Number(positional[0] ?? 8787);
  const outDir = path.resolve(ROOT, typeof flags.out === "string" ? flags.out : "dist");
  if (!fs.existsSync(path.join(outDir, "plasma-store.json"))) {
    console.log("dist/plasma-store.json missing — running build first…");
    cmdBuild(flags);
  }

  const mime = {
    ".json": "application/json; charset=utf-8",
    ".sig": "application/json; charset=utf-8",
    ".gz": "application/gzip",
    ".tgz": "application/gzip",
    ".zip": "application/zip",
  };

  const server = http.createServer((req, res) => {
    let reqPath;
    try {
      reqPath = decodeURIComponent((req.url ?? "/").split("?")[0]);
    } catch {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }
    const rel = reqPath === "/" ? "plasma-store.json" : reqPath.replace(/^\/+/, "");
    const abs = path.resolve(outDir, rel);
    if (!abs.startsWith(outDir + path.sep) && abs !== outDir) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(abs);
    res.writeHead(200, {
      "Content-Type": mime[ext] ?? "application/octet-stream",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": ext === ".json" || ext === ".sig" ? "no-cache" : "public, max-age=31536000, immutable",
    });
    fs.createReadStream(abs).pipe(res);
    console.log(`${req.method} ${reqPath} -> 200`);
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(`Plasma Store dev server running at http://127.0.0.1:${port}/plasma-store.json`);
  });
}

try {
  const { command, flags, positional } = parseArgs(process.argv.slice(2));
  if (command === "build") cmdBuild(flags);
  else if (command === "keygen") cmdKeygen(positional);
  else if (command === "verify") cmdVerify(positional, flags);
  else if (command === "serve") cmdServe(positional, flags);
  else {
    console.error(`Unknown command: ${command}`);
    process.exit(1);
  }
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
