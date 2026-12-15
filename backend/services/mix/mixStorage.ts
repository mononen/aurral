import path from "node:path";
import { resolveAurralDataDir } from "../../config/data-dir.ts";

export type MixStem = "vocals" | "drums";
export type MixCodec = "aac" | "flac";

export function resolveMixDir() {
  return process.env.AURRAL_MIX_DIR
    ? path.resolve(process.env.AURRAL_MIX_DIR)
    : path.join(resolveAurralDataDir(), "mix");
}

export function stemPath(mediaFileId: number, stem: MixStem, codec: MixCodec) {
  return path.join(
    resolveMixDir(),
    String(mediaFileId % 1000).padStart(3, "0"),
    String(mediaFileId),
    `${stem}.${codec === "aac" ? "m4a" : "flac"}`,
  );
}

export const stemContentType = (codec: MixCodec) => (codec === "aac" ? "audio/mp4" : "audio/flac");
