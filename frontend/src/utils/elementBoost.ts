import { createPlaybackContext } from "./smartRepeat/prepare.ts";

type BoostableAudio = HTMLAudioElement & {
  sinkId?: string;
  setSinkId?: (sinkId: string) => Promise<void>;
  webkitShowPlaybackTargetPicker?: () => void;
};

type SinkCapableContext = AudioContext & { setSinkId?: (sinkId: string) => Promise<void> };

/**
 * Routing an element through Web Audio can't be undone, so it is only allowed where the
 * element keeps every output without it: AirPlay is Safari-only and bypasses Web Audio,
 * an output device must be selectable on the context too, and streams must share the
 * page's origin so the stream request keeps its cookies.
 */
export function canBoostElement(node: BoostableAudio, apiBaseUrl: string) {
  if (typeof AudioContext !== "function") return false;
  if (typeof node.webkitShowPlaybackTargetPicker === "function") return false;
  if (new URL(apiBaseUrl, window.location.href).origin !== window.location.origin) return false;
  const contextSinks = typeof (AudioContext.prototype as SinkCapableContext).setSinkId;
  return typeof node.setSinkId !== "function" || contextSinks === "function";
}

/** Element volume stops at 1, so gain above it goes through a GainNode once a track needs it. */
export function createElementBoost(node: BoostableAudio, supported: boolean) {
  let wanted = 1;
  let route: { context: SinkCapableContext; gain: GainNode } | undefined;
  let routing = false;

  async function connect() {
    const context: SinkCapableContext = createPlaybackContext();
    await context.resume();
    if (context.state !== "running" || wanted <= 1) {
      await context.close();
      return;
    }
    if (node.sinkId) {
      try {
        await context.setSinkId?.(node.sinkId);
      } catch {
        // Without the selected device the element plays on unboosted, which beats the wrong output.
        await context.close();
        return;
      }
    }
    // A cross-origin redirect, such as a Deezer preview, would play silence without CORS.
    node.crossOrigin = "anonymous";
    const gain = context.createGain();
    gain.gain.value = wanted;
    context.createMediaElementSource(node).connect(gain).connect(context.destination);
    route = { context, gain };
  }

  return {
    setGain(value: number) {
      wanted = value;
      if (route) {
        route.gain.gain.value = value;
        return;
      }
      if (value <= 1 || !supported || routing) return;
      routing = true;
      void connect().finally(() => {
        routing = false;
      });
    },
    async setSinkId(sinkId: string) {
      await route?.context.setSinkId?.(sinkId);
    },
    resume() {
      if (route && route.context.state !== "running") void route.context.resume();
    },
  };
}
