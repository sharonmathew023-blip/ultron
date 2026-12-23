#!/usr/bin/env bash
# Dependency-free build using the official Android SDK and Java.
set -euo pipefail
cd "$(dirname "$0")"
SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}"
if [[ -z "$SDK" ]]; then echo 'Set ANDROID_SDK_ROOT to Android SDK with platform 35, build-tools 35.0.0.' >&2; exit 1; fi
TOOLS="${ANDROID_BUILD_TOOLS:-$SDK/build-tools/35.0.0}"
PLATFORM="$SDK/platforms/android-35/android.jar"
for file in "$TOOLS/aapt2" "$TOOLS/d8" "$TOOLS/apksigner" "$TOOLS/zipalign" "$PLATFORM"; do
  [[ -f "$file" ]] || { echo "Missing: $file" >&2; exit 1; }
done
mkdir -p build/generated build/classes build/dex
rm -rf build/generated build/classes build/dex
mkdir -p build/generated build/classes build/dex
"$TOOLS/aapt2" compile --dir src/main/res -o build/resources.zip
"$TOOLS/aapt2" link -I "$PLATFORM" --manifest src/main/AndroidManifest.xml \
    --java build/generated -o build/resources.apk build/resources.zip
mapfile -t SOURCES < <(find src/main/java build/generated -name '*.java' -type f)
if [[ -n "${ULTRON_JAVA_COMPILER_JAR:-}" ]]; then
    java -jar "$ULTRON_JAVA_COMPILER_JAR" -source 8 -target 8 -bootclasspath "$PLATFORM:$TOOLS/core-lambda-stubs.jar" \
      -classpath "$PLATFORM" -d build/classes "${SOURCES[@]}"
else
    javac --release 8 -classpath "$PLATFORM" -d build/classes "${SOURCES[@]}"
fi
mapfile -t CLASSES < <(find build/classes -type f -name '*.class')
"$TOOLS/d8" --lib "$PLATFORM" --min-api 23 --output build/dex "${CLASSES[@]}"
cp build/resources.apk build/unsigned.apk
(cd build/dex && zip -q ../unsigned.apk classes.dex)
"$TOOLS/zipalign" -f 4 build/unsigned.apk build/aligned.apk

# A build-local development signing key is generated if needed. Keep it to update sideloaded builds.
KEYSTORE="${ULTRON_WIDGET_KEYSTORE:-$PWD/build/development.jks}"
if [[ ! -f "$KEYSTORE" ]]; then
    [[ -z "${ULTRON_WIDGET_KEYSTORE:-}" ]] || { echo 'Supplied keystore does not exist.' >&2; exit 1; }
    keytool -genkeypair -keystore "$KEYSTORE" -storepass android -keypass android \
        -alias ultron-widget-development -keyalg RSA -keysize 2048 -validity 10000 \
        -dname 'CN=ULTRON Widget development' >/dev/null
fi
if [[ -n "${ULTRON_WIDGET_KEYSTORE:-}" ]]; then
    "$TOOLS/apksigner" sign --ks "$KEYSTORE" --ks-key-alias "${ULTRON_WIDGET_KEY_ALIAS:?Set signing alias}" \
        --out build/ultron-widget.apk build/aligned.apk
else
    "$TOOLS/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android \
        --ks-key-alias ultron-widget-development --out build/ultron-widget.apk build/aligned.apk
fi
"$TOOLS/apksigner" verify --verbose build/ultron-widget.apk
"$TOOLS/zipalign" -c 4 build/ultron-widget.apk
printf 'APK: %s/build/ultron-widget.apk\n' "$PWD"
