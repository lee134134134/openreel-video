# ChatTTS voice service (seed-based speaker presets).
#
# Reuses the local indexTTS2 image for its CPU torch stack: torch/torchaudio
# are the expensive part of the install, and they are already there. Build the
# indexTTS2 image first (services/indextts2: docker compose up -d --build).
FROM openreel-indextts2:local

WORKDIR /app

# ChatTTS 0.2.5 still uses the pre-4.5 DynamicCache API; the base image
# carries the index-tts pin (4.52), so pin transformers back for this service.
RUN pip install ChatTTS==0.2.5 "transformers==4.41.2"

COPY serve.py /app/serve.py

EXPOSE 8788
CMD ["python", "serve.py", "--host", "0.0.0.0", "--port", "8788"]
