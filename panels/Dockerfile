# syntax=docker/dockerfile:1.7
# The panel finder (D136), with its libraries (locked) and its model: nothing to download
# at the first start, nothing to keep.
FROM ghcr.io/astral-sh/uv:0.13-python3.13-trixie-slim
WORKDIR /app
# Pinned: a model replaced on the Hub doesn't reach the server. Under Apache 2.0.
ADD --chmod=644 --checksum=sha256:38d42cd9717359914aa40376ec554c7741e4abf37c989ce8a16e6c7c9bc37a29 \
    https://huggingface.co/forkger/manga-panel-rfdetr/resolve/4affe8220ac7869e8b0ae9469364147ab9e7d7a5/manga-panel-rfdetr-med-576.onnx \
    model.onnx
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-cache
COPY server.py finder.py layout.py ./
ENV PATH=/app/.venv/bin:$PATH PANELS_MODEL=/app/model.onnx PYTHONDONTWRITEBYTECODE=1 \
    NVIDIA_VISIBLE_DEVICES=all NVIDIA_DRIVER_CAPABILITIES=compute,utility
USER 1000:1000
EXPOSE 8421
CMD ["python", "server.py"]
