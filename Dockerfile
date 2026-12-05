FROM python:3.12-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends android-tools-adb \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app/ .

ENV PORT=8099 PYTHONUNBUFFERED=1

# Un solo worker: lo stato ADB vive in memoria. I thread gestiscono le richieste in parallelo.
CMD ["sh", "-c", "adb start-server && exec gunicorn -b 0.0.0.0:${PORT} -w 1 --threads 8 --keep-alive 30 --access-logfile /dev/null main:app"]
