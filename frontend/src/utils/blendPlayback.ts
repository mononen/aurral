import { planTransition, type TrackMix } from "../../../lib/automix/planner.ts";
import type { TransitionRecipe } from "../../../lib/automix/automation.ts";
import {
  decodeStemWindow,
  fetchMixInfo,
  losslessSrc,
  SPLICE_SEC,
  stemsAllowed,
  type MixInfo,
  type MixTrackRef,
} from "./blendAssets.ts";
import type { DeckAudio } from "./blendRender.ts";
import { createPlaybackContext, decodeTrack } from "./smartRepeat/prepare.ts";

export type { MixTrackRef } from "./blendAssets.ts";

export type Transition = { src: string; current: MixTrackRef; next: MixTrackRef };

/** The current track's mix info is awaited before playback starts, so a slow server must not stall it. */
const START_INFO_WAIT_MS = 1500;
/** The renderer pulls in the stretch WASM, so it loads when the first overlap is rendered. */
const loadRenderer = () => import("./blendRender.ts");

if (import.meta.env.DEV && typeof window !== "undefined") void loadRenderer();

/** Leveling gain that may arrive after decoding; `node` is whichever gain node plays the deck. */
type Leveler = { gain: number; node?: GainNode; ready: Promise<void> };

/** A render waits this long for loudness before it uses unity gain. */
const LEVEL_WAIT_MS = 1500;

type Decoded = {
  src: string;
  decodedSrc: string;
  level: Leveler;
  buffer: AudioBuffer;
  transcoded: boolean;
  info: MixInfo | null;
};

type Deck = Decoded & {
  origin: number;
  source: AudioBufferSourceNode;
};

export type BlendPlayback = ReturnType<typeof createBlendPlayback>;

