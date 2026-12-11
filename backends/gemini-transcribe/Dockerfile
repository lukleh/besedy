FROM python:3.13-slim-bookworm@sha256:f0fa218d5b06f9b9235024fa061cde2cb141f726de52134471053d2d9b5324a3

ENV PIP_NO_CACHE_DIR=1 \
    PIP_ROOT_USER_ACTION=ignore \
    PYTHONUNBUFFERED=1

# No model runs here: the worker only talks to the Gemini API.
COPY backends/gemini-transcribe/requirements.lock /tmp/requirements.lock
RUN python -m pip install --no-deps -r /tmp/requirements.lock \
    && rm /tmp/requirements.lock

CMD ["python", "-c", "from google import genai; print(genai.__version__)"]
