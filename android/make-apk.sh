#!/bin/bash
# Build the WikiReader Android shell APK without Gradle.
# Requires: Android SDK build-tools 36 + platform android-36 + JDK 17+.
# Input: ../wiki-reader/dist/{wikireader-app,alice-*,lunyu-*,new-yorker-*}.html
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SDK="${ANDROID_SDK_ROOT:-$HOME/android-sdk}"
BT="$SDK/build-tools/36.0.0"
AJAR="$SDK/platforms/android-36/android.jar"
JAVA_BIN="${JAVA_BIN:-/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home/bin}"
SRC="${WIKI_READER_SRC:-$(cd "$HERE/.." && pwd)}"
cd "$HERE"

# 1) web assets (index = single-file converter/reader; plus the pre-built offline books)
rm -rf assets/www && mkdir -p assets/www/samples
cp "$SRC/dist/wikireader-app.html" assets/www/index.html
cp "$SRC/dist/new-yorker-2026-12-21-wikireader-offline.html" assets/www/
cp "$SRC/dist/alice-wikireader-offline.html" assets/www/
cp "$SRC/dist/lunyu-calibre-wikireader.html" assets/www/
cp "$SRC/samples/pg11-images.epub" assets/www/samples/

# 2) resources + manifest
rm -rf build && mkdir -p build/gen build/obj build/dex
"$BT/aapt2" compile --dir res -o build/resources.zip
"$BT/aapt2" link -o build/resources.apk -I "$AJAR" --manifest AndroidManifest.xml \
  --java build/gen -A assets build/resources.zip --min-sdk-version 24 --target-sdk-version 34

# 3) java -> dex
"$JAVA_BIN/javac" --release 8 -classpath "$AJAR" -d build/obj $(find build/gen src -name "*.java") 2>&1 | grep -v -E "^(warning|Note):" || true
"$BT/d8" --release --min-api 24 --lib "$AJAR" --output build/dex $(find build/obj -name "*.class")

# 3b) signing keystore: use keystore/wikireader.keystore if present (same key =
#     in-place upgrade over older installs); otherwise generate a fresh one.
#     Override with KEYSTORE=/path KS_ALIAS=alias KS_PASS=pass KEY_PASS=pass.
KEYSTORE="${KEYSTORE:-keystore/wikireader.keystore}"
KS_ALIAS="${KS_ALIAS:-wikireader}"
KS_PASS="${KS_PASS:-wikireader123}"
KEY_PASS="${KEY_PASS:-wikireader123}"
if [ ! -f "$KEYSTORE" ]; then
  mkdir -p "$(dirname "$KEYSTORE")"
  "$JAVA_BIN/keytool" -genkeypair -keystore "$KEYSTORE" -alias "$KS_ALIAS" \
    -keyalg RSA -keysize 2048 -validity 10000 -storepass "$KS_PASS" -keypass "$KEY_PASS" \
    -dname "CN=WikiReader, OU=WikiReader, O=WikiReader, L=Singapore, S=Singapore, C=SG" >/dev/null 2>&1
  echo "generated $KEYSTORE (demo signing key)"
fi

# 4) add classes.dex, zipalign, sign
cp build/resources.apk build/app-unaligned.apk
( cd build && zip -q -j app-unaligned.apk dex/classes.dex )
"$BT/zipalign" -f -p 4 build/app-unaligned.apk build/app-aligned.apk
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-key-alias "$KS_ALIAS" \
  --ks-pass "pass:$KS_PASS" --key-pass "pass:$KEY_PASS" \
  --out build/WikiReader-1.1.0.apk build/app-aligned.apk 2>/dev/null
"$BT/apksigner" verify --verbose build/WikiReader-1.1.0.apk 2>/dev/null | head -6
ls -la build/WikiReader-1.1.0.apk
