# Browser-test image for scripts/check-browser-in-docker.sh (US-100): the studio image plus Chromium.
# The browser fixture runs the service natively, and its workers need the systemd user manager,
# bubblewrap and cgroup v2 that only this image provides. Build with no context:
#   docker build -t studio-media-browser-test:local - < docker/browser-test/Dockerfile
FROM studio-media:local
USER root
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN cd /app && /opt/node/bin/npx playwright install --with-deps chromium && chmod -R a+rX /opt/playwright
