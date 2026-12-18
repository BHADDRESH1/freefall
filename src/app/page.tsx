"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Mic,
  MicOff,
  Play,
  RefreshCw,
  Send,
  ShieldCheck,
  Square,
  Terminal,
  Volume2,
} from "lucide-react";
import { concatInt16, downsampleToPcm16, encodeWavPcm16 } from "@/lib/wav";

interface HealthResponse {
  ok: boolean;
  parakeet: { spec: string; ready: boolean; problem: string | null; local: boolean };
  ollama: { reachable: boolean; model: string; has_model: boolean; error: string | null };
  provider: string;
  decider: string;
  auth_required: boolean;
  busy: boolean;
}

interface PlannedCommand {
  id: string;
  command: string;
}

type RunMode = "dry-run" | "live";

const DEFAULT_BRIDGE = process.env.NEXT_PUBLIC_DEFAULT_BRIDGE_URL || "http://127.0.0.1:8787";

export default function HomePage() {
  const [bridgeUrl, setBridgeUrl] = useState(DEFAULT_BRIDGE);
  const [bridgeToken, setBridgeToken] = useState("");
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [checkingHealth, setCheckingHealth] = useState(false);

  const [listeningMode, setListeningMode] = useState<"handsfree" | "ptt">("handsfree");
  const [isListening, setIsListening] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isHoldingPtt, setIsHoldingPtt] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [vadThreshold, setVadThreshold] = useState(0.018);
  const [autoExecuteLive, setAutoExecuteLive] = useState(false);

  const [transcript, setTranscript] = useState("");
  const [manualText, setManualText] = useState("");
  const [sttInfo, setSttInfo] = useState<string>("");
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [pendingConfirmText, setPendingConfirmText] = useState<string | null>(null);

  const [commands, setCommands] = useState<PlannedCommand[]>([]);
  const [gates, setGates] = useState<string[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [runResult, setRunResult] = useState<string>("");
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const procRef = useRef<ScriptProcessorNode | null>(null);
  const preRollRef = useRef<Int16Array[]>([]);
  const speechBufRef = useRef<Int16Array[]>([]);
  const speakingRef = useRef(false);
  const speechStartMsRef = useRef(0);
  const lastVoiceMsRef = useRef(0);
  const busyRef = useRef(false);
  const vadThresholdRef = useRef(vadThreshold);
  const listeningModeRef = useRef(listeningMode);
  const isHoldingPttRef = useRef(isHoldingPtt);
  const autoExecuteLiveRef = useRef(autoExecuteLive);

  useEffect(() => {
    vadThresholdRef.current = vadThreshold;
  }, [vadThreshold]);

  useEffect(() => {
    listeningModeRef.current = listeningMode;
  }, [listeningMode]);

  useEffect(() => {
    isHoldingPttRef.current = isHoldingPtt;
  }, [isHoldingPtt]);

  useEffect(() => {
    autoExecuteLiveRef.current = autoExecuteLive;
  }, [autoExecuteLive]);

  useEffect(() => {
    const savedUrl = localStorage.getItem("freefall_bridge_url");
    const savedToken = localStorage.getItem("freefall_bridge_token");
    if (savedUrl) setBridgeUrl(savedUrl);
    if (savedToken) setBridgeToken(savedToken);
  }, []);

  const authHeaders = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = {};
    if (bridgeToken.trim()) {
      headers["Authorization"] = `Bearer ${bridgeToken.trim()}`;
    }
    return headers;
  }, [bridgeToken]);

  const cleanBridgeUrl = bridgeUrl.replace(/\/+$/, "");

  const fetchHealth = useCallback(async () => {
    setCheckingHealth(true);
    setHealthError(null);
    try {
      const res = await fetch(`${cleanBridgeUrl}/api/health`, {
        headers: authHeaders(),
      });
      if (!res.ok) {
        throw new Error(`Bridge returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as HealthResponse;
      setHealth(data);
    } catch (err) {
      setHealth(null);
      setHealthError(
        err instanceof Error
          ? `${err.message}. Start bridge/start-bridge.cmd on your Windows PC.`
          : "Bridge unreachable"
      );
    } finally {
      setCheckingHealth(false);
    }
  }, [cleanBridgeUrl, authHeaders]);

  useEffect(() => {
    fetchHealth();
    const timer = setInterval(fetchHealth, 15000);
    return () => clearInterval(timer);
  }, [fetchHealth]);

  const executeTask = useCallback(
    async (taskText: string, mode: RunMode) => {
      const trimmed = taskText.trim();
      if (!trimmed) return;

      busyRef.current = true;
      setIsRunning(true);
      setErrorBanner(null);
      setCommands([]);
      setGates([]);
      setLogs([]);
      setRunResult("");
      if (mode === "live") {
        setPendingConfirmText(null);
      }

      try {
        const res = await fetch(`${cleanBridgeUrl}/api/run`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...authHeaders(),
          },
          body: JSON.stringify({
            text: trimmed,
            mode,
            max_turns: mode === "dry-run" ? 3 : 6,
          }),
        });

        if (!res.ok || !res.body) {
          const msg = await res.text();
          throw new Error(msg || `HTTP ${res.status}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const raw of lines) {
            if (!raw.trim()) continue;
            try {
              const ev = JSON.parse(raw);
              if (ev.type === "log") {
                setLogs((prev) => [...prev.slice(-80), ev.line]);
              } else if (ev.type === "cmd") {
                setCommands((prev) => [...prev, { id: ev.id, command: ev.command }]);
              } else if (ev.type === "gate") {
                setGates((prev) => [...prev, ev.verdict]);
              } else if (ev.type === "done") {
                setRunResult(ev.result || `Finished with exit code ${ev.exit_code}`);
                if (mode === "dry-run") {
                  setPendingConfirmText(trimmed);
                }
              }
            } catch {
              // ignore partial JSON line
            }
          }
        }
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : "Failed to run task");
      } finally {
        setIsRunning(false);
        busyRef.current = false;
      }
    },
    [cleanBridgeUrl, authHeaders]
  );

  const handleStopTask = useCallback(async () => {
    try {
      await fetch(`${cleanBridgeUrl}/api/stop`, {
        method: "POST",
        headers: authHeaders(),
      });
    } catch {
      // ignore
    }
  }, [cleanBridgeUrl, authHeaders]);

  const sendAudioBlob = useCallback(
    async (wavBlob: Blob) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setIsTranscribing(true);
      setErrorBanner(null);

      try {
        const res = await fetch(`${cleanBridgeUrl}/api/transcribe`, {
          method: "POST",
          headers: {
            "Content-Type": "audio/wav",
            ...authHeaders(),
          },
          body: wavBlob,
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || `Transcription failed (HTTP ${res.status})`);
        }
        const spoken = String(data.text || "").trim();
        setSttInfo(`Parakeet v3 offline: ${data.latency_ms} ms (${data.duration_s}s audio)`);
        if (!spoken) {
          busyRef.current = false;
          setIsTranscribing(false);
          return;
        }
        setTranscript(spoken);
        setIsTranscribing(false);
        const mode: RunMode = autoExecuteLiveRef.current ? "live" : "dry-run";
        await executeTask(spoken, mode);
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : "Transcription failed");
        setIsTranscribing(false);
        busyRef.current = false;
      }
    },
    [cleanBridgeUrl, authHeaders, executeTask]
  );

  const stopMicrophone = useCallback(() => {
    procRef.current?.disconnect();
    procRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    speakingRef.current = false;
    speechBufRef.current = [];
    preRollRef.current = [];
    setIsSpeaking(false);
    setIsHoldingPtt(false);
    setMicLevel(0);
    setIsListening(false);
  }, []);

  const startMicrophone = useCallback(async () => {
    if (isListening) return;
    setErrorBanner(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const ctx = new AudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;

      source.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(ctx.destination);

      streamRef.current = stream;
      audioCtxRef.current = ctx;
      procRef.current = processor;

      processor.onaudioprocess = (e) => {
        const input = e.inputBuffer.getChannelData(0);
        let sq = 0;
        for (let i = 0; i < input.length; i++) {
          sq += input[i] * input[i];
        }
        const rms = Math.sqrt(sq / input.length);
        setMicLevel(Math.min(1, rms * 8));

        const pcmChunk = downsampleToPcm16(input, ctx.sampleRate, 16000);
        preRollRef.current = [...preRollRef.current.slice(-3), pcmChunk];

        if (listeningModeRef.current === "ptt") {
          if (isHoldingPttRef.current && !busyRef.current) {
            speechBufRef.current.push(pcmChunk);
          }
          return;
        }

        if (busyRef.current) return;

        const now = performance.now();
        if (rms >= vadThresholdRef.current) {
          if (!speakingRef.current) {
            speakingRef.current = true;
            setIsSpeaking(true);
            speechStartMsRef.current = now;
            speechBufRef.current = [...preRollRef.current];
          } else {
            speechBufRef.current.push(pcmChunk);
          }
          lastVoiceMsRef.current = now;
        } else if (speakingRef.current) {
          speechBufRef.current.push(pcmChunk);
          const silenceMs = now - lastVoiceMsRef.current;
          const speechMs = lastVoiceMsRef.current - speechStartMsRef.current;
          if (silenceMs >= 950) {
            speakingRef.current = false;
            setIsSpeaking(false);
            const chunks = speechBufRef.current;
            speechBufRef.current = [];
            if (speechMs >= 350 && chunks.length > 0) {
              const merged = concatInt16(chunks);
              const wav = encodeWavPcm16(merged, 16000);
              void sendAudioBlob(wav);
            }
          }
        }
      };

      setIsListening(true);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : "Microphone access denied");
      stopMicrophone();
    }
  }, [isListening, sendAudioBlob, stopMicrophone]);

  useEffect(() => {
    return () => stopMicrophone();
  }, [stopMicrophone]);

  const startPttHold = () => {
    if (!isListening || busyRef.current) return;
    speechBufRef.current = [...preRollRef.current];
    setIsHoldingPtt(true);
  };

  const releasePttHold = () => {
    if (!isHoldingPttRef.current) return;
    setIsHoldingPtt(false);
    const chunks = speechBufRef.current;
    speechBufRef.current = [];
    if (chunks.length > 1) {
      const wav = encodeWavPcm16(concatInt16(chunks), 16000);
      void sendAudioBlob(wav);
    }
  };

  const handleSaveBridge = () => {
    localStorage.setItem("freefall_bridge_url", cleanBridgeUrl);
    localStorage.setItem("freefall_bridge_token", bridgeToken);
    void fetchHealth();
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualText.trim() || busyRef.current) return;
    setTranscript(manualText.trim());
    void executeTask(manualText.trim(), autoExecuteLive ? "live" : "dry-run");
  };

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      <header className="mb-6 flex flex-col justify-between gap-4 border-b border-slate-800 pb-5 sm:flex-row sm:items-center">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-400">
            <ShieldCheck className="h-4 w-4" />
            TECHLURA Freefall · Local Parakeet v3 + Ollama
          </div>
          <h1 className="mt-1 text-2xl font-bold text-white sm:text-3xl">
            Real-Time Voice Control
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Speak naturally. Speech is transcribed offline on your Windows PC by Parakeet v3 and executed by Freefall + Ollama.
          </p>
        </div>

        <button
          onClick={() => void fetchHealth()}
          disabled={checkingHealth}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${checkingHealth ? "animate-spin" : ""}`} />
          Check Bridge
        </button>
      </header>

      {/* Bridge & System Status */}
      <section className="mb-6 grid gap-4 md:grid-cols-3">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Parakeet v3 (Offline STT)</span>
            <Volume2 className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-2 flex items-center gap-2">
            {health?.parakeet.ready ? (
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-400">
                <CheckCircle2 className="h-4 w-4" /> Ready (CPU, 0 cloud)
              </span>
            ) : (
              <span className="text-sm font-medium text-amber-400">
                {health ? health.parakeet.problem || "Not ready" : "Waiting for bridge"}
              </span>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Ollama Model</span>
            <Cpu className="h-4 w-4 text-sky-400" />
          </div>
          <div className="mt-2 flex items-center gap-2">
            {health?.ollama.reachable && health.ollama.has_model ? (
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-sky-400">
                <CheckCircle2 className="h-4 w-4" /> {health.ollama.model} online
              </span>
            ) : (
              <span className="text-sm font-medium text-amber-400">
                {health?.ollama.error || "Not connected"}
              </span>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Execution Safety Mode</span>
            <Activity className="h-4 w-4 text-violet-400" />
          </div>
          <div className="mt-2 flex items-center justify-between">
            <span className="text-sm font-semibold text-slate-200">
              {autoExecuteLive ? "Live Auto-Execute" : "Dry-Run Preview First"}
            </span>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-400">
              <input
                type="checkbox"
                checked={autoExecuteLive}
                onChange={(e) => setAutoExecuteLive(e.target.checked)}
                className="h-4 w-4 accent-amber-500"
              />
              Auto-Live
            </label>
          </div>
        </div>
      </section>

      {/* Bridge Settings */}
      <section className="mb-6 rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="grid gap-3 sm:grid-cols-12 sm:items-end">
          <div className="sm:col-span-6">
            <label className="block text-xs font-medium text-slate-400">
              Local Windows Bridge URL (or HTTPS tunnel URL)
            </label>
            <input
              value={bridgeUrl}
              onChange={(e) => setBridgeUrl(e.target.value)}
              placeholder="http://127.0.0.1:8787"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none focus:border-emerald-500"
            />
          </div>
          <div className="sm:col-span-4">
            <label className="block text-xs font-medium text-slate-400">
              Bridge Token (optional)
            </label>
            <input
              type="password"
              value={bridgeToken}
              onChange={(e) => setBridgeToken(e.target.value)}
              placeholder="Only if FREEFALL_BRIDGE_TOKEN is set"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none focus:border-emerald-500"
            />
          </div>
          <div className="sm:col-span-2">
            <button
              onClick={handleSaveBridge}
              className="w-full rounded-lg bg-slate-800 px-3 py-2 text-sm font-medium text-slate-100 hover:bg-slate-700"
            >
              Connect
            </button>
          </div>
        </div>
        {healthError && (
          <p className="mt-2 text-xs text-amber-400">
            {healthError}
          </p>
        )}
      </section>

      {errorBanner && (
        <div className="mb-6 flex items-start gap-2.5 rounded-xl border border-rose-500/40 bg-rose-950/40 p-4 text-sm text-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{errorBanner}</span>
        </div>
      )}

      {/* Real-time Microphone Console */}
      <section className="mb-6 rounded-2xl border border-slate-800 bg-slate-900/80 p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <button
              onClick={() => (isListening ? stopMicrophone() : void startMicrophone())}
              className={`inline-flex items-center gap-2.5 rounded-xl px-5 py-3 text-sm font-semibold transition ${
                isListening
                  ? "bg-rose-600 text-white hover:bg-rose-500"
                  : "bg-emerald-600 text-white hover:bg-emerald-500"
              }`}
            >
              {isListening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
              {isListening ? "Stop Microphone" : "Start Real-Time Mic"}
            </button>

            {isListening && listeningMode === "ptt" && (
              <button
                onMouseDown={startPttHold}
                onMouseUp={releasePttHold}
                onMouseLeave={releasePttHold}
                onTouchStart={startPttHold}
                onTouchEnd={releasePttHold}
                className={`rounded-xl px-4 py-3 text-sm font-semibold transition ${
                  isHoldingPtt
                    ? "bg-amber-500 text-slate-950"
                    : "border border-slate-600 bg-slate-800 text-slate-100"
                }`}
              >
                {isHoldingPtt ? "Recording… Release to Send" : "Hold to Speak"}
              </button>
            )}

            {isRunning && (
              <button
                onClick={() => void handleStopTask()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/60 bg-rose-950/60 px-4 py-3 text-sm font-semibold text-rose-200 hover:bg-rose-900/60"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                Emergency Stop
              </button>
            )}
          </div>

          <div className="flex items-center gap-3 text-xs text-slate-400">
            <select
              value={listeningMode}
              onChange={(e) => setListeningMode(e.target.value as "handsfree" | "ptt")}
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-200"
            >
              <option value="handsfree">Hands-Free Auto VAD</option>
              <option value="ptt">Hold-to-Talk</option>
            </select>

            {listeningMode === "handsfree" && (
              <label className="flex items-center gap-2">
                <span>VAD</span>
                <input
                  type="range"
                  min={0.008}
                  max={0.06}
                  step={0.002}
                  value={vadThreshold}
                  onChange={(e) => setVadThreshold(parseFloat(e.target.value))}
                  className="w-20 accent-emerald-500"
                />
              </label>
            )}
          </div>
        </div>

        {/* Audio meter & status */}
        <div className="mt-4">
          <div className="mb-1.5 flex items-center justify-between text-xs text-slate-400">
            <span>
              {isTranscribing
                ? "Transcribing offline with Parakeet v3..."
                : isRunning
                  ? "Freefall + Qwen executing..."
                  : isSpeaking
                    ? "Speech detected — keep talking..."
                    : isListening
                      ? listeningMode === "handsfree"
                        ? "Listening in real time — speak any command"
                        : "Mic ready — hold button to speak"
                      : "Microphone off"}
            </span>
            {sttInfo && <span className="text-emerald-400">{sttInfo}</span>}
          </div>
          <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-950">
            <div
              className={`h-full transition-all duration-75 ${
                isSpeaking ? "bg-emerald-400" : "bg-sky-500"
              }`}
              style={{ width: `${Math.round(micLevel * 100)}%` }}
            />
          </div>
        </div>

        {/* Fallback / quick typed command */}
        <form onSubmit={handleManualSubmit} className="mt-4 flex gap-2">
          <input
            value={manualText}
            onChange={(e) => setManualText(e.target.value)}
            placeholder='Or type a command (e.g., "open notepad")'
            className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500"
          />
          <button
            type="submit"
            disabled={isRunning || !manualText.trim()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-slate-800 px-4 py-2.5 text-sm font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50"
          >
            <Send className="h-4 w-4" />
            Run
          </button>
        </form>
      </section>

      {/* Transcript + Confirmation Banner */}
      {transcript && (
        <section className="mb-6 rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Recognized Command
          </div>
          <div className="mt-1 text-lg font-medium text-white">&ldquo;{transcript}&rdquo;</div>

          {pendingConfirmText && !isRunning && (
            <div className="mt-4 flex flex-col gap-3 rounded-xl border border-amber-500/40 bg-amber-950/30 p-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="text-sm text-amber-200">
                Dry-run preview finished. Confirm to execute these actions live on your Windows PC?
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => void executeTask(pendingConfirmText, "live")}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500"
                >
                  <Play className="h-4 w-4" />
                  Confirm &amp; Execute Live
                </button>
                <button
                  onClick={() => setPendingConfirmText(null)}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-300 hover:bg-slate-800"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {runResult && (
            <div className="mt-3 rounded-lg bg-slate-950 px-3 py-2 text-sm text-emerald-300">
              {runResult}
            </div>
          )}
        </section>
      )}

      {/* Planned Actions & Live Logs */}
      <section className="grid gap-4 md:grid-cols-2">
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
          <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-slate-200">
            <Terminal className="h-4 w-4 text-sky-400" />
            Planned / Executed Actions
          </div>
          {commands.length === 0 ? (
            <p className="text-xs text-slate-500">No actions yet. Speak or run a command above.</p>
          ) : (
            <ul className="space-y-2 text-xs">
              {commands.map((c, idx) => (
                <li
                  key={`${c.id}-${idx}`}
                  className="rounded-lg border border-slate-800 bg-slate-950 p-2.5 font-mono text-slate-200"
                >
                  <span className="mr-2 text-sky-400">{c.id}</span>
                  <span>{c.command}</span>
                  {gates[idx] && (
                    <div className="mt-1 text-[11px] text-slate-400">gate: {gates[idx]}</div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
          <div className="mb-3 text-sm font-semibold text-slate-200">Live Freefall Output</div>
          <pre className="max-h-72 overflow-auto rounded-lg bg-slate-950 p-3 font-mono text-[11px] leading-relaxed text-slate-300">
            {logs.length > 0 ? logs.join("\n") : "Waiting for execution..."}
          </pre>
        </div>
      </section>
    </main>
  );
}
