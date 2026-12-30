# syntax=docker/dockerfile:1.7
# The narrator (D134). A small image: PyTorch, the libraries (locked) and the models go in
# the /models volume at the first start.
FROM ghcr.io/astral-sh/uv:0.13-python3.13-trixie-slim
# gcc: PyTorch compiles a small driver for its GPU kernels, once, in /models.
RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev libgomp1 libsndfile1 sox \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server.py child.py ./
COPY reader reader
COPY voice voice
ENV NARRATOR_HOME=/models HOME=/models PYTHONDONTWRITEBYTECODE=1 \
    NVIDIA_VISIBLE_DEVICES=all NVIDIA_DRIVER_CAPABILITIES=compute,utility
RUN mkdir -p /models && chown 1000:1000 /models
USER 1000:1000
VOLUME /models
EXPOSE 8421
CMD ["python", "server.py"]
