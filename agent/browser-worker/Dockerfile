FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        chromium chromium-driver ca-certificates fonts-liberation \
        bash xvfb x11-utils openbox ffmpeg xdotool python3 \
    && groupadd --gid 1201 browser \
    && useradd --uid 1200 --gid 1201 --create-home --shell /usr/sbin/nologin browser \
    && rm -rf /var/lib/apt/lists/*

COPY --chmod=0555 entrypoint.sh /opt/browser-worker/entrypoint.sh
COPY --chmod=0444 *.py /opt/browser-worker/
RUN chmod 0555 /opt/browser-worker

ENV HOME=/home/browser DISPLAY=:99 RDF_BROWSER_NAME=chromium
USER 1200:1201
WORKDIR /home/browser
EXPOSE 4444 9000
ENTRYPOINT ["/bin/bash", "/opt/browser-worker/entrypoint.sh"]
