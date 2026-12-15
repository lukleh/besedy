FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64

ENV DEBIAN_FRONTEND=noninteractive \
    PIP_NO_CACHE_DIR=1 \
    PIP_ROOT_USER_ACTION=ignore \
    PYTHONUNBUFFERED=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        ffmpeg \
        libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

# The lock holds nemo-toolkit[asr]==3.0.0 and its resolved dependencies. NeMo 3
# has no [nlp] extra, so megatron-core and nvidia-resiliency-ext are not
# installed (with 2.6.1 an installed nvrx broke the import on this glibc).
COPY backends/nemo/requirements.lock /tmp/requirements.lock
RUN python -m pip install --no-deps -r /tmp/requirements.lock \
    && rm /tmp/requirements.lock

RUN python - <<'PY'
from pathlib import Path

from torch.utils.data import Sampler

try:
    import lhotse
except Exception as exc:
    print(f"Skipping lhotse patch (import failed: {exc})")
    raise SystemExit(0)

if Sampler.__init__ is object.__init__:
    base = Path(lhotse.__file__).resolve().parent / "dataset" / "sampling" / "base.py"
    if not base.exists():
        print("Warning: lhotse base.py not found; skipping patch.")
        raise SystemExit(0)
    lines = base.read_text().splitlines()
    target_block = [
        "        super().__init__(",
        "            data_source=None",
        "        )  # the \"data_source\" arg is not used in Sampler...",
    ]
    for idx in range(len(lines) - len(target_block) + 1):
        if lines[idx : idx + len(target_block)] == target_block:
            lines[idx : idx + len(target_block)] = [
                "        super().__init__()  # the \"data_source\" arg is not used in Sampler..."
            ]
            base.write_text("\n".join(lines) + "\n")
            print("Patched lhotse CutSampler super().__init__ for torch sampler compatibility.")
            break
PY

CMD ["python", "-c", "import nemo; from nemo.collections.asr.models import ASRModel; from lhotse.dataset.sampling import DynamicCutSampler; print(nemo.__version__)"]
