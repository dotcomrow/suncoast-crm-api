import { z } from "zod";

export const releaseChannelSchema = z.enum(["preview", "production"]);
export type ReleaseChannel = z.infer<typeof releaseChannelSchema>;

export function normalizeReleaseChannel(value: unknown): ReleaseChannel | undefined {
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "development":
    case "preview": return "preview";
    case "prod":
    case "production": return "production";
    default: return undefined;
  }
}

export function entityPropertiesWithOrigin(
  existing: Record<string, unknown> | undefined,
  incoming: Record<string, unknown> | undefined,
  submittedOrigin: unknown,
): Record<string, unknown> {
  const merged = { ...existing, ...incoming };
  // Release channel is controlled by record creation, not editable properties.
  delete merged.cReleaseChannel;
  delete merged.release_channel;
  const channel = normalizeReleaseChannel(existing ? existing.release_channel : submittedOrigin);
  return channel ? { ...merged, release_channel: channel } : merged;
}
