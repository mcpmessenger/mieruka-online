#!/bin/bash
# build.sh — runs ONCE on the image builder instance (cloud-init user-data). Produces the runner box
# image: the harness at a git commit, Node, Glazyr (pinned browser by SHA-256), Playwright MCP and its
# Chromium (usable with no registry access), nftables, the supervisor and its systemd units.
# Progress and the result marker go to the serial console, which the orchestrator reads.
#   placeholders filled by infra/build-image.mjs:  __ARCHIVE_URL__  __GIT_COMMIT__
set -euo pipefail
exec > >(tee -a /var/log/mieruka-build.log > /dev/console) 2>&1
trap 'echo "MIERUKA-BUILD-FAILED line ${LINENO}: ${BASH_COMMAND}"; sync; systemctl poweroff' ERR

ARCHIVE_URL='__ARCHIVE_URL__'
GIT_COMMIT='__GIT_COMMIT__'
GLAZYR_VERSION='0.3.5'
GLAZYR_SHELL_SHA256='71a074930239907205246f09d6df2e2cd2c378ea6ad56c50d7622042477c0fd8'
PW_MCP_VERSION='0.0.86'
BU_VERSION='1.0.9'
BU_TIKTOKEN_VERSION='0.14.0'
BU_WEBSOCKETS_VERSION='15.0.1'
GLAZYR_HOME=/var/lib/mieruka/glazyr-home
export DEBIAN_FRONTEND=noninteractive
step() { echo "MIERUKA-BUILD-STEP $*"; }
# every download: bounded connect time, retries, and abort+retry when a transfer stalls (< 100 kB/s for 60 s)
fetch() { curl -fsSL --connect-timeout 20 --max-time 900 --retry 5 --retry-all-errors --retry-delay 5 --speed-limit 100000 --speed-time 60 "$@"; }

step "packages"
systemctl stop unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer 2>/dev/null || true
apt-get purge -y -qq unattended-upgrades >/dev/null
apt-get update -qq
apt-get install -y -qq ca-certificates curl xz-utils jq python3 python3-venv python3-pip nftables util-linux \
  libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
  libxrandr2 libgbm1 libasound2t64 libpango-1.0-0 libcairo2 libxshmfence1 fonts-liberation >/dev/null
systemctl disable --now ssh.socket ssh.service 2>/dev/null || true

step "node"
NODE_TAR=$(fetch https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt | awk '/linux-x64.tar.xz$/{print $2}')
fetch -o "/tmp/${NODE_TAR}" "https://nodejs.org/dist/latest-v24.x/${NODE_TAR}"
(cd /tmp && fetch https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt | grep " ${NODE_TAR}\$" | sha256sum -c -)
tar -xJf "/tmp/${NODE_TAR}" -C /usr/local --strip-components=1
node -v