export function createBlendPlayback(
  onTime: (time: number) => void,
  onEnd: () => void,
  canTranscode = false,
) {
  const context = createPlaybackContext();
  const master = context.createGain();
  master.connect(context.destination);
  const sources = new Set<AudioBufferSourceNode>();
  let current: Deck | undefined;
  let incoming: Deck | undefined;
  let midpoint = Infinity;
  let task = new AbortController();
  let planned: Transition | undefined;
  let following: Decoded | undefined;
  let handedOff: Deck | undefined;
  let pendingSeek: number | undefined;
  let paused = false;
  let epoch = 0;
  const position = () => (current ? Math.max(0, context.currentTime - current.origin) : 0);

  function schedule(buffer: AudioBuffer, at: number, offset: number, level?: Leveler, fadeIn = 0) {
    const source = context.createBufferSource();
    const gain = context.createGain();
    gain.gain.value = level?.gain ?? 1;
    if (level) level.node = gain;
    source.buffer = buffer;
    if (fadeIn > 0) {
      const fade = context.createGain();
      fade.gain.setValueAtTime(0, at);
      fade.gain.linearRampToValueAtTime(1, at + fadeIn);
      source.connect(fade).connect(gain);
    } else source.connect(gain);
    gain.connect(master);
    sources.add(source);
    source.onended = () => {
      sources.delete(source);
      if (current?.source === source && !incoming && !task.signal.aborted) onEnd();
    };
    source.start(at, offset);
    return source;
  }

  function stop() {
    epoch += 1;
    for (const source of sources) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    sources.clear();
    incoming = undefined;
    midpoint = Infinity;
  }

  async function windowStems(
    deck: Decoded,
    info: MixInfo,
    fromSec: number,
    toSec: number,
    signal: AbortSignal,
  ): Promise<DeckAudio> {
    const { stems } = info;
    if (!stems) throw new Error("Track has no stems");
    const [vocals, drums] = await Promise.all([
      decodeStemWindow(context, stems.vocalsUrl, fromSec, toSec, signal),
      decodeStemWindow(context, stems.drumsUrl, fromSec, toSec, signal),
    ]);
    return {
      buffer: deck.buffer,
      vocals: vocals.buffer,
      drums: drums.buffer,
      stemsFrom: vocals.from,
    };
  }

  async function renderRecipe(
    out: Deck,
    inn: Decoded,
    outInfo: MixInfo | null,
    innInfo: MixInfo | null,
    recipe: TransitionRecipe,
    signal: AbortSignal,
  ) {
    const { renderTransition } = await loadRenderer();
    let a: DeckAudio = { buffer: out.buffer };
    let b: DeckAudio = { buffer: inn.buffer };
    if (recipe.usesStems && outInfo && innInfo) {
      [a, b] = await Promise.all([
        windowStems(out, outInfo, recipe.outgoingStartSec - 1, recipe.outgoingEndSec + 1, signal),
        windowStems(inn, innInfo, recipe.incomingStartSec - 2, recipe.incomingEndSec + 1, signal),
      ]);
    }
    await Promise.all(
      [out, inn].map((deck) =>
        Promise.race([deck.level.ready, new Promise((done) => setTimeout(done, LEVEL_WAIT_MS))]),
      ),
    );
    return renderTransition(context, a, b, recipe, out.level.gain, inn.level.gain);
  }

  async function renderBest(
    out: Deck,
    inn: Decoded,
    outInfo: MixInfo | null,
    innInfo: MixInfo | null,
    signal: AbortSignal,
  ) {
    const stemmed =
      stemsAllowed(outInfo, out.decodedSrc, out.transcoded) &&
      stemsAllowed(innInfo, inn.decodedSrc, inn.transcoded);
    const mixOf = (deck: Decoded, info: MixInfo | null, hasStems: boolean): TrackMix => ({
      analysis: info?.analysis ?? null,
      durationSec: deck.buffer.duration,
      hasStems,
    });
    for (const hasStems of stemmed ? [true, false] : [false]) {
      const recipe = planTransition({
        outgoing: mixOf(out, outInfo, hasStems),
        incoming: mixOf(inn, innInfo, hasStems),
        nowSec: position(),
      });
      if (recipe.kind === "gapless") return null;
      const mix = await renderRecipe(out, inn, outInfo, innInfo, recipe, signal).catch(() => null);
      if (signal.aborted) return null;
      if (mix) return { recipe, mix };
    }
    return null;
  }

  async function prepareOverlap(signal: AbortSignal) {
    const out = current;
    const inn = following;
    const plan = planned;
    if (!out || !inn || !plan) return;
    const stamp = epoch;
    const stale = () => signal.aborted || stamp !== epoch || current !== out;
    const [outInfo, innInfo] = await Promise.all([
      out.info ?? fetchMixInfo(plan.current, signal),
      inn.info ?? fetchMixInfo(plan.next, signal),
    ]);
    if (stale()) return;
    const best = await renderBest(out, inn, outInfo, innInfo, signal);
    if (!best || stale()) return;
    const { recipe, mix } = best;
    if (position() >= recipe.outgoingStartSec - 0.25) return;
    const at = out.origin + recipe.outgoingStartSec;
    const length = recipe.durationSec;
    out.source.stop(at);
    schedule(mix, at, 0);
    incoming = {
      ...inn,
      origin: at + length - recipe.incomingEndSec,
      source: schedule(inn.buffer, at + length, recipe.incomingEndSec, inn.level, SPLICE_SEC),
    };
    midpoint = at + recipe.switchAtSec;
  }

  function takeSeek(fallback: number) {
    const target = pendingSeek ?? fallback;
    pendingSeek = undefined;
    return target;
  }

  const timer = window.setInterval(() => {
    if (!current || paused) return;
    if (incoming && context.currentTime >= midpoint) {
      current = incoming;
      handedOff = incoming;
      incoming = undefined;
      midpoint = Infinity;
      onEnd();
    } else onTime(position());
  }, 100);

  async function decode(
    src: string,
    ref: MixTrackRef | undefined,
    signal: AbortSignal,
    level: Promise<number>,
    infoWaitMs?: number,
  ): Promise<Decoded> {
    const infoSignal =
      infoWaitMs === undefined
        ? signal
        : AbortSignal.any([signal, AbortSignal.timeout(infoWaitMs)]);
    const levelState: Leveler = { gain: 1, ready: Promise.resolve() };
    levelState.ready = level.then(
      (gain) => {
        levelState.gain = gain;
        if (levelState.node) levelState.node.gain.value = gain;
      },
      () => {},
    );
    const info = ref ? await fetchMixInfo(ref, infoSignal) : null;
    signal.throwIfAborted();
    const lossy = info?.stems && info.analysis && !info.analysis.source.lossless;
    let decodedSrc = lossy ? losslessSrc(src) : src;
    let result: Awaited<ReturnType<typeof decodeTrack>>;
    try {
      result = await decodeTrack(context, decodedSrc, signal, canTranscode);
    } catch (error) {
      if (signal.aborted || decodedSrc === src) throw error;
      decodedSrc = src;
      result = await decodeTrack(context, src, signal, canTranscode);
    }
    signal.throwIfAborted();
    if (!result) throw new Error("Could not decode track");
    return { src, decodedSrc, level: levelState, info, ...result };
  }

  return {
    position,
    get duration() {
      return current?.buffer.duration ?? 0;
    },
    /** True when `src` is the deck a blend just handed over to, so it keeps playing as is. */
    canKeep(src: string) {
      return current !== undefined && current === handedOff && current.src === src;
    },
    get next() {
      return planned?.src;
    },
    setVolume(level: number) {
      master.gain.value = level;
    },
    async load(
      src: string,
      offset: number,
      transition: Transition | null,
      level: Promise<number>,
      nextLevel: Promise<number>,
      handoff: boolean,
    ) {
      task.abort();
      task = new AbortController();
      const { signal } = task;
      planned = transition ?? undefined;
      const reusable = following?.src === src ? following : undefined;
      following = undefined;
      const keep = handoff && current !== undefined && current === handedOff;
      handedOff = undefined;
      pendingSeek = undefined;
      paused = false;
      if (!keep) {
        stop();
        current = undefined;
        const [track] = await Promise.all([
          reusable ?? decode(src, transition?.current, signal, level, START_INFO_WAIT_MS),
          context.resume(),
        ]);
        signal.throwIfAborted();
        const start = takeSeek(offset);
        const at = context.currentTime;
        current = {
          ...track,
          origin: at - start,
          source: schedule(track.buffer, at, start, track.level),
        };
      }
      if (!transition) return;
      void decode(transition.src, transition.next, signal, nextLevel)
        .then((track) => {
          if (signal.aborted) return;
          following = track;
          return prepareOverlap(signal);
        })
        .catch(() => {});
    },
    pause() {
      paused = true;
      void context.suspend();
    },
    async play() {
      paused = false;
      await context.resume();
    },
    seek(offset: number) {
      if (!current) {
        pendingSeek = offset;
        return;
      }
      stop();
      const at = context.currentTime;
      current.origin = at - offset;
      current.source = schedule(current.buffer, at, offset, current.level);
      void prepareOverlap(task.signal).catch(() => {});
    },
    close() {
      task.abort();
      stop();
      window.clearInterval(timer);
      void context.close().catch(() => {});
    },
  };
}
