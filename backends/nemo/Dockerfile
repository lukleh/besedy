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

CMD ["python", "-c", "import nemo; from nemo.collections.asr.models import ASRModel; from lhotse.dataset.sampling import DynamicCutSampler; print(nemo.__version__)"]
