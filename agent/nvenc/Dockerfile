# Optional extension of the stock Debian bookworm Linux agent.
ARG AGENT_BASE=rdf-agent:local
FROM ${AGENT_BASE} AS nvenc-tools
USER root
RUN apt-get update && apt-get install -y --no-install-recommends g++ make libavcodec-dev libavutil-dev libcurl4-openssl-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY nvenc/ ./
RUN make test && make rdf-nvenc

FROM ${AGENT_BASE}
USER root
RUN apt-get update && apt-get install -y --no-install-recommends libavcodec59 libavutil57 libcurl4 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=nvenc-tools /build/rdf-nvenc /opt/rdf/rdf-nvenc
RUN chmod 0755 /opt/rdf/rdf-nvenc
