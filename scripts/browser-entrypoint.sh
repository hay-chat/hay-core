#!/bin/sh
# Entrypoint of the `browser` image: the Chromium that renders websites for
# knowledge-base imports. The container has no network. Two unix sockets on
# shared volumes are its only links:
#   /run/hay-browser/devtools.sock      the server drives Chromium through it
#   /run/hay-browser-egress/proxy.sock  the browser-egress proxy, the only way out
# Chromium speaks TCP only, so socat joins each socket to a loopback port.
#
# The flags mirror BROWSER_LAUNCH_ARGS and browserProxyArgs() in
# server/services/headless-browser.service.ts (a test keeps them in step). The
# proxy flags send every request to the proxy, loopback included, and stop
# Chromium resolving names itself; the server refuses to render in a browser
# that is started without them.
set -eu

socat UNIX-LISTEN:/run/hay-browser/devtools.sock,fork,unlink-early,mode=660 TCP:127.0.0.1:9222 &
socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/hay-browser-egress/proxy.sock &

exec chromium --headless --no-sandbox \
  --disable-dev-shm-usage \
  --disable-gpu \
  --disable-extensions \
  --disable-background-networking \
  --disable-default-apps \
  --disable-sync \
  --disable-translate \
  --metrics-recording-only \
  --no-first-run \
  --force-webrtc-ip-handling-policy=disable_non_proxied_udp \
  --disable-quic \
  --proxy-server=http://127.0.0.1:3128 \
  "--proxy-bypass-list=<-loopback>" \
  "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1" \
  --remote-debugging-port=9222 \
  --user-data-dir=/tmp/chrome \
  about:blank
