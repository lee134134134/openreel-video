# indexTTS2 local TTS service (OpenReel)
#
# Intel Mac: the official indexTTS2 needs torch 2.8, which has no macOS
# x86_64 wheel. Running this Linux/amd64 image through Docker is the supported
# way to run the real model locally on this machine.
FROM python:3.11-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    OMP_NUM_THREADS=4 \
    MKL_NUM_THREADS=4 \
    TOKENIZERS_PARALLELISM=false

RUN set -eux; \
    for i in 1 2 3; do \
      apt-get update && apt-get install -y --no-install-recommends \
        ffmpeg libsndfile1 build-essential \
      && rm -rf /var/lib/apt/lists/* && exit 0; \
      echo "apt attempt $i failed, retrying in 5s..."; \
      sleep 5; \
    done; \
    exit 1

WORKDIR /app

# CPU-only torch first: the project pins torch==2.8.*, so pip keeps this build
# instead of pulling the CUDA wheels used on Linux GPU machines.
RUN pip install --upgrade pip && \
    pip install torch==2.8.0 torchaudio==2.8.0 --index-url https://download.pytorch.org/whl/cpu

# index-tts is gitignored, so a clean checkout has no local copy. Use the local
# one when present; otherwise fetch the pinned upstream commit (CI / fresh clone).
RUN set -eux; \
    for i in 1 2 3; do \
      apt-get update && apt-get install -y --no-install-recommends git \
      && rm -rf /var/lib/apt/lists/* && exit 0; \
      echo "apt attempt $i failed, retrying in 5s..."; \
      sleep 5; \
    done; \
    exit 1
COPY . /src
ARG INDEXTTS2_REPO=https://github.com/index-tts/index-tts.git
ARG INDEXTTS2_REF=d9e41aa
RUN if [ -d /src/index-tts ]; then \
      cp -a /src/index-tts /app/index-tts; \
    else \
      git init /app/index-tts && cd /app/index-tts && \
      git remote add origin "$INDEXTTS2_REPO" && \
      git fetch --depth 1 origin "$INDEXTTS2_REF" && \
      git checkout FETCH_HEAD; \
    fi
# pynini (used by index-tts text normalization) needs OpenFST headers.
RUN set -eux; \
    for i in 1 2 3; do \
      apt-get update && apt-get install -y --no-install-recommends libfst-dev \
      && rm -rf /var/lib/apt/lists/* && exit 0; \
      echo "apt attempt $i failed, retrying in 5s..."; \
      sleep 5; \
    done; \
    exit 1
RUN cd /app/index-tts && pip install -e . --extra-index-url https://download.pytorch.org/whl/cpu

# HTTP wrapper used by serve.py (the official webui uses gradio instead).
RUN pip install fastapi "uvicorn[standard]" pydantic python-dotenv

COPY serve.py /app/serve.py

EXPOSE 8787
CMD ["python", "serve.py", "--host", "0.0.0.0", "--port", "8787"]
