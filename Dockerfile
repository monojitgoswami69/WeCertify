FROM python:3.11-slim-trixie AS base
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 MALLOC_ARENA_MAX=2 WORKER_MODE=paused ENABLE_LIVE_MAIL=false
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core fonts-dejavu-extra ca-certificates && rm -rf /var/lib/apt/lists/*
COPY python-worker/requirements.txt .
RUN pip install --no-cache-dir --only-binary=:all: -r requirements.txt

COPY python-worker/emblems ./emblems

FROM base AS probe-tools
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-17 libnss-wrapper && rm -rf /var/lib/apt/lists/* /var/lib/postgresql/17/main
ENV PATH=/usr/lib/postgresql/17/bin:$PATH

FROM probe-tools AS probe
COPY drizzle/*.sql /schema/
COPY drizzle/meta/_journal.json /schema/meta/
COPY worker/sql/create-worker-role.sql /worker-role.sql
COPY python-worker/*.py ./
USER 65534
CMD ["python","main.py","--count","50"]

FROM base AS production
COPY python-worker/main.py python-worker/settings.py python-worker/queue_store.py python-worker/delivery.py python-worker/renderer.py python-worker/artwork.py python-worker/pdf_writer.py python-worker/service.py ./
USER 65534
CMD ["python","main.py"]
