let registration: Promise<void> | null = null;

/** Load the browser-compatible MP3 encoder only when MP3 export is requested. */
export function ensureMp3EncoderRegistered(): Promise<void> {
  if (!registration) {
    registration = import("@mediabunny/mp3-encoder")
      .then(({ registerMp3Encoder }) => {
        registerMp3Encoder();
      })
      .catch((error: unknown) => {
        registration = null;
        throw error;
      });
  }
  return registration;
}
