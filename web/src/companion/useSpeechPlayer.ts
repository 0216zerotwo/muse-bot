import { useCallback, useEffect, useRef, useState } from "react";

import { androidShell } from "./android-shell";
import { synthesizeTts } from "./companion-api";
import { spokenText } from "./fileKinds";

export type SpeechPlayerStatus = "idle" | "loading" | "playing";

export const SPEECH_RATES = [1, 1.25, 1.5] as const;
export type SpeechRate = (typeof SPEECH_RATES)[number];
export const SPEECH_RATE_STORAGE_KEY = "companion.speech-rate";

const ANDROID_SPEAK_GRACE_MS = 2_500;
const ANDROID_POLL_MS = 500;
const ANDROID_MIN_TIMEOUT_MS = 15_000;
const ANDROID_MAX_TIMEOUT_MS = 180_000;
const ANDROID_MS_PER_CHAR = 450;

function readStoredSpeechRate(): SpeechRate {
  try {
    const raw = window.localStorage.getItem(SPEECH_RATE_STORAGE_KEY);
    const parsed = raw ? Number(raw) : NaN;
    if (parsed === 1 || parsed === 1.25 || parsed === 1.5) return parsed;
  } catch {
    // Storage unavailable in restricted WebViews.
  }
  return 1;
}

export function formatSpeechRate(rate: SpeechRate): string {
  return rate === 1 ? "1.0x" : `${rate}x`;
}

export interface SpeechPlayerState {
  status: SpeechPlayerStatus;
  activeMessageId: string | null;
  previewText: string;
  isFallback: boolean;
  rate: SpeechRate;
  setRate: (rate: SpeechRate) => void;
  cycleRate: () => SpeechRate;
  play: (text: string, messageId?: string) => Promise<void>;
  toggle: (text: string, messageId?: string) => Promise<void>;
  stop: () => void;
}

/**
 * Neural TTS speech player with automatic fallback to native Android TTS or Web Speech API.
 * Prefers server-cached MP3 audio when ``ttsEnabled`` is true and supports live playback rate switching.
 */
