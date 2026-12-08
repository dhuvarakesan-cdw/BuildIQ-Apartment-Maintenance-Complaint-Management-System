FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /srv/backend
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt \
    && groupadd --gid 10001 maintenance \
    && useradd --uid 10001 --gid 10001 --no-create-home maintenance
COPY api ./api

USER 10001:10001
EXPOSE 8000
CMD ["python", "-m", "api.operations", "serve"]
