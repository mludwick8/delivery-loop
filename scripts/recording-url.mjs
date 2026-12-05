/**
 * A recording URL accepted as durable by the journey command and engine parser.
 * Known expiring S3 artifact URLs are rejected.
 */
const RECORDING = /^https:\/\/\S+$/i;
const RECORDING_SHAPE = /\.(?:png|jpe?g|webp|gif|mp4|webm|mov)(?:[?#]\S*)?$|\/artifacts\//i;
const POSTHOG_REPLAY = /^https:\/\/(?:[a-z0-9-]+\.)?posthog\.com\/(?:embedded\/|project\/\d+\/replay\/)\S+$/i;
const EXPIRING = /(?:X-Amz-|cloud-agent-artifacts\.s3)/i;

export function isDurableRecordingUrl(token) {
  const text = String(token ?? "").trim();
  if (!RECORDING.test(text) || EXPIRING.test(text)) return false;
  return RECORDING_SHAPE.test(text) || POSTHOG_REPLAY.test(text);
}
