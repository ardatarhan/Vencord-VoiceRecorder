/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./style.css";

import { addChatBarButton, ChatBarButton, ChatBarButtonFactory, removeChatBarButton } from "@api/ChatButtons";
import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { findByPropsLazy } from "@webpack";
import { ChannelStore, FluxDispatcher, GuildStore, MediaEngineStore, Menu, React, showToast, useEffect, useState, UserStore, VoiceStateStore } from "@webpack/common";
import type * as NativeModule from "./native";
import { parseAecDump } from "./parser";
import type { DumpSegment } from "./parser";

const Native = VencordNative.pluginHelpers.VoiceRecorder as PluginNative<typeof NativeModule>;
const VoiceActions = findByPropsLazy("selectVoiceChannel") as {
    selectVoiceChannel(channelId: string | null): void;
};
const logger = new Logger("VoiceRecorder");

let armed = true;
let recording = false;
let reconnecting = false;
let recordingStartedAt = 0;
let pollTimer: number | undefined;
let lastOwnChannelId: string | null = null;
let recordingChannelId: string | null = null;
const fileOffsets = new Map<string, number>();
let lastConfig = { sampleRate: 16000, channels: 1 };

function currentVoiceChannelId(): string | null {
    const selfId = UserStore.getCurrentUser()?.id;
    if (!selfId) return null;
    return VoiceStateStore.getVoiceStateForUser(selfId)?.channelId ?? null;
}

