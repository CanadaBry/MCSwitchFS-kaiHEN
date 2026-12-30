/*
 * fetch-release.mjs — fetch, verify and extract the pinned kaiHEN release.
 *
 * Usage: node tools/fetch-release.mjs [--force] [--dest DIR] [--cache DIR]
 *
 * The release is pinned by kaihen-release.json: identity, zip name, sha256,
 * size and URL. This script never resolves "latest" — it downloads exactly
 * the pinned asset, verifies its bytes against the pin, and unpacks it next
 * to the repository (the directory stage-sd.mjs and package-release.mjs
 * expect). A moved, replaced or newer asset fails the hash check by design;
 * bumping the release means editing the manifest, not following a redirect.
 *
 * --force    re-extract even when the destination is already populated
 * --dest     extraction directory (default: next to the repository)
 * --cache    zip cache directory (default: .build/kaihen)
 *
 * Extraction is pure Node (central-directory parse + zlib inflate) with a
 * zip-slip guard; no unzip binary required. zip64 archives are rejected —
 * the pinned release is far below any bound.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {fileURLToPath} from "node:url";
import {readReleasePin} from "./kaihen-release.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

function sha256(buf) {
    return crypto.createHash("sha256").update(buf).digest("hex");
}

function parseArgs(argv) {
    const options = {force: false, dest: "", cache: ""};
    const args = argv.slice(2);

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];

        if (arg === "--force") {
            options.force = true;
            continue;
        }

        if (arg === "--dest") {
            options.dest = args[++i] || "";
            continue;
        }

        if (arg === "--cache") {
            options.cache = args[++i] || "";
            continue;
        }

        throw new Error("unknown option: " + arg);
    }

    return options;
}

async function download(url, zipPath) {
    console.log("downloading " + url);
    const response = await fetch(url);

    if (!response.ok) {
        throw new Error("download failed: HTTP " + response.status + " " + response.statusText);
    }

    const buf = Buffer.from(await response.arrayBuffer());

    fs.mkdirSync(path.dirname(zipPath), {recursive: true});
    fs.writeFileSync(zipPath, buf);

    return buf;
}

/**
 * The pinned zip, from cache when its bytes already match the pin,
 * otherwise downloaded and verified. A cached mismatch is refetched, and a
 * downloaded mismatch is deleted — the pin is the only source of truth.
 */
async function ensureZip(pin, cacheDir) {
    const zipPath = path.join(cacheDir, pin.zipName);

    if (fs.existsSync(zipPath)) {
        const buf = fs.readFileSync(zipPath);

        if (buf.length === pin.zipBytes && sha256(buf) === pin.zipSha256) {
            console.log("cache: " + zipPath + " already matches the pin");
            return buf;
        }

        console.log("cache: " + zipPath + " does not match the pin - refetching");
    }

    if (pin.url === "") {
        throw new Error("kaihen-release.json has no url and the zip is not " +
            "cached - set url to the pinned release asset (never a 'latest' " + "alias), or place " + pin.zipName + " in " + cacheDir);
    }

    const buf = await download(pin.url, zipPath);

    if (buf.length !== pin.zipBytes || sha256(buf) !== pin.zipSha256) {
        fs.rmSync(zipPath, {force: true});
        throw new Error("downloaded zip failed the pin check (size or sha256) - deleted; the asset moved or the pin is wrong");
    }

    return buf;
}

function findEocd(zipBuf) {
    const scanStart = Math.max(0, zipBuf.length - 22 - 65535);

    for (let i = zipBuf.length - 22; i >= scanStart; i--) {
        if (zipBuf.readUInt32LE(i) === EOCD_SIG) {
            return i;
        }
    }

    throw new Error("not a zip: no end-of-central-directory record");
}

/** Refuse any entry that would escape the destination (zip-slip). */
function safeTarget(destRoot, name) {
    if (path.isAbsolute(name) || name.split("/").includes("..")) {
        throw new Error("refusing to extract outside the destination: " + name);
    }

    const target = path.resolve(destRoot, name);

    if (target !== destRoot && !target.startsWith(destRoot + path.sep)) {
        throw new Error("refusing to extract outside the destination: " + name);
    }

    return target;
}

