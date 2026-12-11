FROM python:3.13-slim-bookworm

ARG GOOGLE_GENAI_VERSION=3.9.0

ENV PIP_NO_CACHE_DIR=1 \
    PIP_ROOT_USER_ACTION=ignore \
    PYTHONUNBUFFERED=1

# No model runs here: the worker only talks to the Gemini API.
RUN python -m pip install \
        "google-genai==${GOOGLE_GENAI_VERSION}" \
        python-dotenv

CMD ["python", "-c", "from google import genai; print(genai.__version__)"]
