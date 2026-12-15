/// <reference types="vite-plus/client" />
/// <reference types="vite-plugin-pwa/react" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_BASE_PATH?: string;
  readonly VITE_APP_VERSION?: string;
  readonly VITE_RELEASE_CHANNEL?: string;
  readonly VITE_HOSTED: boolean;
  readonly VITE_HUB_ORIGIN?: string;
}

declare module "signalsmith-stretch" {
  export type StretchNode = AudioNode & {
    addBuffers(buffers: Float32Array[]): Promise<number>;
    schedule(change: {
      output?: number;
      active?: boolean;
      input?: number;
      rate?: number;
      semitones?: number;
    }): Promise<unknown>;
  };
  const SignalsmithStretch: {
    (context: BaseAudioContext, options?: AudioWorkletNodeOptions): Promise<StretchNode>;
    moduleUrl?: string;
  };
  export default SignalsmithStretch;
}