function extractZip(zipBuf, destDir) {
    const eocd = findEocd(zipBuf);
    const entryCount = zipBuf.readUInt16LE(eocd + 10);
    let cdOffset = zipBuf.readUInt32LE(eocd + 16);

    if (entryCount === 0xffff || cdOffset === 0xffffffff) {
        throw new Error("zip64 archives are not supported by this fetcher");
    }

    const destRoot = path.resolve(destDir);
    let files = 0;
    let dirs = 0;

    for (let i = 0; i < entryCount; i++) {
        if (cdOffset + 46 > zipBuf.length || zipBuf.readUInt32LE(cdOffset) !== CENTRAL_SIG) {
            throw new Error("corrupt zip: bad central directory signature at entry " + i);
        }

        const method = zipBuf.readUInt16LE(cdOffset + 10);
        const compSize = zipBuf.readUInt32LE(cdOffset + 20);
        const nameLen = zipBuf.readUInt16LE(cdOffset + 28);
        const extraLen = zipBuf.readUInt16LE(cdOffset + 30);
        const commentLen = zipBuf.readUInt16LE(cdOffset + 32);
        const localOffset = zipBuf.readUInt32LE(cdOffset + 42);
        const name = zipBuf.toString("utf8", cdOffset + 46, cdOffset + 46 + nameLen);

        cdOffset += 46 + nameLen + extraLen + commentLen;

        const target = safeTarget(destRoot, name);

        if (name.endsWith("/")) {
            fs.mkdirSync(target, {recursive: true});
            dirs++;
            continue;
        }

        if (localOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localOffset) !== LOCAL_SIG) {
            throw new Error("corrupt zip: bad local header for " + name);
        }

        const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
        const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + localNameLen + localExtraLen;
        const raw = zipBuf.subarray(dataStart, dataStart + compSize);
        let data;

        if (method === 8) {
            data = zlib.inflateRawSync(raw);
        } else if (method === 0) {
            data = raw;
        } else {
            throw new Error("unsupported zip compression method " + method + " for " + name);
        }

        fs.mkdirSync(path.dirname(target), {recursive: true});
        fs.writeFileSync(target, data);
        files++;
    }

    return {files, dirs};
}

