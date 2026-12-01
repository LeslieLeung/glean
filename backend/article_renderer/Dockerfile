FROM python:3.14-slim-trixie

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app

RUN pip install --no-cache-dir 'playwright==1.64.1' 'fastapi==0.122.0' 'uvicorn==0.38.0' \
    && playwright install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home renderer

COPY packages/rss/ ./rss/
RUN pip install --no-cache-dir httpx==0.28.1 anyio==4.12.0 ./rss

COPY article_renderer/app.py .
USER renderer
EXPOSE 8000
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log", "--limit-concurrency", "20"]