function buildLocationSlug(channelId: string | null): string {
    if (!channelId) return "Ses";
    const ch = ChannelStore.getChannel(channelId);
    if (!ch) return `Kanal-${channelId.slice(-4)}`;
    const guild = ch.guild_id ? GuildStore.getGuild(ch.guild_id) : null;
    const raw = guild ? `${guild.name}_${ch.name || "Ses"}` : (ch.name || "DM-Arama");
    const slug = raw.replace(/[^a-zA-Z0-9ğüşöçıİĞÜŞÖÇ_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    return slug || "Ses";
}
const heardPcm = new Map<string, PcmTarget>();
const micPcm = new Map<string, PcmTarget>();

const stateListeners = new Set<() => void>();

function notifyStateChanged() {
    for (const listener of stateListeners) {
        try {
            listener();
        } catch { }
    }
}

function formatElapsed(ms: number): string {
    const totalSeconds = Math.floor(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

const MicIcon = ({ armed: isArmed, recording: isRecording }: { armed: boolean; recording: boolean; }) => (
    <span
        style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            fontSize: 18,
            lineHeight: "20px",
            opacity: isRecording || isArmed ? 1 : 0.45
        }}
    >
        {isRecording && <span className="vc-vr-rec-dot" />}
        <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill={isRecording ? "#f23f43" : isArmed ? "#23a55a" : "currentColor"}
        >
            <path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.91-3c-.49 0-.9.36-.98.85C16.52 14.2 14.47 16 12 16s-4.52-1.8-4.93-4.15c-.08-.49-.49-.85-.98-.85-.61 0-1.09.54-1 1.14.49 3 2.89 5.35 5.91 5.78V20c0 .55.45 1 1 1s1-.45 1-1v-2.08c3.02-.43 5.42-2.78 5.91-5.78.1-.6-.39-1.14-1-1.14z" />
        </svg>
    </span>
);

function useRecorderState(): { isArmed: boolean; isRecording: boolean; elapsedMs: number; } {
    const [isArmed, setIsArmed] = useState(armed);
    const [isRecording, setIsRecording] = useState(recording);
    const [elapsedMs, setElapsedMs] = useState(0);

    useEffect(() => {
        const listener = () => {
            setIsArmed(armed);
            setIsRecording(recording);
        };
        stateListeners.add(listener);
        return () => {
            stateListeners.delete(listener);
        };
    }, []);

    useEffect(() => {
        if (!isRecording) return;
        const interval = window.setInterval(() => {
            setElapsedMs(Date.now() - recordingStartedAt);
        }, 1000);
        return () => window.clearInterval(interval);
    }, [isRecording]);

    return { isArmed, isRecording, elapsedMs };
}

function toggleArmedMode(forceToggle = false) {
    setAecDump(true);
    const inVoice = Boolean(currentVoiceChannelId());

    // Kayıt aktifken sohbet çubuğundaki 🎙️ butonuna basılırsa:
    // Kayıt Modunu (autoRecord) KAPATMA — sadece o anki kaydı bitirip WAV olarak kaydet!
    if (recording && !forceToggle) {
        void stopRecordingAndSave(true);
        return;
    }

    // Seste iken kayıt durmuşsa ve 🎙️ butonuna basılırsa: hemen yeni kayıt başlat
    if (!recording && inVoice && !forceToggle) {
        armed = true;
        settings.store.autoRecord = true;
        notifyStateChanged();
        void startRecording(true);
        return;
    }

    const nextArmed = !armed;
    armed = nextArmed;
    settings.store.autoRecord = nextArmed;
    notifyStateChanged();

    if (nextArmed) {
        if (inVoice) {
            void startRecording(true);
        } else {
            showToast({
                text: "🟢 Kayıt Modu AÇIK — bundan sonra girdiğin ses kanalları otomatik kaydedilecek",
                variant: "success"
            });
        }
    } else {
        if (recording) {
            void stopRecordingAndSave(true);
        }
        showToast({ text: "⚪ Otomatik Kayıt Modu kapatıldı" });
    }
}

const VoiceRecorderButton: ChatBarButtonFactory = ({ isAnyChat }) => {
    if (!isAnyChat) return null;
    const { isArmed, isRecording, elapsedMs } = useRecorderState();

    const tooltip = isRecording
        ? `🔴 Kaydediliyor (${formatElapsed(elapsedMs)}) — Şimdi WAV olarak kaydetmek için tıkla`
        : isArmed
            ? "🟢 Kayıt Modu AÇIK — Girdiğin ses kanalları otomatik kaydedilir (sesteysen kaydı başlatmak için tıkla)"
            : "🎙️ Kayıt Modu KAPALI — Açmak için tıkla";

    return (
        <ChatBarButton
            tooltip={tooltip}
            onClick={() => toggleArmedMode(false)}
        >
            <MicIcon armed={isArmed} recording={isRecording} />
        </ChatBarButton>
    );
};

interface PcmTarget {
    pcmPath: string;
    sampleRate: number;
    channels: number;
    bytes: number;
}

const settings = definePluginSettings({
    autoRecord: {
        type: OptionType.BOOLEAN,
        description: "Kayıt Modu durumu (sohbet çubuğundaki 🎙️ butonuyla da açılıp kapanır)",
        default: true,
        restartNeeded: false
    },
    pollSeconds: {
        type: OptionType.NUMBER,
        description: "Yeni ses kaç saniyede bir diske aktarılsın (küçük = daha akıcı)",
        default: 4,
        min: 2,
        max: 30,
        restartNeeded: false
    },
    saveDir: {
        type: OptionType.STRING,
        description: "Kayıtların kaydedileceği klasör (~ destekler)",
        default: "~/Downloads/discord-recordings",
        restartNeeded: false
    },
    saveMicTrack: {
        type: OptionType.BOOLEAN,
        description: "Mikrofonunu da ayrı bir WAV olarak kaydet",
        default: true,
        restartNeeded: false
    }
});

function saveDir(): string {
    return settings.store.saveDir.replace(/\/+$/, "");
}

function canRecord(): boolean {
    const engine = MediaEngineStore.getMediaEngine();
    return typeof engine?.setAecDump === "function";
}

function setAecDump(enabled: boolean): boolean {
    try {
        FluxDispatcher.dispatch({ type: "MEDIA_ENGINE_SET_AEC_DUMP", enabled });
        const engine = MediaEngineStore.getMediaEngine();
        engine?.setAecDump?.(enabled);
        return true;
    } catch (error) {
        logger.error("setAecDump failed", error);
        return false;
    }
}

function pcmTarget(map: Map<string, PcmTarget>, sampleRate: number, channels: number, kind: string): PcmTarget {
    const key = `${sampleRate}:${channels}`;
    let target = map.get(key);
    if (!target) {
        target = {
            pcmPath: `${saveDir()}/tmp-${kind}-${sampleRate}x${channels}.pcm`,
            sampleRate,
            channels,
            bytes: 0
        };
        map.set(key, target);
    }
    return target;
}

async function appendSegment(map: Map<string, PcmTarget>, segment: DumpSegment, kind: string, mono: boolean): Promise<void> {
    const target = pcmTarget(
        map,
        segment.sampleRate,
        mono ? 1 : segment.channels,
        kind
    );
    const chunks = mono ? segment.micChunks : segment.heardChunks;
    for (const chunk of chunks) {
        await Native.appendPcm(target.pcmPath, chunk);
        target.bytes += chunk.length;
    }
}

async function pollOnce(): Promise<void> {
    const files = await Native.listDumpFiles();
    if (recording) {
        logger.info(
            `[poll] dump dosyaları: ${files.length === 0 ? "YOK (henüz oluşmadı)" : files.map(f => `${f.name}=${f.size}B`).join(", ")}`
                + ` | offsets: ${[...fileOffsets.entries()].map(([n, o]) => `${n}=${o}`).join(", ") || "boş"}`
                + ` | biriken: duyulan=${[...heardPcm.values()].reduce((a, t) => a + t.bytes, 0)}B, mikrofon=${[...micPcm.values()].reduce((a, t) => a + t.bytes, 0)}B`
        );
    }
    for (const file of files) {
        let offset = fileOffsets.get(file.name);
        if (offset === undefined || file.size < offset) {
            // Yeni dosya ya da Discord dosyayı sıfırladı
            offset = 0;
        }
        if (file.size === offset) continue;

        const tail = await Native.readFileRange(file.path, offset, file.size);
        if (!tail || tail.length === 0) continue;

        const parsed = parseAecDump(tail, lastConfig);
        if (parsed.consumedBytes === 0) {
            // Hiç eksiksiz event ayrıştırılamadı (bozuk tampon) — kilitlenmeyi önlemek için atla
            logger.warn(`${file.name}: ${tail.length} bayt ayrıştırılamadı, atlanıyor`);
            fileOffsets.set(file.name, file.size);
            continue;
        }

        fileOffsets.set(file.name, offset + parsed.consumedBytes);

        for (const segment of parsed.segments) {
            lastConfig = { sampleRate: segment.sampleRate, channels: segment.channels };
            if (segment.heardChunks.length > 0) {
                await appendSegment(heardPcm, segment, "duyulan", false);
            }
            if (segment.micChunks.length > 0 && settings.store.saveMicTrack) {
                await appendSegment(micPcm, segment, "mikrofon", true);
            }
        }
    }
}

async function finalizeRecording(manual: boolean): Promise<void> {
    const dir = saveDir();
    const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
    const locSlug = buildLocationSlug(recordingChannelId ?? lastOwnChannelId);

    try {
        const dumpFiles = await Native.listDumpFiles();
        logger.info(
            `[finalize] dump: ${dumpFiles.length === 0 ? "YOK" : dumpFiles.map(f => `${f.name}=${f.size}B`).join(", ")}` +
            ` | pcm hedefleri: ${[...heardPcm.values(), ...micPcm.values()].map(t => `${t.pcmPath.split("/").pop()}=${t.bytes}B`).join(", ") || "yok"}`
        );

        await pollOnce();

        let savedCount = 0;
        let lastPath = "";
        let totalBytes = 0;

        for (const target of heardPcm.values()) {
            if (target.bytes < 1024) continue;
            const multi = heardPcm.size > 1;
            const suffix = multi ? `-${target.sampleRate}hz` : "";
            const path = await Native.pcmToWav(
                target.pcmPath,
                `${dir}/REC-${stamp}-${locSlug}-duyulan${suffix}.wav`,
                target.sampleRate,
                target.channels
            );
            if (path) {
                savedCount += 1;
                lastPath = path;
                totalBytes += target.bytes;
            }
        }

        if (settings.store.saveMicTrack) {
            for (const target of micPcm.values()) {
                if (target.bytes < 1024) continue;
                const multi = micPcm.size > 1;
                const suffix = multi ? `-${target.sampleRate}hz` : "";
                const path = await Native.pcmToWav(
                    target.pcmPath,
                    `${dir}/REC-${stamp}-${locSlug}-mikrofon${suffix}.wav`,
                    target.sampleRate,
                    target.channels
                );
                if (path) {
                    savedCount += 1;
                    lastPath = path;
                    totalBytes += target.bytes;
                }
            }
        }

        for (const target of [...heardPcm.values(), ...micPcm.values()]) {
            await Native.removeFile(target.pcmPath);
        }
        heardPcm.clear();
        micPcm.clear();
        // Hâlâ ses kanalındaysak C++ motorunun açık tuttuğu aecdump0 dosyasını silme (unlink etme)!
        // Sadece sesten tamamen çıkıldıysa diskteki dump dosyalarını temizle ve offset'leri sıfırla.
        if (!currentVoiceChannelId()) {
            fileOffsets.clear();
            await Native.clearDumpFiles();
        }

        setAecDump(true);
        const seconds = totalBytes / 2 / (lastConfig.sampleRate * lastConfig.channels);
        if (savedCount > 0) {
            showToast({
                text: `🎙️ ${savedCount} WAV kaydedildi (~${Math.round(seconds)} sn ses): ${lastPath}`,
                variant: "success",
                duration: 8000
            });
        } else if (manual) {
            showToast({
                text: "🎙️ Kayıt bitti ama yeterli ses verisi birikmedi",
                variant: "critical",
                duration: 8000
            });
        }
    } catch (error) {
        logger.error("finalize failed", error);
        showToast({ text: "🎙️ Kayıt kaydedilirken hata oluştu (console'a bak)", variant: "critical" });
    }
}

async function rescueOrphanedPcm(): Promise<void> {
    try {
        const orphans = await Native.listTmpPcm(saveDir());
        const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
        let rescued = 0;

        for (const orphan of orphans) {
            // tmp-duyulan-48000x2.pcm -> rate=48000, channels=2
            const match = /tmp-duyulan-(\d+)x(\d+)\.pcm$/.exec(orphan.name)
                ?? /tmp-mikrofon-(\d+)x(\d+)\.pcm$/.exec(orphan.name);
            const rate = match ? Number(match[1]) : 48000;
            const channels = match ? Number(match[2]) : 1;
            const kind = orphan.name.includes("duyulan") ? "duyulan" : "mikrofon";

            const path = await Native.pcmToWav(orphan.path, `${saveDir()}/REC-${stamp}-kurtarilan-${kind}.wav`, rate, channels);
            if (path) rescued += 1;
        }

        if (rescued > 0) {
            showToast({
                text: `🎙️ Önceki kesilen kayıttan ${rescued} dosya kurtarıldı (REC-...-kurtarilan)`,
                variant: "success",
                duration: 8000
            });
        }
    } catch (error) {
        logger.error("rescue failed", error);
    }
}

async function startRecording(manual: boolean): Promise<void> {
    if (recording) return;
    if (!canRecord()) {
        if (manual) showToast({ text: "❌ Bu Discord sürümü setAecDump desteklemiyor", variant: "critical" });
        return;
    }

    await rescueOrphanedPcm();

    const currentChId = lastOwnChannelId ?? currentVoiceChannelId();
    recordingChannelId = currentChId;

    lastConfig = { sampleRate: 16000, channels: 1 };

    setAecDump(true);
    recording = true;
    recordingStartedAt = Date.now();
    notifyStateChanged();

    const pollMs = Math.max(2, settings.store.pollSeconds) * 1000;
    clearInterval(pollTimer);
    pollTimer = window.setInterval(() => {
        void pollOnce();
    }, pollMs);

    window.setTimeout(() => {
        void (async () => {
            await pollOnce();
            // Eğer odaya önceden aec_dump=0 iken girildiyse C++ LocalUser dump açmamıştır;
            // ses kanalını hızlıca yenileyerek LocalUser::LocalUser() -> StartAecDump() tetikle.
            const files = await Native.listDumpFiles();
            const targetCh = currentVoiceChannelId();
            if (recording && files.length === 0 && targetCh && !reconnecting) {
                reconnecting = true;
                logger.warn("Dump dosyası oluşmamış, StartAecDump için ses bağlantısı yenileniyor…");
                setAecDump(true);
                VoiceActions.selectVoiceChannel(null);
                window.setTimeout(() => {
                    setAecDump(true);
                    VoiceActions.selectVoiceChannel(targetCh);
                    window.setTimeout(() => {
                        reconnecting = false;
                    }, 2000);
                }, 350);
            }
        })();
    }, 1500);

    const chName = currentChId ? ChannelStore.getChannel(currentChId)?.name : null;
    showToast({
        text: chName ? `🔴 Ses kaydı başladı (#${chName})` : "🔴 Ses kaydı başladı",
        variant: "success"
    });
}

async function stopRecordingAndSave(manual = false): Promise<void> {
    if (!recording) return;
    recording = false;
    notifyStateChanged();

    clearInterval(pollTimer);
    pollTimer = undefined;

    // setAecDump(false) ÇAĞIRMA: C++ motoru aktif aramada dump'ı kapatmasın ve sonraki aramaya hazır kalsın
    setAecDump(true);

    // Disk tamponunun boşalması ve son eventlerin yazılması için kısa bekleme
    window.setTimeout(() => {
        void finalizeRecording(manual);
    }, 700);
}

interface VoiceStateUpdateAction {
    voiceStates?: Array<{
        userId?: string;
        channelId?: string | null;
    }>;
    initial?: boolean;
}

interface ChannelContextProps {
    channel?: {
        id: string;
        name?: string;
        guild_id?: string;
        type?: number;
        isGuildVocal?: () => boolean;
        isVocal?: () => boolean;
    };
}

function isVoiceChannel(channel: ChannelContextProps["channel"]): boolean {
    if (!channel) return false;
    if (typeof channel.isGuildVocal === "function") return channel.isGuildVocal();
    if (typeof channel.isVocal === "function") return channel.isVocal();
    return channel.type === 2 || channel.type === 13;
}

const voiceChannelContextMenu: NavContextMenuPatchCallback = (children, { channel }: ChannelContextProps) => {
    if (!channel?.id || !isVoiceChannel(channel)) return;

    children.push(
        <Menu.MenuSeparator />,
        <Menu.MenuItem
            id="vc-vr-channel-menu"
            label={recording ? "🔴 Ses Kaydedici (Kaydediliyor…)" : armed ? "🟢 Ses Kaydedici (Hazır)" : "🎙️ Ses Kaydedici (Kapalı)"}
        >
            {recording && (
                <Menu.MenuItem
                    id="vc-vr-save-now"
                    label="💾 Şu Anki Kaydı Bitir ve WAV Olarak Kaydet"
                    color="danger"
                    action={() => {
                        void stopRecordingAndSave(true);
                    }}
                />
            )}
            <Menu.MenuItem
                id="vc-vr-toggle-armed"
                label={armed ? "⚪ Otomatik Kayıt Modunu Kapat" : "🟢 Otomatik Kayıt Modunu Aç (Girdiğin Sesleri Kaydet)"}
                action={() => toggleArmedMode(true)}
            />
        </Menu.MenuItem>
    );
};

export default definePlugin({
    name: "VoiceRecorder",
    description: "🎙️ Sunucu ses kanalları ve DM aramalarında duyduğun her şeyi (+ mikrofonunu) otomatik ve kesintisiz WAV olarak kaydeder.",
    authors: [{ name: "Arda", id: 1553799265682194432n }],
    dependencies: ["ChatInputButtonAPI", "ContextMenuAPI"],
    settings,

    contextMenus: {
        "channel-context": voiceChannelContextMenu
    },

    toolboxActions: {
        "🎙️ Kayıt Modu Aç/Kapat": () => {
            toggleArmedMode(true);
        },
        "💾 Aktif Ses Kaydını Şimdi Kaydet": () => {
            if (recording) {
                void stopRecordingAndSave(true);
            } else {
                showToast({ text: "Şu anda aktif bir ses kaydı yok" });
            }
        }
    },

    flux: {
        CONNECTION_OPEN() {
            setAecDump(true);
        },

        VOICE_CHANNEL_SELECT({ channelId }: { channelId?: string | null; }) {
            if (channelId) {
                // Hangi ses kanalına tıklanırsa tıklansın LocalUser oluşmadan önce bayrağı 1 yap
                setAecDump(true);
            }
        },

        RTC_CONNECTION_STATE({ state }: { state?: string; }) {
            if (state === "CONNECTING" || state === "AWAITING_ENDPOINT" || state === "AUTHENTICATING") {
                setAecDump(true);
            }
            if (armed && state === "RTC_CONNECTED" && !recording) {
                void startRecording(false);
            }
        },

        VOICE_STATE_UPDATES({ voiceStates }: VoiceStateUpdateAction) {
            if (!Array.isArray(voiceStates)) return;
            const selfId = UserStore.getCurrentUser()?.id;
            if (!selfId) return;

            const own = voiceStates.find(state => state.userId === selfId);
            if (!own) return;

            const nextChannelId = own.channelId ?? null;
            const previous = lastOwnChannelId;
            lastOwnChannelId = nextChannelId;

            if (reconnecting) return;

            if (!previous && nextChannelId && armed) {
                void startRecording(false);
            } else if (previous && nextChannelId && previous !== nextChannelId && recording) {
                // Bir ses odasından diğerine doğrudan geçildiyse, ilk odayı kaydet ve yeni odayı başlat
                void stopRecordingAndSave(false).then(() => {
                    if (armed) {
                        window.setTimeout(() => {
                            void startRecording(false);
                        }, 900);
                    }
                });
            } else if (previous && !nextChannelId) {
                if (recording) {
                    void stopRecordingAndSave(false);
                } else {
                    fileOffsets.clear();
                    void Native.clearDumpFiles();
                }
            }
        }
    },

    start() {
        try {
            armed = settings.store.autoRecord !== false;
            addChatBarButton("vc-voice-recorder", VoiceRecorderButton, () => <MicIcon armed={armed} recording={false} />);

            setAecDump(true);

            lastOwnChannelId = currentVoiceChannelId();
            if (lastOwnChannelId && armed) {
                void startRecording(false);
            }
        } catch { }
    },

    stop() {
        removeChatBarButton("vc-voice-recorder");
        clearInterval(pollTimer);
        pollTimer = undefined;
        recording = false;
        setAecDump(false);
    }
});
