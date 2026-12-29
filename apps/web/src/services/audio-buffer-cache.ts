/**
 * Creates cache keys that distinguish a media asset's source revision.
 *
 * A MediaItem can retain its mediaId when its Blob is replaced. WeakMap identity
 * lets decoded audio buffers be reused for the same immutable Blob without
 * accidentally reusing an AudioBuffer for a newer Blob under that same ID.
 */
export function createAudioBufferCacheKeyResolver(): (
  mediaId: string,
  audioTrackIndex: number | undefined,
  source: Blob,
) => string {
  const sourceTokens = new WeakMap<Blob, number>();
  let nextSourceToken = 0;

  return (mediaId, audioTrackIndex, source) => {
    let token = sourceTokens.get(source);
    if (token === undefined) {
      token = ++nextSourceToken;
      sourceTokens.set(source, token);
    }

    return `${mediaId}:${audioTrackIndex ?? 0}:source-${token}`;
  };
}
