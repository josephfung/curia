# Local speech: FastConformer, Parakeet, Silero VAD, Pocket TTS, and Kokoro.
# No espeak-ng. ffmpeg is a static build so the image does not pull the
# Debian ffmpeg dependency tree. The port is not published; compose attaches
# the container to an internal network. See docker/speech/NOTICE.
# Digest-pinned (multi-arch index). Dependabot's /docker/speech entry keeps it fresh.
FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64

ARG TARGETARCH
# johnvansickle static builds, ffmpeg 7.0.2. GPLv3; the licence file is copied
# out of the archive below. Checksums are of those exact archives.
ARG FFMPEG_AMD64_SHA=abda8d77ce8309141f83ab8edf0596834087c52467f6badf376a6a2a4c87cf67
ARG FFMPEG_ARM64_SHA=f4149bb2b0784e30e99bdda85471c9b5930d3402014e934a5098b41d0f7201b1
# ARG is visible to this RUN. Pin it into the environment so the checksum
# script does not depend on that.
ENV TARGETARCH=$TARGETARCH \
    FFMPEG_AMD64_SHA=$FFMPEG_AMD64_SHA \
    FFMPEG_ARM64_SHA=$FFMPEG_ARM64_SHA

# upgrade: the base image lags Debian security fixes (libpam, libzstd, zlib).
RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && python - <<'PY'
import hashlib, os, tarfile, urllib.error, urllib.request
arch = os.environ["TARGETARCH"]
sha = os.environ["FFMPEG_AMD64_SHA"] if arch == "amd64" else os.environ["FFMPEG_ARM64_SHA"]
name = f"ffmpeg-7.0.2-{arch}-static.tar.xz"
path = "/tmp/ffmpeg.tar.xz"
# The site keeps only its newest release under /releases/ and moves older ones
# to /old-releases/. The checksum below pins the bytes either way.
try:
    urllib.request.urlretrieve(f"https://johnvansickle.com/ffmpeg/releases/{name}", path)
except urllib.error.HTTPError:
    urllib.request.urlretrieve(f"https://johnvansickle.com/ffmpeg/old-releases/{name}", path)
digest = hashlib.sha256(open(path, "rb").read()).hexdigest()
if digest != sha:
    raise SystemExit(f"ffmpeg checksum mismatch: {digest}")
with tarfile.open(path) as tar:
    tar.extractall("/tmp/ffmpeg", filter="data")
root = f"/tmp/ffmpeg/ffmpeg-7.0.2-{arch}-static"
os.replace(f"{root}/ffmpeg", "/usr/local/bin/ffmpeg")
os.chmod("/usr/local/bin/ffmpeg", 0o755)
os.makedirs("/usr/local/share/ffmpeg", exist_ok=True)
os.replace(f"{root}/GPLv3.txt", "/usr/local/share/ffmpeg/GPLv3.txt")
os.remove(path)
PY

WORKDIR /app
COPY docker/speech/requirements.txt .
# torch first, from PyTorch's CPU-only index (see requirements.txt). --index-url, not
# --extra-index-url, so no other requirements.txt line can resolve from that index.
# torch's own unpinned dependencies (filelock, sympy, jinja2, ...) do come from it.
RUN grep -E '^torch==' requirements.txt > /tmp/torch.txt \
    && pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu -r /tmp/torch.txt \
    && rm /tmp/torch.txt
RUN pip install --no-cache-dir -r requirements.txt
# Fail the build if a CUDA torch, or any CUDA runtime package, got in anyway (e.g. a
# dependency bump that pins a torch the CPU line above no longer satisfies).
RUN python - <<'PY'
from importlib.metadata import distributions, version

cuda = sorted(
    d.metadata["Name"]
    for d in distributions()
    if d.metadata["Name"].lower().startswith(("nvidia-", "triton"))
)
if cuda:
    raise SystemExit(f"CUDA packages in a CPU-only image: {cuda}")
if not version("torch").endswith("+cpu"):
    raise SystemExit(f"torch {version('torch')} is not the CPU build")
print("torch:", version("torch"))
PY
# Fail the build, not the first call, if uvicorn found no WebSocket implementation.
# Without one it answers /stt's upgrade with 404 while /tts still works (#2470).
RUN python - <<'PY'
from uvicorn.config import Config


async def app(scope, receive, send):
    pass


config = Config(app=app)
config.load()
if config.ws_protocol_class is None:
    raise SystemExit("uvicorn has no WebSocket implementation: /stt would answer 404")
print("uvicorn WebSocket protocol:", config.ws_protocol_class.__module__)
PY
# pip runs only at build time. Uninstalling it removes pip and its vendored code from the
# runtime filesystem (base-image layers still hold the files), including its vendored
# pkg_resources: even the newest pip carries an old setuptools copy.
RUN python -m pip uninstall -y pip
COPY docker/speech/decode.py docker/speech/download.py docker/speech/engine.py \
     docker/speech/entrypoint.py docker/speech/limits.py docker/speech/normalize.py \
     docker/speech/outbox.py docker/speech/progress.py \
     docker/speech/server.py docker/speech/voices.py ./

RUN groupadd --gid 10001 speech \
    && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin speech
USER speech

# Listened on inside the container only. Compose does not publish it.
ENV SPEECH_PORT=8701
EXPOSE 8701
ENTRYPOINT ["python", "entrypoint.py"]
CMD ["python", "server.py"]
