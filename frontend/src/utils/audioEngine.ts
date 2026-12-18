import { createBlendPlayback, type BlendPlayback, type Transition } from "./blendPlayback.ts";
import { createSmartRepeat, type SmartRepeatView } from "./smartRepeat/player.ts";
import { createPlayTracker } from "./playTracker.ts";
import { canBoostElement, createElementBoost } from "./elementBoost.ts";
import { API_BASE_URL } from "./api/core.ts";

type AudioSnapshot = {
  isLoading: boolean;
  isPlaying: boolean;
  isStarting: boolean;
  smartRepeat: SmartRepeatView | null;
  duration: number;
};

export type AudioOutputEngineSnapshot = {
  supportsSinkId: boolean;
  sinkId: string;
  airplayAvailable: boolean;
  airplayWireless: boolean;
};

type OutputCapableAudio = HTMLAudioElement & {
  mozCaptureStream?: () => MediaStream;
  sinkId?: string;
  setSinkId?: (sinkId: string) => Promise<void>;
  webkitShowPlaybackTargetPicker?: () => void;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
};

type PlaybackTargetAvailabilityEvent = Event & {
  availability?: string;
};

type AudioHandlers = {
  onEnd?: () => void;
  onStart?: () => void;
  onPlayed?: () => void;
  onLoadError?: (error: MediaError | null) => void;
  onPlayBlocked?: () => void;
};

export type AudioPlayAttemptResult = "playing" | "blocked" | "failed" | "paused";

type LoadOptions = AudioHandlers & {
  src: string;
  isPreview?: boolean;
  fullPreviewSrc?: string;
  autoplay?: boolean;
  duration?: number;
  startAt?: number;
  transition?: Transition | null;
  canTranscode?: boolean;
};

type AudioEntry = {
  fallbackSrc?: string;
  src: string;
  duration: number;
  wantsPlay: boolean;
  startAt: number;
  loaded: boolean;
  loading: boolean;
  playing: boolean;
  started: boolean;
  handlers: AudioHandlers | null;
  gain: number | null;
  loudness: Loudness | null;
  tracker: ReturnType<typeof createPlayTracker>;
};

type PreloadEntry = {
  src: string;
  loudness: Loudness | null;
};

type Loudness = {
  controller: AbortController;
  gain: Promise<number | null>;
};

const IDLE_SNAPSHOT: AudioSnapshot = {
  isLoading: false,
  isPlaying: false,
  isStarting: false,
  smartRepeat: null,
  duration: 0,
};

const LEVELING_TARGET_LUFS = -14;
const LEVELING_TRUE_PEAK_CEILING_DBTP = -1;
const LOUDNESS_HEADER = "X-Aurral-Loudness";
const TRUE_PEAK_HEADER = "X-Aurral-True-Peak";
const LATE_LEVELING_STEPS = 20;
const LATE_LEVELING_STEP_MS = 75;
const HAVE_METADATA = 1;
const PREVIEW_START_SECONDS = 5;

/** Quiet tracks get louder only until their true peak reaches the ceiling, so boost never clips. */
export function levelingGain(lufs: number, truePeakDbtp: number | null) {
  const gain = 10 ** ((LEVELING_TARGET_LUFS - lufs) / 20);
  if (gain <= 1) return gain;
  if (truePeakDbtp === null) return 1;
  const headroom = 10 ** ((LEVELING_TRUE_PEAK_CEILING_DBTP - truePeakDbtp) / 20);
  return Math.max(1, Math.min(gain, headroom));
}

function headerNumber(response: Response, name: string) {
  const value = Number.parseFloat(response.headers.get(name) ?? "");
  return Number.isFinite(value) ? value : null;
}