export function useSpeechPlayer({
  token,
  ttsEnabled,
}: {
  token: string;
  ttsEnabled: boolean;
}): SpeechPlayerState {
  const [status, setStatus] = useState<SpeechPlayerStatus>("idle");
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [previewText, setPreviewText] = useState("");
  const [isFallback, setIsFallback] = useState(false);
  const [rate, setRateState] = useState<SpeechRate>(() => readStoredSpeechRate());

  const seqRef = useRef(0);
  const rateRef = useRef<SpeechRate>(rate);
  rateRef.current = rate;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const androidPollRef = useRef<number | null>(null);
  const androidTimeoutRef = useRef<number | null>(null);

  const setRate = useCallback((next: SpeechRate) => {
    rateRef.current = next;
    setRateState(next);
    try {
      window.localStorage.setItem(SPEECH_RATE_STORAGE_KEY, String(next));
    } catch {
      // Ignore private-mode storage errors.
    }
    const audio = audioRef.current;
    if (audio) {
      try {
        audio.playbackRate = next;
      } catch {
        // Ignore read-only Audio mocks in unit tests.
      }
    }
  }, []);

  const cycleRate = useCallback((): SpeechRate => {
    const idx = SPEECH_RATES.indexOf(rateRef.current);
    const next = SPEECH_RATES[(idx + 1) % SPEECH_RATES.length];
    setRate(next);
    return next;
  }, [setRate]);

  const clearPlaybackResources = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (androidPollRef.current !== null) {
      window.clearInterval(androidPollRef.current);
      androidPollRef.current = null;
    }
    if (androidTimeoutRef.current !== null) {
      window.clearTimeout(androidTimeoutRef.current);
      androidTimeoutRef.current = null;
    }
    const audio = audioRef.current;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      try {
        audio.src = "";
      } catch {
        // Ignore read-only src mocks in tests.
      }
      audioRef.current = null;
    }
    androidShell()?.stopSpeaking?.();
    if (typeof window !== "undefined") {
      window.speechSynthesis?.cancel?.();
    }
  }, []);

  const stop = useCallback(() => {
    seqRef.current += 1;
    clearPlaybackResources();
    setStatus("idle");
    setActiveMessageId(null);
    setPreviewText("");
    setIsFallback(false);
  }, [clearPlaybackResources]);

  const speakFallback = useCallback((words: string, seq: number) => {
    if (seq !== seqRef.current) return;
    const lang = /[\u4e00-\u9fff]/.test(words) ? "zh-CN" : "en-US";
    const android = androidShell();
    if (android?.speak) {
      setIsFallback(true);
      setStatus("playing");
      android.speak(words, lang);
      const maxDurationMs = Math.min(
        ANDROID_MAX_TIMEOUT_MS,
        Math.max(ANDROID_MIN_TIMEOUT_MS, Math.ceil(words.length * ANDROID_MS_PER_CHAR)),
      );
      if (android.speaking) {
        const startedAt = Date.now();
        let everSpoke = Boolean(android.speaking());
        androidPollRef.current = window.setInterval(() => {
          if (seq !== seqRef.current) return;
          const elapsed = Date.now() - startedAt;
          const speakingNow = Boolean(androidShell()?.speaking?.());
          if (speakingNow) everSpoke = true;
          if (elapsed >= maxDurationMs) {
            stop();
            return;
          }
          if (everSpoke) {
            if (!speakingNow) stop();
            return;
          }
          if (elapsed >= ANDROID_SPEAK_GRACE_MS && !speakingNow) {
            stop();
          }
        }, ANDROID_POLL_MS);
      } else {
        androidTimeoutRef.current = window.setTimeout(() => {
          if (seq === seqRef.current) stop();
        }, maxDurationMs);
      }
      return;
    }
    const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
    if (synth && typeof SpeechSynthesisUtterance !== "undefined") {
      const utterance = new SpeechSynthesisUtterance(words);
      utterance.lang = lang;
      utterance.rate = rateRef.current;
      utterance.onend = () => {
        if (seq === seqRef.current) stop();
      };
      utterance.onerror = () => {
        if (seq === seqRef.current) stop();
      };
      setIsFallback(true);
      setStatus("playing");
      synth.speak(utterance);
      return;
    }
    stop();
  }, [stop]);

  const play = useCallback(async (text: string, messageId?: string) => {
    const words = spokenText(text).trim();
    if (!words) return;

    const seq = ++seqRef.current;
    clearPlaybackResources();
    setActiveMessageId(messageId ?? null);
    setPreviewText(words.slice(0, 28));
    setIsFallback(false);

    if (!ttsEnabled || !token) {
      speakFallback(words, seq);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setStatus("loading");

    try {
      const result = await synthesizeTts(token, words, { signal: controller.signal });
      if (seq !== seqRef.current) return;
      if (!result.ok || !result.url || typeof Audio === "undefined") {
        speakFallback(words, seq);
        return;
      }

      const audio = new Audio(result.url);
      try {
        audio.playbackRate = rateRef.current;
      } catch {
        // Ignore read-only Audio mocks in unit tests.
      }
      audioRef.current = audio;
      let started = false;
      let errorHandled = false;
      audio.onended = () => {
        if (seq === seqRef.current) stop();
      };
      audio.onerror = () => {
        if (errorHandled || seq !== seqRef.current) return;
        errorHandled = true;
        audio.onended = null;
        audio.onerror = null;
        audio.pause();
        audioRef.current = null;
        if (started) {
          // Mid-playback network/decode error: never get stuck in "playing".
          stop();
        } else {
          speakFallback(words, seq);
        }
      };

      await Promise.resolve(audio.play());
      if (seq !== seqRef.current) {
        audio.pause();
        return;
      }
      if (!errorHandled) {
        started = true;
        setStatus("playing");
      }
    } catch (error) {
      if (seq !== seqRef.current) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      speakFallback(words, seq);
    }
  }, [clearPlaybackResources, speakFallback, stop, token, ttsEnabled]);

  const toggle = useCallback(async (text: string, messageId?: string) => {
    if (status !== "idle" && (!messageId || activeMessageId === messageId)) {
      stop();
      return;
    }
    await play(text, messageId);
  }, [activeMessageId, play, status, stop]);

  useEffect(() => () => {
    clearPlaybackResources();
  }, [clearPlaybackResources]);

  return {
    status,
    activeMessageId,
    previewText,
    isFallback,
    rate,
    setRate,
    cycleRate,
    play,
    toggle,
    stop,
  };
}
