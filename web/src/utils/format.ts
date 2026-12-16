/** A size in the unit that fits it: a 10 MB backup used to read "0.0 GB", as did everything else under 50 MB. */
export function formatBytes(bytes: number | null): string {
  if (bytes === null) return "unknown";
  if (bytes < 1000) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1000;
  let unit = 0;
  // Compared as it will be shown, so 999.96 MB reads "1.0 GB" and not "1000.0 MB".
  while (Number(value.toFixed(1)) >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** Renders a runtime in minutes as "2h 15m" (or just "45m" under an hour, "3h" for an exact hour) —
 * used by the Library table's Duration column. */
export function formatDuration(totalMinutes: number | null | undefined): string {
  if (!totalMinutes || totalMinutes <= 0) return "";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

interface MediaInfoLike {
  videoCodec: string | null;
  audioCodec: string | null;
  width: number | null;
  height: number | null;
  bitrateKbps: number | null;
  audioChannels: number | null;
}

/** Renders ffprobe-derived file info as a compact string, e.g. "1920x1080 · h264 · 5200 kbps · aac 6ch". */
export function formatMediaInfo(info: MediaInfoLike | null | undefined): string | null {
  if (!info) return null;
  const parts: string[] = [];
  if (info.width && info.height) parts.push(`${info.width}x${info.height}`);
  if (info.videoCodec) parts.push(info.videoCodec);
  if (info.bitrateKbps) parts.push(`${info.bitrateKbps} kbps`);
  if (info.audioCodec) parts.push(`${info.audioCodec}${info.audioChannels ? ` ${info.audioChannels}ch` : ""}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}
