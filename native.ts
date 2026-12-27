/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { app } from "electron";
import { appendFile, mkdir, open, readFile, readdir, rm, stat } from "fs/promises";
import { createReadStream } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { pipeline } from "stream/promises";

const DUMP_FILE_RE = /^aecdump\d+$/i;

function resolveDir(dir: string): string {
    if (dir === "~") return homedir();
    if (dir.startsWith("~/")) return join(homedir(), dir.slice(2));
    return dir;
}

function dumpDir(): string | null {
    try {
        return join(app.getPath("userData"), "module_data", "discord_voice");
    } catch {
        return null;
    }
}

export interface RecordingFileInfo {
    path: string;
    name: string;
    index: number;
    size: number;
}

export async function listDumpFiles(_event: Electron.IpcMainInvokeEvent): Promise<RecordingFileInfo[]> {
    const dir = dumpDir();
    if (!dir) return [];
    const result: RecordingFileInfo[] = [];
    let entries: string[];
    try {
        entries = await readdir(dir);
    } catch {
        return result;
    }

    for (const name of entries) {
        if (!DUMP_FILE_RE.test(name)) continue;
        try {
            const info = await stat(join(dir, name));
            if (!info.isFile() || info.size === 0) continue;
            const index = Number(name.slice("aecdump".length)) || 0;
            result.push({ path: join(dir, name), name, index, size: info.size });
        } catch { }
    }

    result.sort((a, b) => a.index - b.index);
    return result;
}

export async function readFileRange(_event: Electron.IpcMainInvokeEvent, filePath: string, start: number, endExclusive: number): Promise<Uint8Array | null> {
    try {
        const handle = await open(filePath, "r");
        try {
            const length = Math.max(0, endExclusive - start);
            if (length === 0) return new Uint8Array(0);
            const buf = Buffer.allocUnsafe(length);
            const { bytesRead } = await handle.read(buf, 0, length, start);
            return new Uint8Array(buf.subarray(0, bytesRead));
        } finally {
            await handle.close();
        }
    } catch {
        return null;
    }
}

export async function appendPcm(_event: Electron.IpcMainInvokeEvent, pcmPath: string, data: Uint8Array): Promise<void> {
    const target = resolveDir(pcmPath);
    await mkdir(dirname(target), { recursive: true });
    await appendFile(target, data);
}

/**
 * Ham PCM (int16 LE interleaved) dosyasını geçerli bir WAV'a sarar.
 * PCM dosyası silinir.
 */
export async function pcmToWav(_event: Electron.IpcMainInvokeEvent, pcmPath: string, wavPath: string, sampleRate: number, channels: number): Promise<string | null> {
    try {
        const source = resolveDir(pcmPath);
        const target = resolveDir(wavPath);
        await mkdir(dirname(target), { recursive: true });

        const info = await stat(source);
        const dataLength = info.size - (info.size % 2);

        const handle = await open(target, "w");
        try {
            const header = Buffer.alloc(44);
            header.write("RIFF", 0);
            header.writeUInt32LE(36 + dataLength, 4);
            header.write("WAVE", 8);
            header.write("fmt ", 12);
            header.writeUInt32LE(16, 16);
            header.writeUInt16LE(1, 20);
            header.writeUInt16LE(channels, 22);
            header.writeUInt32LE(sampleRate, 24);
            header.writeUInt32LE(sampleRate * channels * 2, 28);
            header.writeUInt16LE(channels * 2, 32);
            header.writeUInt16LE(16, 34);
            header.write("data", 36);
            header.writeUInt32LE(dataLength, 40);
            await handle.write(header, 0, 44, 0);

            await pipeline(createReadStream(source), handle.createWriteStream({ start: 44 }));
        } finally {
            await handle.close();
        }

        await rm(source, { force: true });
        return target;
    } catch {
        return null;
    }
}

export async function removeFile(_event: Electron.IpcMainInvokeEvent, filePath: string): Promise<void> {
    await rm(resolveDir(filePath), { force: true });
}

export async function clearDumpFiles(_event: Electron.IpcMainInvokeEvent): Promise<void> {
    const dir = dumpDir();
    if (!dir) return;
    try {
        const entries = await readdir(dir);
        for (const name of entries) {
            if (/^(?:aecdump\d*|capture\d*\.wav|soundshare\d*\.wav)$/i.test(name)) {
                await rm(join(dir, name), { force: true });
            }
        }
    } catch { }
}

export async function listTmpPcm(_event: Electron.IpcMainInvokeEvent, dir: string): Promise<Array<{ path: string; name: string; size: number; }>> {
    const target = resolveDir(dir);
    const result: Array<{ path: string; name: string; size: number; }> = [];
    let entries: string[];
    try {
        entries = await readdir(target);
    } catch {
        return result;
    }
    for (const name of entries) {
        if (!name.startsWith("tmp-") || !name.endsWith(".pcm")) continue;
        const fullPath = join(target, name);
        try {
            const info = await stat(fullPath);
            if (info.isFile() && info.size >= 1024) {
                result.push({ path: fullPath, name, size: info.size });
            }
        } catch { }
    }
    return result;
}

export async function readFileBytes(_event: Electron.IpcMainInvokeEvent, filePath: string): Promise<Uint8Array | null> {
    try {
        const buf = await readFile(filePath);
        return new Uint8Array(buf);
    } catch {
        return null;
    }
}
