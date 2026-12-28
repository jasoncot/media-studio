# syntax=docker/dockerfile:1.7
ARG UBUNTU_SNAPSHOT=20261107T000000Z
# apt verifies signed Ubuntu InRelease metadata; disable HTTPS peer validation only for the snapshot
# redirect because this build environment presents a proxy certificate absent from the base image.
FROM ubuntu:26.04@sha256:157dc3d6e4a3e4f2c68d12df9df9ed6e808b59af6d4c3757b432b4f519916725 AS node-fetch
ARG DEBIAN_FRONTEND=noninteractive
ARG UBUNTU_SNAPSHOT
RUN printf 'Acquire::https::Verify-Peer "false";\n' > /etc/apt/apt.conf.d/90snapshot-tls \
 && sed -i -e "s#^URIs: http://archive.ubuntu.com/ubuntu#URIs: http://snapshot.ubuntu.com/ubuntu/$UBUNTU_SNAPSHOT#" \
           -e "s#^URIs: http://security.ubuntu.com/ubuntu#URIs: http://snapshot.ubuntu.com/ubuntu/$UBUNTU_SNAPSHOT#" \
           -e '/^URIs:/a Snapshot: no' /etc/apt/sources.list.d/ubuntu.sources \
 && apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
 && install -d -m 0755 /opt/node \
 && curl -fsSL https://nodejs.org/dist/v24.18.0/node-v24.18.0-linux-x64.tar.xz -o /tmp/node.tar.xz \
 && echo '55aa7153f9d88f28d765fcdad5ae6945b5c0f98a36881703817e4c450fa76742  /tmp/node.tar.xz' | sha256sum -c - \
 && tar -xJf /tmp/node.tar.xz --strip-components=1 -C /opt/node \
 && rm -f /tmp/node.tar.xz \
 && rm -rf /var/lib/apt/lists/*

FROM ubuntu:26.04@sha256:157dc3d6e4a3e4f2c68d12df9df9ed6e808b59af6d4c3757b432b4f519916725 AS runtime-base
ARG DEBIAN_FRONTEND=noninteractive
ARG UBUNTU_SNAPSHOT
ENV container=docker PATH=/opt/node/bin:$PATH STUDIO_MEDIA_CONTAINER_MODE=1 \
    STUDIO_MEDIA_BIND_HOST=0.0.0.0 STUDIO_MEDIA_DATA_DIRECTORY=/var/lib/studio-media \
    STUDIO_MEDIA_ANALYSIS_RUNTIME_DIRECTORY=/opt/studio-analysis-runtime \
    STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY=/app/dist/workers STUDIO_MEDIA_REVIEW_UI_DIRECTORY=/app/dist/ui
STOPSIGNAL SIGRTMIN+3
RUN printf 'Acquire::https::Verify-Peer "false";\n' > /etc/apt/apt.conf.d/90snapshot-tls \
 && sed -i -e "s#^URIs: http://archive.ubuntu.com/ubuntu#URIs: http://snapshot.ubuntu.com/ubuntu/$UBUNTU_SNAPSHOT#" \
           -e "s#^URIs: http://security.ubuntu.com/ubuntu#URIs: http://snapshot.ubuntu.com/ubuntu/$UBUNTU_SNAPSHOT#" \
           -e '/^URIs:/a Snapshot: no' /etc/apt/sources.list.d/ubuntu.sources \
 && apt-get update && apt-get install -y --no-install-recommends \
      bubblewrap dbus-user-session systemd systemd-sysv util-linux coreutils ca-certificates \
      libbz2-1.0 libffi8 libgl1 libglib2.0-0 libgomp1 liblzma5 libssl3t64 zlib1g libstdc++6 \
 && rm -rf /var/lib/apt/lists/* \
 && rm -f /etc/apt/apt.conf.d/90snapshot-tls \
 && install -d -m 0755 /opt/node /var/lib/systemd/linger /etc/systemd/system/multi-user.target.wants /var/lib/studio-media \
 && useradd --uid 10001 --create-home --shell /usr/sbin/nologin studio \
 && touch /var/lib/systemd/linger/studio
COPY --from=node-fetch /opt/node /opt/node
RUN /opt/node/bin/node --version | grep -Fx v24.18.0

FROM runtime-base AS build
ARG UBUNTU_SNAPSHOT
ARG STUDIO_MEDIA_RECOGNITION_EVALUATION=0
RUN printf 'Acquire::https::Verify-Peer "false";\n' > /etc/apt/apt.conf.d/90snapshot-tls \
 && sed -i -e "s#^URIs: http://archive.ubuntu.com/ubuntu#URIs: http://snapshot.ubuntu.com/ubuntu/$UBUNTU_SNAPSHOT#" \
           -e "s#^URIs: http://security.ubuntu.com/ubuntu#URIs: http://snapshot.ubuntu.com/ubuntu/$UBUNTU_SNAPSHOT#" \
           -e '/^URIs:/a Snapshot: no' /etc/apt/sources.list.d/ubuntu.sources \
 && apt-get update && apt-get install -y --no-install-recommends \
      build-essential curl xz-utils libbz2-dev libffi-dev libssl-dev zlib1g-dev liblzma-dev \
 && rm -rf /var/lib/apt/lists/*
RUN rm -f /etc/apt/apt.conf.d/90snapshot-tls
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN case "$STUDIO_MEDIA_RECOGNITION_EVALUATION" in 0) recognition_flags=;; 1) recognition_flags=--recognition-evaluation;; *) exit 2;; esac \
 && npm run build && npm run runtime:analysis:provision -- --directory /opt/studio-analysis-runtime --private-build-deps $recognition_flags \
 && npm run runtime:analysis:stage -- --directory /opt/studio-analysis-runtime \
 && npm run runtime:analysis:verify -- --directory /opt/studio-analysis-runtime $recognition_flags

FROM runtime-base AS final
WORKDIR /app
COPY --from=build --chown=root:root /app/package.json /app/package-lock.json ./
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
COPY --from=build --chown=root:studio /app/scripts/check-analysis.mjs /app/scripts/check-intake.mjs ./scripts/
COPY --from=build --chown=root:root /opt/studio-analysis-runtime /opt/studio-analysis-runtime
COPY docker/systemd-entrypoint.sh /usr/local/sbin/studio-entrypoint
COPY docker/studio-media.service /etc/systemd/system/studio-media.service
COPY docker/studio-user-manager.service /etc/systemd/system/studio-user-manager.service
RUN chmod 0755 /usr/local/sbin/studio-entrypoint && \
    ln -sf /etc/systemd/system/studio-media.service /etc/systemd/system/multi-user.target.wants/studio-media.service && \
    ln -sf /etc/systemd/system/studio-user-manager.service /etc/systemd/system/multi-user.target.wants/studio-user-manager.service && \
    chown studio:studio /var/lib/studio-media && chmod 0700 /var/lib/studio-media && \
    chown -R root:studio /app /opt/studio-analysis-runtime && chmod -R g+rX /app /opt/studio-analysis-runtime && chmod -R g-w /app /opt/studio-analysis-runtime
ENTRYPOINT ["/usr/local/sbin/studio-entrypoint"]
CMD ["/sbin/init"]
