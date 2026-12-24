/**
 * Serializes heavy export stages (encode / mux) inside one ExportEngine.
 *
 * Export video, audio and image-sequence share the same renderer, WebCodecs
 * encoders and MediaBunny muxer. Running two of them at once doubles peak
 * memory and corrupts the MediaBunny output, so all three must acquire this
 * gate before touching shared state and release it in `finally`.
 */
export interface ExportLease {
  startTime: number;
  framesRendered: number;
}

export class ExportGate {
  private active: ExportLease | null = null;

  isActive(): boolean {
    return this.active !== null;
  }

  current(): ExportLease | null {
    return this.active;
  }

  /** Returns a fresh lease, or null when another export already owns the gate. */
  tryAcquire(): ExportLease | null {
    if (this.active) return null;
    this.active = { startTime: Date.now(), framesRendered: 0 };
    return this.active;
  }

  /** Releases only the matching lease so a stale owner cannot clear a newer export. */
  release(lease: ExportLease): boolean {
    if (this.active !== lease) return false;
    this.active = null;
    return true;
  }
}
