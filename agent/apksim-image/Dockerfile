FROM debian:trixie-slim
ARG TARGETARCH
ARG ACCEPT_ANDROID_TERMS=no
ENV HOME=/home/apksim ANDROID_CLI_APKSIM=1 ADB_MDNS=0 ADB_MDNS_OPENSCREEN=0 \
    APKSIM_CLI=/opt/rdf/android PYTHONDONTWRITEBYTECODE=1
COPY --chmod=0644 proxy-env.sh /usr/local/lib/rdf-sdk/proxy-env.sh
COPY --chmod=0755 apt-proxy.sh /usr/local/lib/rdf-sdk/apt-proxy.sh
RUN --mount=type=secret,id=rdf_proxy,mode=0444 --mount=type=secret,id=rdf_proxy_ca,mode=0444 --mount=type=secret,id=rdf_no_proxy,mode=0444 . /usr/local/lib/rdf-sdk/proxy-env.sh \
    && test "${TARGETARCH:-amd64}" = amd64 \
    && test "$(dpkg --print-architecture)" = amd64 \
    && test "$ACCEPT_ANDROID_TERMS" = yes \
    && rdf_apt_get update \
    && rdf_apt_get install -y --no-install-recommends ca-certificates curl python3 python3-cryptography \
       libegl1 libgl1 libgl1-mesa-dri libgbm1 libx11-6 libxext6 libxi6 libxrandr2 libxrender1 \
       libxkbcommon0 libasound2t64 libpulse0 libstdc++6 fontconfig fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 10001 --create-home --shell /usr/sbin/nologin apksim \
    && install -d -m 0755 /opt/rdf \
    && install -d -m 0700 -o apksim -g apksim "$HOME/.apksim" \
    && curl ${RDF_CURL_CA_OPT:-} --fail --show-error --silent --location --retry 2 \
       https://dl.google.com/android/cli/latest/linux_x86_64/android -o /opt/rdf/android \
    && echo '9f1f16d70fb7b760920750161a51d2b91f82af6493b04b8c06c6cad938d7bd3d  /opt/rdf/android' | sha256sum -c - \
    && chmod 0755 /opt/rdf/android
WORKDIR /opt/rdf
USER 10001
RUN --mount=type=secret,id=rdf_proxy,mode=0444 --mount=type=secret,id=rdf_proxy_ca,mode=0444 --mount=type=secret,id=rdf_no_proxy,mode=0444 . /usr/local/lib/rdf-sdk/proxy-env.sh \
    && /opt/rdf/android --no-metrics apksim -- version > /tmp/apksim-version \
    && grep -Fxq 'ro.build.version.sdk_full=37.0' "$HOME/.android/cli/packs/1.1.17205650/apksim/sysroot/system/build.prop" \
    && cd "$HOME/.android/cli/packs/1.1.17205650/apksim" \
    && test "$(find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d ' ' -f1)" = 0dd160b704fb9f1ef4d82401da9d4155e0727bc2c45ae34e906ebf6614a4b7f9 \
    && rm /tmp/apksim-version
COPY service.py viewer.html /opt/rdf/
ARG RDF_APKSIM_RECIPE
LABEL remote-device-farm.apksim-recipe=${RDF_APKSIM_RECIPE}
EXPOSE 5555/tcp 8765/tcp
ENTRYPOINT ["/usr/bin/python3", "/opt/rdf/service.py"]
