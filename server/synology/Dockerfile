FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py osm_import.py gov_import.py sources.py stitch.py curated_hikes.json ./
COPY web ./web
ENV TK_DATA_DIR=/data TK_PORT=8787
EXPOSE 8787
VOLUME ["/data"]
CMD ["python", "server.py"]
