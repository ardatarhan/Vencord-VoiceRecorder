/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * WebRTC AudioProcessing debug dump (aecdump) ayrıştırıcı.
 *
 * Dosya biçimi: [u32 LE uzunluk][audioproc.Event protobuf] tekrarı.
 * Event alanları:
 *   1: varint  type (0=INIT, 1=REVERSE_STREAM, 2=STREAM, 3=CONFIG, 4=AUDIO_PROCESSING_STATE)
 *   2: message Init            { 1: sample_rate, 3: reverse_sample_rate, 9: num_reverse_channels ... }
 *   3: message ReverseStream   { 3: bytes data (interleaved int16 PCM) }
 *   4: message Stream          { 5: bytes input_data (mikrofon PCM) }
 */

export interface DumpSegment {
    sampleRate: number;
    channels: number;
    heardChunks: Uint8Array[];
    micChunks: Uint8Array[];
}

export interface ParsedDump {
    segments: DumpSegment[];
    /** Kaç baytlık bölüm eksiksiz events olarak ayrıştırıldı (kalanı yarım event, sonraki okumada tekrar gelir) */
    consumedBytes: number;
}

function readVarint(buf: Uint8Array, pos: number): [value: number, nextPos: number] {
    let result = 0;
    let shift = 0;
    let current = pos;
    while (current < buf.length) {
        const byte = buf[current];
        current += 1;
        result += (byte & 0x7f) * Math.pow(2, shift);
        if ((byte & 0x80) === 0) break;
        shift += 7;
    }
    return [result, current];
}

interface ProtoField {
    field: number;
    wireType: number;
    varint?: number;
    bytes?: Uint8Array;
}

function walkProto(buf: Uint8Array, onField: (field: ProtoField) => void): boolean {
    let pos = 0;
    while (pos < buf.length) {
        const [key, afterKey] = readVarint(buf, pos);
        pos = afterKey;
        const field: ProtoField = { field: key >>> 3, wireType: key & 7 };

        switch (field.wireType) {
            case 0: {
                const [value, afterValue] = readVarint(buf, pos);
                field.varint = value;
                pos = afterValue;
                break;
            }
            case 1:
                pos += 8;
                break;
            case 2: {
                const [len, afterLen] = readVarint(buf, pos);
                pos = afterLen;
                if (pos + len > buf.length) return false;
                field.bytes = buf.subarray(pos, pos + len);
                pos += len;
                break;
            }
            case 5:
                pos += 4;
                break;
            default:
                return false;
        }

        if (pos > buf.length) return false;
        onField(field);
    }
    return true;
}

function parseInit(buf: Uint8Array, current: DumpSegment): void {
    walkProto(buf, field => {
        if (field.wireType !== 0 || field.varint === undefined) return;
        if (field.field === 1) current.sampleRate = field.varint;
        else if (field.field === 9) current.channels = field.varint;
    });
}

/**
 * Discord'un sadeleştirilmiş şemasında PCM verisi alt mesajın en büyük
 * bytes alanında durur (ReverseStream ve Stream ikisi için de field 1).
 * 320 bayt = 16kHz mono 10ms alt sınır; onun altındakiler metadata sayılır.
 */
function largestAudioField(buf: Uint8Array): Uint8Array | null {
    let best: Uint8Array | null = null;
    walkProto(buf, field => {
        if (field.wireType === 2 && field.bytes && field.bytes.length >= 320) {
            if (!best || field.bytes.length > best.length) {
                best = field.bytes;
            }
        }
    });
    return best;
}

function copyChunk(chunk: Uint8Array): Uint8Array {
    return new Uint8Array(chunk);
}

export function parseAecDump(data: Uint8Array, initial?: { sampleRate: number; channels: number; }): ParsedDump {
    const segments: DumpSegment[] = [];
    let current: DumpSegment = {
        sampleRate: initial?.sampleRate ?? 16000,
        channels: initial?.channels ?? 1,
        heardChunks: [],
        micChunks: []
    };

    const flushCurrent = () => {
        if (current.heardChunks.length > 0 || current.micChunks.length > 0) {
            segments.push(current);
        }
    };

    let pos = 0;
    let consumed = 0;
    while (pos + 4 <= data.length) {
        const len = data[pos]
            | (data[pos + 1] << 8)
            | (data[pos + 2] << 16)
            | (data[pos + 3] << 24);
        const eventStart = pos;
        pos += 4;
        if (len <= 0 || len > data.length - pos) {
            pos = eventStart;
            break;
        }

        const event = data.subarray(pos, pos + len);
        pos += len;

        let sawValidField = false;
        walkProto(event, field => {
            sawValidField = true;
            if (field.wireType !== 2 || !field.bytes) return;
            if (field.field === 2) {
                const prevRate = current.sampleRate;
                const prevChannels = current.channels;
                parseInit(field.bytes, current);
                if (current.sampleRate !== prevRate || current.channels !== prevChannels) {
                    flushCurrent();
                    current = { ...current, heardChunks: [], micChunks: [] };
                }
            } else if (field.field === 3) {
                const audio = largestAudioField(field.bytes);
                if (audio) current.heardChunks.push(copyChunk(audio));
            } else if (field.field === 4) {
                const audio = largestAudioField(field.bytes);
                if (audio) current.micChunks.push(copyChunk(audio));
            }
        });

        if (!sawValidField) {
            pos = eventStart;
            break;
        }
        consumed = pos;
    }

    flushCurrent();
    return { segments, consumedBytes: consumed };
}

function writeAscii(buf: Uint8Array, offset: number, text: string): void {
    for (let i = 0; i < text.length; i++) {
        buf[offset + i] = text.charCodeAt(i);
    }
}

export function buildWav(pcmChunks: Uint8Array[], sampleRate: number, channels: number): Uint8Array {
    let dataLength = 0;
    for (const chunk of pcmChunks) {
        // Son chunk tek bir örneğin yarısı olabilir; 2 baytın katına yuvarla
        const usable = chunk.length - (chunk.length % 2);
        dataLength += usable;
    }

    const buffer = new Uint8Array(44 + dataLength);
    const view = new DataView(buffer.buffer);

    writeAscii(buffer, 0, "RIFF");
    view.setUint32(4, 36 + dataLength, true);
    writeAscii(buffer, 8, "WAVE");
    writeAscii(buffer, 12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, channels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * channels * 2, true);
    view.setUint16(32, channels * 2, true);
    view.setUint16(34, 16, true);
    writeAscii(buffer, 36, "data");
    view.setUint32(40, dataLength, true);

    let offset = 44;
    for (const chunk of pcmChunks) {
        const usable = chunk.length - (chunk.length % 2);
        buffer.set(chunk.subarray(0, usable), offset);
        offset += usable;
    }

    return buffer;
}

export function concatBytes(chunks: Uint8Array[]): Uint8Array {
    let total = 0;
    for (const chunk of chunks) total += chunk.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
}
