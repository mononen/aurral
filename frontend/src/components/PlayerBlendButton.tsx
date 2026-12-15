import { useAudioQueue } from "../contexts/audioQueueContext.ts";
import { Blend } from "./icons.tsx";
import TooltipButton from "./TooltipButton.tsx";

export default function PlayerBlendButton({ desktop = false }: { desktop?: boolean }) {
  const { blendAvailable, blendEnabled, setBlendEnabled } = useAudioQueue();
  if (!blendAvailable) return null;
  const className = desktop
    ? "btn btn-secondary btn-sm btn-icon global-player__control global-player__blend"
    : "now-playing__control now-playing__control--toggle";
  return (
    <TooltipButton
      tooltipPlacement="top"
      label={blendEnabled ? "Disable Blend transitions" : "Enable Blend transitions"}
      onClick={() => setBlendEnabled(!blendEnabled)}
      aria-pressed={blendEnabled}
      className={className + (blendEnabled ? " is-active" : "")}
    >
      <Blend className={desktop ? "artist-icon-sm" : undefined} aria-hidden="true" />
    </TooltipButton>
  );
}
