#!/bin/bash
# usage: HUB_DIR=<build dir> CLOUDCLI_APP=<installed package> deploy.sh TAG  — build work.js and publish it under dist/assets/TAG/
set -euo pipefail
TAG=$1; CC=${HUB_DIR:?set HUB_DIR to the build directory}; APP=${CLOUDCLI_APP:?set CLOUDCLI_APP to the installed @cloudcli-ai/cloudcli}; D=$APP/dist
node $CC/build-hub.mjs
node -e 'const fs=require("fs");const w=fs.readFileSync(process.env.HUB_DIR+"/work.js","utf8");if(w.split("/*@@HUB@@*/").length!==2)throw new Error("marker");fs.writeFileSync(process.env.HUB_DIR+"/final.js",w.replace("/*@@HUB@@*/",()=>fs.readFileSync(process.env.HUB_DIR+"/hub.out.js","utf8")))'
# Full TDZ scan needs ~1 GB; with a previous clean build only the changed top-level chunks are checked.
if [ -f $CC/final.prev.js ]; then TDZ="node $CC/tdz-chunks.mjs $CC/final.prev.js $CC/final.js"; else TDZ="node --max-old-space-size=1200 $CC/tdz.mjs $CC/final.js"; fi
$TDZ | tail -1 | tee /dev/stderr | grep -q 'TDZ clean' || { echo "TDZ check failed"; exit 1; }
mkdir -p $CC/out && rm -rf $CC/out/$TAG && mkdir $CC/out/$TAG
$CC/tools/node_modules/.bin/esbuild $CC/final.js --minify --format=esm --target=es2022 --log-level=warning --outfile=$CC/out/$TAG/index-BYQr8OGp.js
sed -i "s#\"assets/#\"assets/$TAG/#g" $CC/out/$TAG/index-BYQr8OGp.js
for f in $D/assets/*.js; do b=$(basename $f); [[ $b == index-* ]] || cp $f $CC/out/$TAG/; done
sudo rm -rf $D/assets/$TAG && sudo cp -r $CC/out/$TAG $D/assets/$TAG
IDX=$D/index.html; SW=$D/sw.js
if [ -n "${STAGE:-}" ]; then IDX=$D/index.$TAG.html; SW=$D/sw.$TAG.js; sudo cp $D/index.html $IDX; sudo cp $D/sw.js $SW; fi
sudo sed -i -E "s#/assets/([a-z0-9]+/)?(index-BYQr8OGp[^\"]*|vendor-[^\"]*)\.js#/assets/$TAG/\2.js#g; s#/assets/$TAG/index-BYQr8OGp[^\"]*\.js#/assets/$TAG/index-BYQr8OGp.js#" $IDX
# Design layer: theme.css sits next to index.html (outside /assets/, which the service worker caches first) and is linked after the stock stylesheet.
sudo cp $CC/theme.css $D/theme.css
sudo mkdir -p $D/fonts && sudo cp $CC/fonts/* $D/fonts/
grep -q 'theme.css' $IDX || sudo sed -i -E "s#(<link rel=\"stylesheet\"[^>]*href=\"/assets/index-[^\"]*\.css\"[^>]*>)#\1\n    <link rel=\"stylesheet\" href=\"/theme.css?v=$TAG\">#" $IDX
sudo sed -i -E "s#/theme.css\?v=[^\"]*#/theme.css?v=$TAG#" $IDX
sudo sed -i -E "s#const CACHE_NAME = 'claude-ui-[^']*'#const CACHE_NAME = 'claude-ui-$TAG'#" $SW
grep -o 'src="[^"]*"\|href="/assets/[^"]*"' $IDX; grep CACHE_NAME $SW | head -1
curl -s -o /dev/null -w "served %{http_code} %{size_download}B\n" localhost:3001/assets/$TAG/index-BYQr8OGp.js
cp $CC/final.js $CC/final.prev.js
