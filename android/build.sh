#!/usr/bin/env bash
set -euo pipefail
test_aar=""
if [[ $# -eq 2 && "$1" == test ]]; then
    test_aar="$2"
    [[ "$test_aar" = /* ]] || test_aar="$PWD/$test_aar"
    [[ -f "$test_aar" ]] || { echo "AAR not found: $test_aar" >&2; exit 1; }
elif [[ $# -gt 1 ]]; then
    echo "Usage: $0 [aar|jar|test [path/to/sdk.aar]]" >&2
    exit 2
fi
cd "$(dirname "$0")"

sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
platform="$sdk/platforms/android-${COMPILE_SDK:-35}/android.jar"
out="$PWD/build"
mode="${1:-aar}"

case "$mode" in
    aar|jar|test) ;;
    *) echo "Usage: $0 [aar|jar|test [path/to/sdk.aar]]" >&2; exit 2 ;;
esac

if [[ -n "${KOTLIN_HOME:-}" ]]; then
    kotlin_root="$KOTLIN_HOME"
elif command -v kotlinc >/dev/null 2>&1; then
    kotlin_root="$(cd "$(dirname "$(realpath "$(command -v kotlinc)")")/.." && pwd)"
elif [[ -d "/Applications/Android Studio.app/Contents/plugins/Kotlin/kotlinc" ]]; then
    kotlin_root="/Applications/Android Studio.app/Contents/plugins/Kotlin/kotlinc"
else
    echo "Install the Kotlin compiler or set KOTLIN_HOME to its installation." >&2
    exit 1
fi

mkdir -p "$out"
stage=$(mktemp -d "$out/stage.XXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/classes" "$stage/aar/jni/arm64-v8a" "$stage/aar/jni/armeabi-v7a" "$stage/aar/jni/x86_64"

proto_is_stale() {
    local artifact="$1"
    [[ ! -f "$artifact" ]] && return 0
    local src_file
    for src_file in ../../proto/Cargo.toml ../../proto/Cargo.lock ../../proto/scripts/android.cmake ../../proto/scripts/portable-paths.sh ../../proto/build.sh; do
        [[ -f "$src_file" && "$src_file" -nt "$artifact" ]] && return 0
    done
    while IFS= read -r -d '' src_file; do
        [[ "$src_file" -nt "$artifact" ]] && return 0
    done < <(find ../../proto/src -type f -name '*.rs' -print0)
    return 1
}

# The public source mirror carries only the three release JNI binaries.
# A monorepo build always checks the Rust sources and can regenerate them.
native_root="../../proto/dist/android"
standalone=0
if [[ -f jni/SHA256SUMS ]]; then
    [[ -f ../../proto/Cargo.toml ]] && { echo "Refusing bundled JNI in the monorepo" >&2; exit 1; }
    standalone=1
    native_root="$PWD/jni"
    if [[ "$mode" == test ]]; then
        echo "Native host tests require the monorepo. Use ./build.sh aar in the public mirror." >&2
        exit 2
    fi
    (cd jni && shasum -a 256 -c SHA256SUMS)
fi

need_proto=0
host_lib=""
if [[ "$mode" == "test" ]]; then
    if [[ "$(uname -s)" == "Darwin" ]]; then
        host_lib="../../proto/dist/host/libnearcord_proto.dylib"
    else
        host_lib="../../proto/dist/host/libnearcord_proto.so"
    fi
    proto_is_stale "$host_lib" && need_proto=1
elif [[ "$mode" == "aar" && "$standalone" == 0 ]]; then
    for abi in arm64-v8a armeabi-v7a x86_64; do
        proto_is_stale "../../proto/dist/android/$abi/libnearcord_proto.so" && need_proto=1
    done
fi
if [[ "$need_proto" -eq 1 ]]; then
    echo "Building missing or stale native crypto libraries in proto/..."
    if [[ "$mode" == "aar" ]]; then
        REQUIRE_ANDROID_NDK=1 bash "../../proto/build.sh" --require-android
    else
        bash "../../proto/build.sh"
    fi
fi
if [[ "$mode" == "test" ]]; then
    if proto_is_stale "$host_lib"; then
        echo "Error: host JNI library $host_lib is missing or still stale after proto build." >&2
        exit 1
    fi
elif [[ "$mode" == "aar" && "$standalone" == 0 ]]; then
    for abi in arm64-v8a armeabi-v7a x86_64; do
        so="../../proto/dist/android/$abi/libnearcord_proto.so"
        if proto_is_stale "$so"; then
            echo "Error: Android JNI library $so is missing or stale; Android NDK is required to rebuild before packaging AAR." >&2
            exit 1
        fi
    done
fi

if [[ "$standalone" == 0 && -f "../../proto/bindings/kotlin/com/nearcord/proto/NearcordProto.kt" ]]; then
    if ! cmp -s "../../proto/bindings/kotlin/com/nearcord/proto/NearcordProto.kt" "src/com/nearcord/proto/NearcordProto.kt"; then
        cp "../../proto/bindings/kotlin/com/nearcord/proto/NearcordProto.kt" "src/com/nearcord/proto/NearcordProto.kt"
    fi
fi

if [[ -n "$test_aar" ]]; then
    unzip -p "$test_aar" classes.jar > "$stage/sdk.jar"
    sdk_classes="$stage/sdk.jar"
else
    sdk_classes="$stage/classes"
    bash "$kotlin_root/bin/kotlinc" src -jvm-target 1.8 -Xjvm-default=all \
        -classpath "$platform" -d "$sdk_classes"
fi

if [[ "$mode" == "test" ]]; then
    bash test/native.sh "$stage" "$platform" "$kotlin_root" "$sdk_classes"
    exit 0
fi

jar cf "$out/nearcord-sdk.jar" -C "$stage/classes" .
if [[ "$mode" == "jar" ]]; then
    echo "Built Android SDK JAR: $out/nearcord-sdk.jar"
    exit 0
fi

mkdir -p "$stage/aar/assets/nearcord"
cp NOTICE.txt "$stage/aar/assets/nearcord/"
cp AndroidManifest.xml "$stage/aar/AndroidManifest.xml"
cp "$out/nearcord-sdk.jar" "$stage/aar/classes.jar"
: > "$stage/aar/R.txt"
for abi in arm64-v8a armeabi-v7a x86_64; do
    cp "$native_root/$abi/libnearcord_proto.so" "$stage/aar/jni/$abi/libnearcord_proto.so"
done
rm -f "$out/nearcord-sdk.aar"
(cd "$stage/aar" && zip -qr "$out/nearcord-sdk.aar" AndroidManifest.xml classes.jar R.txt jni assets)
echo "Built Android SDK AAR: $out/nearcord-sdk.aar"
