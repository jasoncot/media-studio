FROM ubuntu:26.04@sha256:157dc3d6e4a3e4f2c68d12df9df9ed6e808b59af6d4c3757b432b4f519916725

ENV container=docker
STOPSIGNAL SIGRTMIN+3
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bubblewrap dbus-user-session systemd systemd-sysv util-linux coreutils \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --create-home --shell /bin/bash studio \
 && install -d -m 0755 /var/lib/systemd/linger /etc/systemd/system/multi-user.target.wants \
 && touch /var/lib/systemd/linger/studio \
 && ln -sf /etc/systemd/system/studio-probe.service /etc/systemd/system/multi-user.target.wants/studio-probe.service
COPY entrypoint.sh /usr/local/sbin/probe-entrypoint
COPY check.sh /usr/local/sbin/studio-probe-check
COPY bwrap-check.sh /usr/local/sbin/studio-probe-bwrap-check
COPY worker.sh /usr/local/sbin/studio-probe-worker
COPY studio-probe.service /etc/systemd/system/studio-probe.service
RUN chmod 0755 /usr/local/sbin/probe-entrypoint /usr/local/sbin/studio-probe-check /usr/local/sbin/studio-probe-bwrap-check /usr/local/sbin/studio-probe-worker
ENTRYPOINT ["/usr/local/sbin/probe-entrypoint"]
CMD ["/sbin/init"]

