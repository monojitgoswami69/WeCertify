FROM python:3.11-slim AS worker
ENV WORKER_MODE=lab PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 MALLOC_ARENA_MAX=2
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
COPY requirements.txt .
RUN pip install --no-cache-dir --only-binary=:all: -r requirements.txt
COPY *.py ./
COPY emblems ./emblems
USER 65534
CMD ["python", "main.py"]

FROM worker AS mock
USER root
RUN pip install --no-cache-dir --only-binary=:all: zxing-cpp==3.2.2 pypdfium2==5.16.0
USER 65534
CMD ["python", "fixture.py"]