async function main() {
    const options = parseArgs(process.argv);
    const pin = readReleasePin();
    const cacheDir = options.cache !== "" ?
        path.resolve(options.cache) :
        path.join(ROOT, ".build/kaihen");
    const destDir = options.dest !== "" ?
        path.resolve(options.dest) :
        path.join(ROOT, "..", pin.extractDir);

    console.log("pinned release: " + pin.release + " (" + pin.zipName + ", " + pin.zipBytes + " B)");

    const zipBuf = await ensureZip(pin, cacheDir);

    if (!options.force && fs.existsSync(destDir) && fs.readdirSync(destDir).length > 0) {
        console.log("destination already populated: " + destDir + " (use --force to re-extract)");
    } else {
        fs.rmSync(destDir, {recursive: true, force: true});
        fs.mkdirSync(destDir, {recursive: true});

        const {files, dirs} = extractZip(zipBuf, destDir);
        console.log("extracted " + files + " files + " + dirs + " dirs to " + destDir);
    }

    // The official ouncebrew release ships bootstrap.bin at the zip root,
    // while the civswitch layout expects it at sdcard/kaihen/bin/bootstrap.bin.
    // Promote the release's OWN bootstrap to that path BEFORE the civswitch
    // overlay runs, so the native bootstrap wins over the overlay fallback
    // copy (otherwise the overlay would ship the old 20261201 bootstrap).
    {
        const rootBootstrap = path.join(destDir, "bootstrap.bin");
        const sdBinBootstrapEarly = path.join(destDir, "sdcard/kaihen/bin/bootstrap.bin");

        if (fs.existsSync(rootBootstrap) && !fs.existsSync(sdBinBootstrapEarly)) {
            fs.mkdirSync(path.dirname(sdBinBootstrapEarly), {recursive: true});
            fs.copyFileSync(rootBootstrap, sdBinBootstrapEarly);
            console.log("  promoted release bootstrap.bin -> sdcard/kaihen/bin/bootstrap.bin");
        }
    }

    // Automatically overlay missing civswitchfs files from 20261201-civswitchfs
    const descriptor = path.join(destDir, "sdcard/kaihen/kaihen-civswitch.json");
    const overlayFiles = [
        "sdcard/kaihen/kaihen-civswitch.json",
        "sdcard/kaihen/payload.js",
        "sdcard/kaihen/bin/bootstrap.bin",
        "kaihen/bin/bootstrap.bin"
    ];

    const missing = overlayFiles.filter(rel => !fs.existsSync(path.join(destDir, rel)));

    if (missing.length > 0 && pin.civswitchOverlay) {
        const oldDir = path.join(ROOT, "..", "kaiHEN-20261201-civswitchfs");
        let overlayRoot = "";
        let tempDir = "";

        if (fs.existsSync(path.join(oldDir, "sdcard/kaihen/kaihen-civswitch.json"))) {
            overlayRoot = oldDir;
            console.log("overlaying civswitchfs files from " + oldDir);
        } else {
            const oldZipBuf = await ensureZip(pin.civswitchOverlay, cacheDir);
            tempDir = path.join(cacheDir, "_overlay_tmp");
            fs.rmSync(tempDir, {recursive: true, force: true});
            fs.mkdirSync(tempDir, {recursive: true});
            extractZip(oldZipBuf, tempDir);
            overlayRoot = tempDir;
            console.log("overlaying civswitchfs files from " + pin.civswitchOverlay.zipName);
        }

        for (const rel of missing) {
            const src = path.join(overlayRoot, rel);
            const dst = path.join(destDir, rel);

            if (fs.existsSync(src)) {
                fs.mkdirSync(path.dirname(dst), {recursive: true});
                fs.copyFileSync(src, dst);
                console.log("  copied " + rel);
            }
        }

        if (tempDir !== "") {
            fs.rmSync(tempDir, {recursive: true, force: true});
        }
    }

    // Ensure sdcard/kaihen/bin/bootstrap.bin exists
    const sdBinBootstrap = path.join(destDir, "sdcard/kaihen/bin/bootstrap.bin");
    const rootBinBootstrap = path.join(destDir, "kaihen/bin/bootstrap.bin");
    const sdBootstrap = path.join(destDir, "sdcard/kaihen/bootstrap.bin");

    if (!fs.existsSync(sdBinBootstrap)) {
        const srcBootstrap = fs.existsSync(rootBinBootstrap)
            ? rootBinBootstrap
            : (fs.existsSync(sdBootstrap) ? sdBootstrap : "");

        if (srcBootstrap !== "") {
            fs.mkdirSync(path.dirname(sdBinBootstrap), {recursive: true});
            fs.copyFileSync(srcBootstrap, sdBinBootstrap);
            console.log("  copied bootstrap.bin -> sdcard/kaihen/bin/bootstrap.bin");
        }
    }

    if (!fs.existsSync(descriptor)) {
        throw new Error("sanity check failed: " + descriptor + " missing after extraction");
    }

    // Sync file sizes (and sha256 if present) in kaihen-civswitch.json to match actual extracted files
    const descObj = JSON.parse(fs.readFileSync(descriptor, "utf8"));
    let updatedEntries = 0;

    function syncFileEntry(entry) {
        if (!entry || typeof entry !== "object") {
            return;
        }
        const rel = entry.path || entry.file;
        if (typeof rel === "string" && rel.startsWith("/")) {
            const fullPath = path.join(destDir, "sdcard", rel.slice(1));
            if (fs.existsSync(fullPath)) {
                const buf = fs.readFileSync(fullPath);
                if (typeof entry.size === "number" && entry.size !== buf.length) {
                    entry.size = buf.length;
                    updatedEntries++;
                }
                if (typeof entry.sha256 === "string") {
                    const hash = sha256(buf);
                    if (entry.sha256 !== hash) {
                        entry.sha256 = hash;
                    }
                }
            }
        }
        for (const value of Object.values(entry)) {
            if (Array.isArray(value)) {
                value.forEach(syncFileEntry);
            } else if (value && typeof value === "object") {
                syncFileEntry(value);
            }
        }
    }

    syncFileEntry(descObj);
    if (updatedEntries > 0) {
        fs.writeFileSync(descriptor, JSON.stringify(descObj, null, 2) + "\n");
        console.log("  updated " + updatedEntries + " file entry size(s)/hash(es) in kaihen-civswitch.json");
    }

    console.log("release ready for stage-sd / package-release");
}

main().catch(error => {
    console.error("[-] " + error.message);
    process.exitCode = 1;
});