function isOwnStream(src: string) {
  try {
    const url = new URL(src, window.location.href);
    return (
      url.origin === new URL(API_BASE_URL, window.location.href).origin &&
      !/\/(?:deezer\/preview|previews)(?:\/|$)/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export function flacFallback(src: string) {
  if (!isOwnStream(src)) return null;
  const url = new URL(src, window.location.href);
  if (url.searchParams.has("format")) return null;
  url.searchParams.set("format", "flac");
  return url.href;
}

function sameSnapshot<T extends Record<string, unknown>>(a: T, b: T) {
  return Object.entries(a).every(([key, value]) => Object.is(value, Reflect.get(b, key)));
}

function fetchLoudness(src: string): Loudness {
  const controller = new AbortController();
  const gain = fetch(src, {
    method: "HEAD",
    credentials: "same-origin",
    redirect: "manual",
    signal: controller.signal,
  })
    .then((response) => {
      const lufs = headerNumber(response, LOUDNESS_HEADER);
      return lufs === null ? null : levelingGain(lufs, headerNumber(response, TRUE_PEAK_HEADER));
    })
    .catch(() => null);
  return { controller, gain };
}

export function createAudioEngine(createNode: () => HTMLAudioElement = () => new Audio()) {
  const node = createNode();
  const outputNode: OutputCapableAudio = node;
  const boost = createElementBoost(outputNode, canBoostElement(outputNode, API_BASE_URL));
  node.preload = "auto";
  if (typeof node.setAttribute === "function") {
    node.setAttribute("x-webkit-airplay", "allow");
  }
  let current: AudioEntry | null = null;
  let preloaded: PreloadEntry | null = null;
  let volume = 1;
  let muted = false;
  let smartRepeat = false;
  let mix: BlendPlayback | undefined;
  let advancing = false;
  let leveling = true;
  let snapshot: AudioSnapshot = IDLE_SNAPSHOT;
  let outputSnapshot: AudioOutputEngineSnapshot = {
    supportsSinkId: typeof outputNode.setSinkId === "function",
    sinkId: typeof outputNode.sinkId === "string" ? outputNode.sinkId : "",
    airplayAvailable: false,
    airplayWireless: Boolean(outputNode.webkitCurrentPlaybackTargetIsWireless),
  };
  let playAttempt = 0;
  let lastPlayPromise: Promise<AudioPlayAttemptResult> = Promise.resolve("paused");
  const listeners = new Set<() => void>();
  const seekListeners = new Set<() => void>();
  const outputListeners = new Set<() => void>();
  const levelingGains = new Map<string, number>();
  let levelingRamp: ReturnType<typeof setInterval> | undefined;

  const emitSeek = () => {
    for (const listener of seekListeners) listener();
  };

  const updateOutputSnapshot = (patch: Partial<AudioOutputEngineSnapshot>) => {
    const next = { ...outputSnapshot, ...patch };
    if (sameSnapshot(next, outputSnapshot)) return;
    outputSnapshot = next;
    for (const listener of outputListeners) listener();
  };

  const readSnapshot = (): AudioSnapshot => {
    if (!current) return IDLE_SNAPSHOT;
    const duration = mix ? mix.duration || Number.NaN : node.duration;
    return {
      isLoading: current.loading,
      isPlaying: current.playing,
      isStarting: current.wantsPlay && !current.playing,
      smartRepeat: smart.view,
      duration: Number.isFinite(duration) ? duration : current.duration,
    };
  };

  const emit = () => {
    const next = readSnapshot();
    if (sameSnapshot(next, snapshot)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };

  const applyVolume = () => {
    const level = current && leveling ? (current.gain ?? 1) : 1;
    const levelAboveFull = Math.max(1, level);
    smart.setVolume(volume * Math.min(1, level), levelAboveFull);
    boost.setGain(levelAboveFull);
    mix?.setVolume(muted ? 0 : volume);
  };

  const rememberLoudness = (src: string, loudness: Loudness) => {
    void loudness.gain.then((gain) => {
      if (gain !== null) levelingGains.set(src, gain);
      if (current?.loudness === loudness) current.loudness = null;
      if (preloaded?.loudness === loudness) preloaded.loudness = null;
    });
  };

  const requestLoudness = (entry: { src: string; loudness: Loudness | null }) => {
    if (!leveling || entry.loudness || !isOwnStream(entry.src)) return;
    if (levelingGains.has(entry.src)) return;
    entry.loudness = fetchLoudness(entry.src);
    rememberLoudness(entry.src, entry.loudness);
  };

  const stopLevelingRamp = () => {
    clearInterval(levelingRamp);
    levelingRamp = undefined;
  };

  const rampLevelingGain = (entry: AudioEntry, target: number) => {
    stopLevelingRamp();
    const from = entry.gain ?? 1;
    let step = 0;
    levelingRamp = setInterval(() => {
      if (current !== entry) {
        stopLevelingRamp();
        return;
      }
      step += 1;
      entry.gain =
        step < LATE_LEVELING_STEPS
          ? from * (target / from) ** (step / LATE_LEVELING_STEPS)
          : target;
      if (step >= LATE_LEVELING_STEPS) stopLevelingRamp();
      applyVolume();
    }, LATE_LEVELING_STEP_MS);
  };

  const levelWhenKnown = (entry: AudioEntry) => {
    void entry.loudness?.gain.then((target) => {
      if (target === null || current !== entry) return;
      if (entry.started) {
        rampLevelingGain(entry, target);
        return;
      }
      entry.gain = target;
      applyVolume();
    });
  };

  const attemptPlay = (entry: AudioEntry): Promise<AudioPlayAttemptResult> => {
    const attempt = ++playAttempt;
    let request: Promise<void>;
    boost.resume();
    try {
      request = node.play();
    } catch (error) {
      entry.wantsPlay = false;
      entry.loading = false;
      emit();
      const blocked = error instanceof Error && error.name === "NotAllowedError";
      if (blocked) entry.handlers?.onPlayBlocked?.();
      return Promise.resolve(blocked ? "blocked" : "failed");
    }
    return request.then(
      () => "playing" as const,
      (error: unknown) => {
        if (current !== entry || attempt !== playAttempt) return "failed" as const;
        entry.wantsPlay = false;
        entry.loading = false;
        entry.playing = false;
        emit();
        const blocked = error instanceof Error && error.name === "NotAllowedError";
        if (blocked) entry.handlers?.onPlayBlocked?.();
        return blocked ? ("blocked" as const) : ("failed" as const);
      },
    );
  };

  const seekToStart = (entry: AudioEntry) => {
    if (entry.startAt <= 0 || node.readyState < HAVE_METADATA) return;
    try {
      node.currentTime = entry.startAt;
      entry.startAt = 0;
    } catch {}
  };

  function updateRepeat() {
    if (current?.playing) smart.update();
  }

  function canMix() {
    return !outputSnapshot.airplayWireless && !outputSnapshot.sinkId && node.playbackRate === 1;
  }

  function syncRepeat() {
    if (mix && (!canMix() || smartRepeat)) restoreStream();
    smart.setEnabled(
      smartRepeat &&
        !outputSnapshot.airplayWireless &&
        !outputSnapshot.sinkId &&
        node.playbackRate === 1,
    );
    updateRepeat();
    emit();
  }

  function ended() {
    const entry = current;
    if (!entry) return;
    entry.playing = false;
    entry.wantsPlay = false;
    entry.handlers?.onEnd?.();
    if (current === entry) emit();
  }

  function trackTime(position: number, jumped: boolean) {
    const entry = current;
    if (!entry) return;
    if (entry.fallbackSrc && position >= PREVIEW_START_SECONDS) entry.fallbackSrc = undefined;
    if (jumped) {
      entry.tracker.seeking();
      emitSeek();
    }
    if (entry.tracker.update(position, mix?.duration ?? node.duration)) {
      entry.handlers?.onPlayed?.();
    }
  }

  function bindAudio() {
    function listen(event: string, handler: (event: Event) => void) {
      node.addEventListener(event, (e) => {
        if (!mix || event.startsWith("webkit")) handler(e);
      });
    }
    if (typeof outputNode.webkitShowPlaybackTargetPicker === "function") {
      listen("webkitplaybacktargetavailabilitychanged", (event) => {
        const availability = (event as PlaybackTargetAvailabilityEvent).availability;
        updateOutputSnapshot({ airplayAvailable: availability === "available" });
      });
      listen("webkitcurrentplaybacktargetiswirelesschanged", () => {
        updateOutputSnapshot({
          airplayWireless: Boolean(outputNode.webkitCurrentPlaybackTargetIsWireless),
        });
        syncRepeat();
      });
    }

    listen("loadstart", () => {
      if (!current) return;
      current.loading = current.wantsPlay;
      emit();
    });
    listen("loadedmetadata", () => {
      if (!current) return;
      current.loaded = true;
      seekToStart(current);
      emit();
    });
    listen("canplay", () => {
      if (!current) return;
      current.loaded = true;
      current.loading = false;
      emit();
    });
    listen("playing", () => {
      const entry = current;
      if (!entry) return;
      entry.loaded = true;
      entry.loading = false;
      entry.playing = true;
      updateRepeat();
      if (!entry.started) {
        entry.started = true;
        entry.handlers?.onStart?.();
      }
      emit();
    });
    listen("pause", () => {
      if (!current || node.ended || !node.paused || smart.active) return;
      current.playing = false;
      current.wantsPlay = false;
      emit();
    });
    listen("ended", ended);
    listen("error", () => {
      const entry = current;
      if (!entry) return;
      if (entry.fallbackSrc) {
        entry.src = entry.fallbackSrc;
        entry.fallbackSrc = undefined;
        entry.startAt = 0;
        entry.loaded = false;
        entry.playing = false;
        entry.loading = entry.wantsPlay;
        if (entry.handlers) entry.handlers.onPlayed = undefined;
        loadStream(entry);
        return;
      }
      entry.loading = false;
      smart.restore(false);
      entry.playing = false;
      entry.wantsPlay = false;
      emit();
      entry.handlers?.onLoadError?.(node.error);
    });
    listen("timeupdate", () => {
      if (smart.active || node.seeking) return;
      trackTime(node.currentTime, false);
      updateRepeat();
    });
    listen("seeking", () => current?.tracker.seeking());
    for (const event of ["waiting", "seeked", "durationchange"]) {
      listen(event, emit);
    }
    listen("seeked", emitSeek);
  }

  const smart = createSmartRepeat(node, emit, trackTime, ended, () => {
    if (current?.wantsPlay) lastPlayPromise = attemptPlay(current);
  });
  bindAudio();

  const discardPreload = () => {
    if (!preloaded) return;
    preloaded.loudness?.controller.abort();
    preloaded = null;
  };

  const takeLoudnessFor = (src: string) => {
    const upcoming = preloaded?.src === src ? preloaded : null;
    const loudness = upcoming?.loudness ?? (current?.src === src ? current.loudness : null);
    if (upcoming) upcoming.loudness = null;
    discardPreload();
    if (current?.loudness !== loudness) current?.loudness?.controller.abort();
    return loudness;
  };

  function stopMix() {
    mix?.close();
    mix = undefined;
  }

  function loadStream(entry: AudioEntry) {
    stopMix();
    if (!node.isConnected) document.body.append(node);
    node.muted = muted;
    node.crossOrigin = isOwnStream(entry.src) ? "anonymous" : null;
    if (entry.wantsPlay) node.src = entry.src;
    else node.removeAttribute("src");
    node.load();
    applyVolume();
    lastPlayPromise = entry.wantsPlay
      ? attemptPlay(entry)
      : Promise.resolve<AudioPlayAttemptResult>("paused");
    emit();
  }

  function restoreStream() {
    if (!mix || !current) return;
    if (current.loaded) current.startAt = mix.position();
    current.loaded = false;
    current.loading = current.wantsPlay;
    current.playing = false;
    loadStream(current);
  }

  async function mixGain(src: string, loudness: Loudness | null) {
    if (!leveling) return 1;
    return levelingGains.get(src) ?? (await loudness?.gain) ?? 1;
  }

  function startMix(canTranscode: boolean) {
    const player = createBlendPlayback(
      (position) => trackTime(position, false),
      () => {
        advancing = true;
        try {
          ended();
        } finally {
          advancing = false;
        }
      },
      canTranscode,
    );
    node.pause();
    node.removeAttribute("src");
    node.load();
    return player;
  }

  function nextMixGain(transition: Transition | null) {
    if (!transition) return Promise.resolve(1);
    preloaded = { src: transition.src, loudness: null };
    requestLoudness(preloaded);
    return mixGain(transition.src, preloaded.loudness);
  }

  async function playMix(
    entry: AudioEntry,
    transition: Transition | null,
    canTranscode: boolean,
  ): Promise<AudioPlayAttemptResult> {
    try {
      mix ??= startMix(canTranscode);
      applyVolume();
      const nextLevel = nextMixGain(transition);
      const player = mix;
      await player.load(
        entry.src,
        entry.startAt,
        transition,
        mixGain(entry.src, entry.loudness),
        nextLevel,
        advancing,
      );
      if (current !== entry || player !== mix) return "failed";
      entry.loaded = true;
      entry.loading = false;
      entry.playing = entry.wantsPlay;
      entry.started = true;
      if (entry.playing) entry.handlers?.onStart?.();
      else mix.pause();
      emit();
      return entry.playing ? "playing" : "paused";
    } catch {
      if (current !== entry) return "failed";
      if (entry.loaded) return lastPlayPromise;
      loadStream(entry);
      return lastPlayPromise;
    }
  }

  function begin(entry: AudioEntry, transition: Transition | null, canTranscode: boolean) {
    const mixable = transition !== null || (advancing && mix?.canKeep(entry.src) === true);
    if (entry.wantsPlay && mixable && canMix()) {
      lastPlayPromise = playMix(entry, transition, canTranscode);
      emit();
    } else loadStream(entry);
  }

  function createEntry(options: LoadOptions): AudioEntry {
    const { onEnd, onStart, onLoadError, onPlayBlocked } = options;
    const src = options.fullPreviewSrc ?? options.src;
    const onPlayed = options.isPreview && !options.fullPreviewSrc ? undefined : options.onPlayed;
    const autoplay = options.autoplay ?? true;
    return {
      fallbackSrc: options.fullPreviewSrc ? options.src : undefined,
      src,
      duration: options.duration ?? 0,
      wantsPlay: autoplay,
      startAt: options.startAt ?? 0,
      loaded: false,
      loading: autoplay,
      playing: false,
      started: false,
      handlers: { onEnd, onStart, onPlayed, onLoadError, onPlayBlocked },
      gain: levelingGains.get(src) ?? null,
      loudness: takeLoudnessFor(src),
      tracker: createPlayTracker(),
    };
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeSeek(listener: () => void) {
      seekListeners.add(listener);
      return () => {
        seekListeners.delete(listener);
      };
    },
    subscribeOutput(listener: () => void) {
      outputListeners.add(listener);
      return () => {
        outputListeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
    getOutputSnapshot() {
      return outputSnapshot;
    },
    async setSinkId(nextSinkId: string) {
      if (typeof outputNode.setSinkId !== "function") return false;
      await outputNode.setSinkId(nextSinkId);
      await boost.setSinkId(nextSinkId);
      updateOutputSnapshot({ sinkId: nextSinkId });
      syncRepeat();
      return true;
    },
    showAirPlayPicker() {
      if (typeof outputNode.webkitShowPlaybackTargetPicker !== "function") return false;
      outputNode.webkitShowPlaybackTargetPicker();
      return true;
    },
    load(options: LoadOptions) {
      const entry = createEntry(options);
      const canTranscode = options.canTranscode ?? false;
      smart.setTrack(!options.isPreview && isOwnStream(entry.src) ? entry.src : null, canTranscode);
      current = entry;
      requestLoudness(entry);
      levelWhenKnown(entry);
      begin(entry, options.transition ?? null, canTranscode);
    },
    checkTransition(src: string | null | undefined) {
      if (mix && mix.next !== undefined && mix.next !== src) restoreStream();
    },
    setSmartRepeat(enabled: boolean) {
      smartRepeat = enabled;
      syncRepeat();
    },
    afterListening(seconds: number, callback: () => void, signal: AbortSignal) {
      const entry = current;
      if (!entry || signal.aborted) return;
      const check = () => {
        if (current !== entry || !entry.playing || entry.tracker.listened < seconds) return;
        node.removeEventListener("timeupdate", check);
        callback();
      };
      node.addEventListener("timeupdate", check, { signal });
      check();
    },
    preload(src: string) {
      if (!src || current?.src === src || preloaded?.src === src) return;
      discardPreload();
      preloaded = { src, loudness: null };
      requestLoudness(preloaded);
    },
    discardPreload,
    play() {
      if (!current) {
        lastPlayPromise = Promise.resolve<AudioPlayAttemptResult>("failed");
        return;
      }
      if (current.playing) {
        lastPlayPromise = Promise.resolve<AudioPlayAttemptResult>("playing");
        return;
      }
      current.wantsPlay = true;
      current.loading = !current.loaded;
      if (mix) {
        const entry = current;
        lastPlayPromise = mix.play().then(() => {
          if (current !== entry || !entry.wantsPlay) return "paused" as const;
          entry.playing = entry.loaded;
          emit();
          return "playing" as const;
        });
      } else if (!node.src) return loadStream(current);
      else lastPlayPromise = attemptPlay(current);
      emit();
    },
    waitForPlayResult() {
      return lastPlayPromise;
    },
    pause() {
      if (!current) return;
      current.wantsPlay = false;
      current.playing = false;
      smart.restore(false);
      mix?.pause();
      node.pause();
      emit();
    },
    seek(position: number) {
      if (!current || !Number.isFinite(position)) return;
      const target = Math.max(0, position);
      if (mix) {
        mix.seek(target);
        current.tracker.seeking();
        emitSeek();
        return;
      }
      if (smart.seek(target)) {
        current.tracker.seeking();
        emitSeek();
        return;
      }
      if (!current.loaded || node.readyState < HAVE_METADATA) {
        current.startAt = target;
        emitSeek();
        return;
      }
      try {
        node.currentTime = target;
      } catch {}
      emitSeek();
    },
    capturePlayback() {
      if (!current || smart.active || outputSnapshot.airplayWireless) return null;
      const capture =
        typeof node.captureStream === "function" ? node.captureStream : outputNode.mozCaptureStream;
      try {
        return capture?.call(node) ?? null;
      } catch {
        return null;
      }
    },
    getPosition() {
      if (!current) return 0;
      if (!current.loaded) return current.startAt;
      return mix?.position() ?? smart.position ?? (node.currentTime || 0);
    },
    getBufferedEnd() {
      if (!current) return 0;
      if (mix) return mix.duration;
      if (smart.active) return node.duration;
      const { buffered } = node;
      const position = node.currentTime || 0;
      for (let index = 0; index < buffered.length; index += 1) {
        if (buffered.start(index) <= position + 0.5 && buffered.end(index) >= position) {
          return buffered.end(index);
        }
      }
      return 0;
    },
    setVolume(nextVolume: number) {
      volume = nextVolume;
      applyVolume();
    },
    setLeveling(enabled: boolean) {
      leveling = enabled;
      if (current) {
        requestLoudness(current);
        levelWhenKnown(current);
      }
      if (preloaded) requestLoudness(preloaded);
      applyVolume();
    },
    setMuted(nextMuted: boolean) {
      muted = nextMuted;
      node.muted = nextMuted;
      applyVolume();
    },
    setPlaybackRate(rate: number) {
      if (!Number.isFinite(rate)) return;
      const clamped = Math.max(0.5, Math.min(2, rate));
      if (node.playbackRate !== clamped) {
        node.playbackRate = clamped;
        syncRepeat();
      }
    },
    unload() {
      stopLevelingRamp();
      stopMix();
      smart.setTrack(null);
      discardPreload();
      current?.loudness?.controller.abort();
      current = null;
      node.playbackRate = 1;
      syncRepeat();
      node.pause();
      node.removeAttribute("src");
      node.load();
      emit();
    },
  };
}
