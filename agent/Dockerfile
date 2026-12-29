ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE}

RUN apt-get update \
    && apt-get install -y --no-install-recommends adb ca-certificates curl unzip tcpdump iproute2 nftables openjdk-17-jre-headless python3 \
    && rm -rf /var/lib/apt/lists/*

ARG BUNDLETOOL_VERSION=1.18.3
ARG BUNDLETOOL_SHA256=a099cfa1543f55593bc2ed16a70a7c67fe54b1747bb7301f37fdfd6d91028e29
RUN mkdir -p /opt/rdf-bundletool \
    && curl --fail --location --silent --show-error "https://github.com/google/bundletool/releases/download/${BUNDLETOOL_VERSION}/bundletool-all-${BUNDLETOOL_VERSION}.jar" -o /opt/rdf-bundletool/bundletool.jar \
    && echo "${BUNDLETOOL_SHA256}  /opt/rdf-bundletool/bundletool.jar" | sha256sum -c -
ENV RDF_BUNDLETOOL_JAR=/opt/rdf-bundletool/bundletool.jar

ARG SCRCPY_VERSION=5.1
ARG SCRCPY_SHA256=7adb82c9634e015df3b34d7eef44a2a0fde4cd2a5d302a886e438e47f15c1739
RUN mkdir -p /opt/scrcpy \
    && curl --fail --location --silent --show-error \
      "https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-server-v${SCRCPY_VERSION}" \
      -o /opt/scrcpy/scrcpy-server \
    && echo "${SCRCPY_SHA256}  /opt/scrcpy/scrcpy-server" | sha256sum -c -

RUN groupadd --gid 10001 rdf \
    && useradd --uid 10001 --gid 10001 --home-dir /home/agent --create-home --shell /usr/sbin/nologin rdf \
    && mkdir -p /home/agent/.android /run/agent-control /var/lib/rdf-transfers \
    && chown 10001:10001 /var/lib/rdf-transfers && chmod 0700 /var/lib/rdf-transfers \
    && chown -R 10001:10001 /home/agent/.android \
    && chown 0:10001 /run/agent-control \
    && chmod 0770 /run/agent-control

LABEL remote-device-farm.packet-capture="1"
LABEL remote-device-farm.network-proxy="1"
LABEL remote-device-farm.proxy-gateway="1"
LABEL remote-device-farm.session-guard="1"
LABEL remote-device-farm.disk-usage-reader="1"

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY licenses /usr/share/doc/remote-device-farm
# Fixed build context of farm emulator images (built on the image builder node, see deploy/emulator/README.md).
COPY emulator-image ./emulator-image
# Legacy maintenance tools; rental cleanup requires an explicit full reset/reprovision script.
COPY scripts /opt/rdf
RUN chown -R 0:0 /opt/rdf && chmod 0755 /opt/rdf /opt/rdf/reset-android.sh

# Archived release sources may be extracted with a restrictive umask. The I/O
# agent runs as UID 10001 and must be able to read Node package metadata and
# code without granting access to runtime keys or secrets.
RUN chmod 0644 /app/package.json /app/package-lock.json \
    && chmod -R a+rX /app/src /app/emulator-image
USER 10001:10001
RUN test -r /app/package.json \
    && test -r /app/package-lock.json \
    && node --input-type=module -e "await import('ws'); await import('./src/config.mjs')"
USER root

ENV AGENT_EMULATOR_STREAM=scrcpy
CMD ["node", "src/main.mjs"]