step "runner user and layout"
useradd --system --create-home --home-dir /home/runner --shell /usr/sbin/nologin runner
mkdir -p /opt/mieruka/src /opt/mieruka/glazyr /opt/mieruka/ms-playwright "${GLAZYR_HOME}" /etc/mieruka
fetch -o /tmp/mieruka.tar "${ARCHIVE_URL}"
tar -xf /tmp/mieruka.tar -C /opt/mieruka/src
mv /opt/mieruka/src /opt/mieruka/app
cp -r /opt/mieruka/app/infra/box /opt/mieruka/box
(cd /opt/mieruka/app && timeout 900 npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
(cd /opt/mieruka/box && timeout 900 npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
mkdir -p /opt/mieruka/app/harness/results
chown -R runner:runner /opt/mieruka/app/harness/results /home/runner "${GLAZYR_HOME}" /opt/mieruka/ms-playwright

step "glazyr ${GLAZYR_VERSION}"
(cd /opt/mieruka/glazyr && npm init -y >/dev/null && timeout 900 npm install --ignore-scripts --save-exact --no-audit --no-fund "@glazyr/mcp@${GLAZYR_VERSION}")
# The launcher downloads its browser bundle on first run with no timeout or retry. Fetch it here instead,
# with retries and stall detection, extract it exactly as the launcher does, record the archive's SHA-256
# and check the pinned SHA-256 of the browser binary before anything uses it. The launcher then finds the
# browser in place and skips its own download.
GLAZYR_BUNDLE_VERSION=$(grep -oE "BUNDLE_VERSION = '[0-9.]+'" /opt/mieruka/glazyr/node_modules/@glazyr/mcp/launcher.js | grep -oE "[0-9.]+")
GLAZYR_BUNDLE_URL_USED="https://github.com/mcpmessenger/glazyr-mcp/releases/download/v${GLAZYR_BUNDLE_VERSION}/glazyr-browser-linux-x64.tar.xz"
grep -q 'releases/download/v${BUNDLE_VERSION}/glazyr-browser-linux-x64.tar.xz' /opt/mieruka/glazyr/node_modules/@glazyr/mcp/launcher.js
echo "glazyr bundle ${GLAZYR_BUNDLE_VERSION}: ${GLAZYR_BUNDLE_URL_USED}"
mkdir -p "${GLAZYR_HOME}/browser"
fetch -o /tmp/glazyr-bundle.tar.xz "${GLAZYR_BUNDLE_URL_USED}"
GLAZYR_BUNDLE_SHA256=$(sha256sum /tmp/glazyr-bundle.tar.xz | cut -d' ' -f1)
tar -xJf /tmp/glazyr-bundle.tar.xz -C "${GLAZYR_HOME}/browser" --strip-components=1
chmod 0755 "${GLAZYR_HOME}/browser/headless_shell"
rm -f /tmp/glazyr-bundle.tar.xz
GOT_SHA=$(sha256sum "${GLAZYR_HOME}/browser/headless_shell" | cut -d' ' -f1)
echo "glazyr headless_shell sha256: ${GOT_SHA} (bundle archive sha256 ${GLAZYR_BUNDLE_SHA256})"
if [ "${GOT_SHA}" != "${GLAZYR_SHELL_SHA256}" ]; then echo "MIERUKA-BUILD-FAILED glazyr browser bundle sha256 ${GOT_SHA} != pinned ${GLAZYR_SHELL_SHA256}"; sync; systemctl poweroff; exit 1; fi
chown -R runner:runner "${GLAZYR_HOME}"
LAUNCHER=/opt/mieruka/glazyr/node_modules/@glazyr/mcp/launcher.js
# run from the app directory so the MCP SDK resolves from its node_modules
cp /opt/mieruka/box/glazyr-warm.mjs /opt/mieruka/app/glazyr-warm.mjs
timeout 600 setpriv --reuid=runner --regid=runner --init-groups env HOME=/home/runner PATH=/usr/local/bin:/usr/bin:/bin \
  node /opt/mieruka/app/glazyr-warm.mjs "${LAUNCHER}" "${GLAZYR_HOME}"
rm -f /opt/mieruka/app/glazyr-warm.mjs
pkill -u runner -f 'glazyr_mcp.py --resident' || true
pkill -u runner -f 'headless_shell' || true
sleep 2
rm -f "${GLAZYR_HOME}"/resident.*
RECHECK_SHA=$(sha256sum "${GLAZYR_HOME}/browser/headless_shell" | cut -d' ' -f1)
if [ "${RECHECK_SHA}" != "${GLAZYR_SHELL_SHA256}" ]; then echo "MIERUKA-BUILD-FAILED glazyr browser changed during the warm start: ${RECHECK_SHA}"; sync; systemctl poweroff; exit 1; fi

step "playwright mcp ${PW_MCP_VERSION}"
PW_CORE=$(cd /tmp && npm view "@playwright/mcp@${PW_MCP_VERSION}" dependencies.playwright)
PLAYWRIGHT_BROWSERS_PATH=/opt/mieruka/ms-playwright timeout 1200 npx --yes "playwright@${PW_CORE}" install --with-deps chromium
chown -R runner:runner /opt/mieruka/ms-playwright
# runas is a shell function, so the time limit is applied inside it (timeout cannot run a function)
runas() { timeout 600 setpriv --reuid=runner --regid=runner --init-groups env HOME=/home/runner PATH=/usr/local/bin:/usr/bin:/bin PLAYWRIGHT_BROWSERS_PATH=/opt/mieruka/ms-playwright "$@"; }
runas npx --yes "@playwright/mcp@${PW_MCP_VERSION}" --help >/dev/null
runas npx --yes "@playwright/mcp@latest" --help >/dev/null
# the harness spawns "npx --yes @playwright/mcp@latest"; prove it starts with no network at all
PW_OFFLINE_VERSION=$(timeout 120 unshare -n setpriv --reuid=runner --regid=runner --init-groups env HOME=/home/runner PATH=/usr/local/bin:/usr/bin:/bin npm_config_offline=true npx --yes @playwright/mcp@latest --version | sed -E 's/^Version //')
echo "playwright mcp, offline: ${PW_OFFLINE_VERSION}"
CHROMIUM_PATH=$(find /opt/mieruka/ms-playwright -path '*chrome-linux*/chrome' -type f | head -1)
CHROMIUM_DIR=$(basename "$(dirname "$(dirname "${CHROMIUM_PATH}")")")
test -x "${CHROMIUM_PATH}"
"${CHROMIUM_PATH}" --version || true
# The MCP SDK starts stdio servers with only HOME, LOGNAME, PATH, SHELL, TERM and USER, so
# PLAYWRIGHT_BROWSERS_PATH never reaches Playwright MCP and it looks in its default,
# $HOME/.cache/ms-playwright (acceptance run 3). Link the default to the installed browsers.
mkdir -p /home/runner/.cache
ln -sfn /opt/mieruka/ms-playwright /home/runner/.cache/ms-playwright
chown -h runner:runner /home/runner/.cache /home/runner/.cache/ms-playwright
# check: the exact path Playwright expects without PLAYWRIGHT_BROWSERS_PATH, run as runner with the SDK's env only
PW_DEFAULT_CHROME="/home/runner/.cache/ms-playwright/${CHROMIUM_PATH#/opt/mieruka/ms-playwright/}"
if ! timeout 60 setpriv --reuid=runner --regid=runner --init-groups env -i HOME=/home/runner LOGNAME=runner USER=runner SHELL=/bin/sh TERM=dumb PATH=/usr/local/bin:/usr/bin:/bin test -x "${PW_DEFAULT_CHROME}"; then
  echo "MIERUKA-BUILD-FAILED playwright default browser path ${PW_DEFAULT_CHROME} is not executable for the runner user"; sync; systemctl poweroff; exit 1
fi
PW_DEFAULT_VERSION=$(timeout 60 setpriv --reuid=runner --regid=runner --init-groups env -i HOME=/home/runner LOGNAME=runner USER=runner SHELL=/bin/sh TERM=dumb PATH=/usr/local/bin:/usr/bin:/bin "${PW_DEFAULT_CHROME}" --headless --no-sandbox --version 2>/dev/null || true)
echo "playwright default browser path ok: ${PW_DEFAULT_CHROME} (${PW_DEFAULT_VERSION})"

step "browser-use ${BU_VERSION}"
# The Browser Use stack: browser-use (pinned) in its own virtualenv, run by harness/hosted/browser_use_adapter.py
# from /opt/mieruka/bu-run, which holds an empty .env (browser-use loads the first .env upward of its working
# directory). The tokenizer's encoding is cached here so the box needs no network for it; the installed set is
# frozen into the image and its SHA-256 recorded in the manifest.
python3 -m venv /opt/mieruka/bu
timeout 1200 /opt/mieruka/bu/bin/pip install --no-cache-dir --disable-pip-version-check -q \
  "browser-use[google,anthropic]==${BU_VERSION}" "tiktoken==${BU_TIKTOKEN_VERSION}" "websockets==${BU_WEBSOCKETS_VERSION}"
/opt/mieruka/bu/bin/pip freeze --disable-pip-version-check > /opt/mieruka/bu/freeze.txt
BU_FREEZE_SHA256=$(sha256sum /opt/mieruka/bu/freeze.txt | cut -d' ' -f1)
BU_PYTHON=$(/opt/mieruka/bu/bin/python -c 'import platform; print(platform.python_version())')
mkdir -p /opt/mieruka/bu/tiktoken /opt/mieruka/bu-run
TIKTOKEN_CACHE_DIR=/opt/mieruka/bu/tiktoken /opt/mieruka/bu/bin/python -c "import tiktoken; assert len(tiktoken.get_encoding('cl100k_base').encode('hello world')) == 2"
: > /opt/mieruka/bu-run/.env
chmod -R a+rX /opt/mieruka/bu /opt/mieruka/bu-run
# check: as the runner user with no network at all, the adapter imports browser-use and counts tokens
BU_IMPORT=$(timeout 120 unshare -n setpriv --reuid=runner --regid=runner --init-groups env -i HOME=/home/runner PATH=/usr/bin:/bin ANONYMIZED_TELEMETRY=false TIKTOKEN_CACHE_DIR=/opt/mieruka/bu/tiktoken \
  sh -c 'cd /opt/mieruka/bu-run && /opt/mieruka/bu/bin/python -c "import browser_use, tiktoken; print(browser_use.__version__, len(tiktoken.get_encoding(\"cl100k_base\").encode(\"hello world\")))"')
echo "browser-use offline import as runner: ${BU_IMPORT}"
if [ "${BU_IMPORT}" != "${BU_VERSION} 2" ]; then echo "MIERUKA-BUILD-FAILED browser-use offline import: ${BU_IMPORT}"; sync; systemctl poweroff; exit 1; fi

step "stagehand"
# The Stagehand stack: @browserbasehq/stagehand in its own directory, installed with npm ci from the committed lock
# file (infra/box/stagehand/package-lock.json: every package and its integrity hash pinned). The lock's SHA-256 is
# the installed-set checksum recorded in the manifest.
install -d /opt/mieruka/stagehand
cp /opt/mieruka/app/infra/box/stagehand/package.json /opt/mieruka/app/infra/box/stagehand/package-lock.json /opt/mieruka/stagehand/
(cd /opt/mieruka/stagehand && timeout 900 npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
SH_VERSION=$(jq -r .version /opt/mieruka/stagehand/node_modules/@browserbasehq/stagehand/package.json)
SH_LOCK_SHA256=$(sha256sum /opt/mieruka/stagehand/package-lock.json | cut -d' ' -f1)
chmod -R a+rX /opt/mieruka/stagehand
# check: as the runner user with no network at all, the SDK imports
SH_IMPORT=$(timeout 120 unshare -n setpriv --reuid=runner --regid=runner --init-groups env -i HOME=/home/runner PATH=/usr/local/bin:/usr/bin:/bin \
  node --input-type=module -e "const m = await import('/opt/mieruka/stagehand/node_modules/@browserbasehq/stagehand/dist/index.mjs'); console.log(typeof m.Stagehand.create, typeof m.localBrowser.launch)")
echo "stagehand ${SH_VERSION} offline import as runner: ${SH_IMPORT}"
if [ "${SH_IMPORT}" != "function function" ]; then echo "MIERUKA-BUILD-FAILED stagehand offline import: ${SH_IMPORT}"; sync; systemctl poweroff; exit 1; fi

step "s3 address ranges for the egress rules"
fetch https://ip-ranges.amazonaws.com/ip-ranges.json | jq '[.prefixes[] | select(.service=="S3" and .region=="us-east-1") | .ip_prefix]' > /opt/mieruka/s3-ranges.json
test "$(jq length /opt/mieruka/s3-ranges.json)" -gt 0

step "manifest"
PUPPETEER_VERSION=$(jq -r .version /opt/mieruka/app/node_modules/puppeteer-core/package.json)
APP_LOCK_SHA256=$(sha256sum /opt/mieruka/app/package-lock.json | cut -d' ' -f1)
AX_FORMAT=$(grep -oE "FORMAT_VERSION = '[a-z0-9]+'" /opt/mieruka/app/harness/adapters/axtree.js | grep -oE "'[a-z0-9]+'" | tr -d "'")
jq -n --arg built "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg commit "${GIT_COMMIT}" --arg node "$(node -v)" --arg ubuntu "$(. /etc/os-release; echo "$VERSION")" \
  --arg glazyr "${GLAZYR_VERSION}" --arg gsha "${GOT_SHA}" --arg gbundle "${GLAZYR_BUNDLE_VERSION}" --arg gbsha "${GLAZYR_BUNDLE_SHA256}" \
  --arg pwmcp "${PW_OFFLINE_VERSION}" --arg pwcore "${PW_CORE}" --arg chromium "${CHROMIUM_DIR}" --arg cpath "${CHROMIUM_PATH}" --arg ax "${AX_FORMAT}" \
  --arg sh "${SH_VERSION}" --arg shlock "${SH_LOCK_SHA256}" --arg pptr "${PUPPETEER_VERSION}" --arg applock "${APP_LOCK_SHA256}" --arg bu "${BU_VERSION}" --arg bupy "${BU_PYTHON}" --arg bufreeze "${BU_FREEZE_SHA256}" \
  '{builtAt:$built, gitCommit:$commit, chromiumPath:$cpath,
    versions:{ node:$node, ubuntu:$ubuntu,
      glazyr:{ package:"@glazyr/mcp", version:$glazyr, browserBundle:$gbundle, browserBundleSha256:$gbsha, headlessShellSha256:$gsha },
      playwrightMcp:{ package:"@playwright/mcp", version:$pwmcp, playwright:$pwcore, browser:$chromium },
      rawCdp:{ driver:"puppeteer-core (harness)", package:"puppeteer-core", version:$pptr, lockSha256:$applock, adapter:"harness/hosted/cdp-session.js", browser:$chromium },
      axtree:{ adapter:"harness/adapters/axtree.js", perceptionFormat:("axtree/"+$ax), browser:$chromium },
      stagehand:{ package:"@browserbasehq/stagehand", version:$sh, lockSha256:$shlock, adapter:"harness/hosted/stagehand.js", browser:$chromium },
      browserUse:{ package:"browser-use", version:$bu, python:$bupy, freezeSha256:$bufreeze, adapter:"harness/hosted/browser_use_adapter.py", browser:$chromium } } }' > /opt/mieruka/manifest.json
cat /opt/mieruka/manifest.json

step "services"
install -m 0644 /opt/mieruka/box/mieruka-runner.service /etc/systemd/system/mieruka-runner.service
install -m 0644 /opt/mieruka/box/mieruka-hardstop.service /etc/systemd/system/mieruka-hardstop.service
install -m 0644 /opt/mieruka/box/mieruka-hardstop.timer /etc/systemd/system/mieruka-hardstop.timer
systemctl daemon-reload
# refuse units that systemd would ignore parts of (the first box ignored SuccessAction in [Service])
VERIFY=$(systemd-analyze verify mieruka-runner.service mieruka-hardstop.service mieruka-hardstop.timer 2>&1 || true)
echo "systemd-analyze verify: ${VERIFY:-clean}"
if echo "${VERIFY}" | grep -qiE "unknown|ignoring|cycle|invalid"; then echo "MIERUKA-BUILD-FAILED systemd units: ${VERIFY}"; sync; systemctl poweroff; exit 1; fi
systemctl enable mieruka-runner.service mieruka-hardstop.timer

step "clean"
apt-get clean
rm -rf /tmp/* /root/.npm /root/.cache
cloud-init clean --logs --seed

# the serial console cuts long lines at about 1 KB: print the manifest in numbered chunks
base64 -w 400 /opt/mieruka/manifest.json | nl -w1 -s" " | while read -r n chunk; do echo "MIERUKA-BUILD-MANIFEST-PART ${n} ${chunk}"; done
echo "MIERUKA-BUILD-OK"
sync
systemctl poweroff
