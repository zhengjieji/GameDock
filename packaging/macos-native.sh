#!/bin/bash
# Explicitly invoked by a release tester on a native Mac. Compatible with Bash 3.2.
set -euo pipefail
umask 077

usage() {
    cat <<'USAGE'
Run from a trusted PokerLab source checkout on the target Mac.
  bash packaging/macos-native.sh verify ARCHIVE.tar.gz TRUSTED_SHA256
  bash packaging/macos-native.sh build
  bash packaging/macos-native.sh build --sign DEVELOPER_ID_CERT_SHA1
  bash packaging/macos-native.sh build --sign DEVELOPER_ID_CERT_SHA1 --notarize KEYCHAIN_PROFILE

verify runs a trusted package. build compiles offline and tests a fresh package.
Only --sign opens a signing identity and requests an Apple timestamp.
Only --notarize uploads the signed disk image to Apple. No passwords accepted.
USAGE
}

fail() {
    printf 'ERROR  %s\n' "$*" >&2
    exit 1
}

mode=${1:-}
identity=
profile=
expected=
case "$mode" in
    -h|--help) usage; exit 0 ;;
    verify)
        [[ $# == 3 && -f "$2" && "$3" =~ ^[[:xdigit:]]{64}$ ]] || { usage >&2; exit 64; }
        input="$2"
        case "$input" in /*) ;; *) input="$PWD/$input" ;; esac
        expected="$3"
        ;;
    build)
        if [[ $# != 1 ]]; then
            [[ ( $# == 3 || $# == 5 ) && "$2" == --sign && "$3" =~ ^[[:xdigit:]]{40}$ ]] ||
                { usage >&2; exit 64; }
            identity=$(printf '%s' "$3" | tr 'a-f' 'A-F')
            if [[ $# == 5 ]]; then
                [[ "$4" == --notarize && -n "$5" && "$5" != -* ]] || { usage >&2; exit 64; }
                profile="$5"
            fi
        fi
        ;;
    *) usage >&2; exit 64 ;;
esac

[[ $(uname -s) == Darwin ]] || fail 'Native macOS is required.'
[[ $(/usr/sbin/sysctl -n sysctl.proc_translated 2>/dev/null || echo 0) != 1 ]] ||
    fail 'Open a native terminal outside Rosetta.'
case "$(uname -m)" in
    arm64) target=aarch64-apple-darwin; arch=arm64 ;;
    x86_64) target=x86_64-apple-darwin; arch=x64 ;;
    *) fail 'Unsupported architecture.' ;;
esac

root=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$root"
unset POKERLAB_URL POKERLAB_BIN POKERLAB_ACCOUNTS POKERLAB_STATE POKERLAB_STATE_KEY_FILE
unset POKERLAB_CACHE POKERLAB_KEY POKERLAB_KEY_FILE POKERLAB_SESSION POKERLAB_DATA
unset POKERLAB_GATEWAY_USER POKERLAB_GATEWAY_PASSWORD POKERLAB_GATEWAY_PASSWORD_FILE
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy PYTHONOPTIMIZE
export NO_PROXY='localhost,127.0.0.1,::1' PYTHONDONTWRITEBYTECODE=1 CARGO_NET_OFFLINE=true
python3 - <<'PY'
import sys
from importlib.metadata import version
if sys.version_info < (3, 11) or version('websockets') != '15.0.1':
    raise SystemExit('Use Python 3.11+ and websockets==15.0.1 in the active environment.')
PY

if [[ -n "$identity" ]]; then
    /usr/bin/security find-identity -v -p codesigning |
        awk -v fp="$identity" '$2 == fp && /"Developer ID Application: / {found=1} END {exit !found}' ||
        fail 'The selected Developer ID Application identity is unavailable.'
    if [[ -n "$profile" ]]; then
        xcrun --find notarytool >/dev/null
        xcrun --find stapler >/dev/null
    fi
fi

mkdir -p "$root/dist"
out=$(mktemp -d "$root/dist/macOS-$arch.XXXXXXXX")
printf 'Output directory  %s\n' "$out"
exec > >(tee "$out/acceptance.log") 2>&1
date -u '+%Y-%m-%dT%H:%M:%SZ'
sw_vers
printf 'Mode  %s\nTarget  %s\n' "$mode" "$target"
python3 --version
name=$(python3 -c 'import sys; sys.path.insert(0,"packaging"); import release; print(f"PokerLab-v{release.VERSION}-{release.PLATFORMS[sys.argv[1]]}")' "$target")
archive="$out/$name.tar.gz"
if [[ "$mode" == build ]]; then
    [[ $(rustc -vV | awk '/^host:/ {print $2}') == "$target" ]] || fail 'Use the native Rust toolchain.'
    rustc -vV
    cargo --version
    export CARGO_TARGET_DIR="$root/target"
    cargo test --workspace --release --locked --offline --target "$target"
    cargo build -p pokerlab --release --locked --offline --target "$target"
    native="$root/target/$target/release/pokerlab"
    library="$root/target/preflop-library"
    if [[ ! -f "$library/library.json" ]]; then
        python3 scripts/build_preflop_library.py --tier standard --verify --binary "$native" --output "$out/positions.json"
        "$native" --build-preflop-library "$out/positions.json" --preflop-library "$library"
    fi
    "$native" --verify-preflop-library "$library"
    # Reuse release tooling with a private destination. Never replace a published archive.
    python3 - "$target" "$out" <<'PY'
import sys
from pathlib import Path
sys.path.insert(0, "packaging")
import release
release.DIST = Path(sys.argv[2])
import verify
release.package(sys.argv[1])
print(verify.verify(sys.argv[1]))
PY
else
    cp "$input" "$archive"
fi

# Verify the exact bytes that will be extracted, including a user-supplied digest
# for an external build. Keep extraction separate from source and prior builds.
python3 - "$archive" "$name" "$target" "$expected" <<'PY'
import hashlib
from pathlib import Path, PurePosixPath
import sys
import tarfile
sys.path.insert(0, "packaging")
from verify import check, check_macho
archive, name, target, expected = sys.argv[1:]
with open(archive, "rb") as f:
    digest = hashlib.file_digest(f, "sha256").hexdigest()
check(not expected or digest == expected.lower(), "Archive SHA-256 does not match")
print("Archive SHA-256", digest)
with tarfile.open(archive, "r:gz") as tar:
    seen = set()
    for member in tar:
        path = PurePosixPath(member.name)
        check((member.isfile() or member.isdir()) and path.parts and path.parts[0] == name
              and ".." not in path.parts and path.as_posix().casefold() not in seen
              and ":" not in member.name and "\\" not in member.name, member.name)
        seen.add(path.as_posix().casefold())
    binary = tar.getmember(name + "/pokerlab")
    check(binary.isfile() and binary.mode == 0o755, "Executable permissions")
    check_macho(tar.extractfile(binary).read(), target.startswith("aarch64"))
    for local, packaged in (("LICENSE", "LICENSE"), ("apps/arena-server/openapi.json", "docs/openapi.json")):
        check(Path(local).read_bytes() == tar.extractfile(name + "/" + packaged).read(), packaged)
    check(target in tar.extractfile(name + "/notices/INDEX.txt").readline().decode(), "Target metadata")
PY
mkdir "$out/unpacked"
tar -xzf "$archive" -C "$out/unpacked"
package="$out/unpacked/$name"
export POKERLAB_BIN="$package/pokerlab"
[[ -x "$POKERLAB_BIN" ]] || fail 'The extracted binary is not executable.'
file "$POKERLAB_BIN"
otool -L "$POKERLAB_BIN"
shasum -a 256 "$POKERLAB_BIN"
"$POKERLAB_BIN" --verify-preflop-library "$package/preflop-library"
for suite in contracts rooms acceptance decisions cache checkpoints security; do
    python3 "tests/$suite.py" -v
done
python3 sdk/test_sdk.py -v
printf 'PASS  Native package (%s)\n' "$target"
if [[ -z "$identity" ]]; then
    exit 0
fi

# Only the explicitly signed copy enters the image. Keep local logs, credentials,
# test workspaces, development files and the unsigned tarball out of that image.
payload="$out/image"
mkdir "$payload"
cp "$package/pokerlab" "$package/LICENSE" "$package/"*.md "$payload/"
cp -R "$package/notices" "$package/preflop-library" "$package/docs" "$package/sdk" "$package/deploy" "$payload/"
# The enclosing work directory stays private. The mounted image must allow
# other users to read the notices and run the command-line program.
chmod -R a+rX "$payload"
export POKERLAB_BIN="$payload/pokerlab"
codesign --force --timestamp --options runtime --identifier org.pokerlab.cli \
    --sign "$identity" "$POKERLAB_BIN"
codesign --verify --strict --verbose=2 "$POKERLAB_BIN"
"$POKERLAB_BIN" --verify-preflop-library "$payload/preflop-library"
python3 tests/rooms.py -v
python3 tests/decisions.py -v
image="$out/$name.dmg"
hdiutil create -quiet -format UDZO -volname PokerLab -srcfolder "$payload" "$image"
codesign --timestamp --identifier org.pokerlab.distribution --sign "$identity" "$image"
codesign --verify --strict --verbose=2 "$image"
if [[ -n "$profile" ]]; then
    xcrun notarytool submit "$image" --keychain-profile "$profile" --wait \
        --output-format json > "$out/notary.json"
    python3 - "$out/notary.json" <<'PY'
import json
from pathlib import Path
import sys
response = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
print("Notary submission", response.get("id"), response.get("status"))
if response.get("status") != "Accepted":
    raise SystemExit("Notarization did not succeed. See notary.json.")
PY
    xcrun stapler staple "$image"
    xcrun stapler validate "$image"
    spctl --assess --type open --context context:primary-signature --verbose=2 "$image"
fi

hdiutil verify "$image"
codesign --verify --strict --verbose=2 "$image"
mount="$out/mounted"
mkdir "$mount"
hdiutil attach -quiet -nobrowse -readonly -mountpoint "$mount" "$image"
trap 'hdiutil detach -quiet "$mount"' EXIT
cmp "$POKERLAB_BIN" "$mount/pokerlab"
codesign --verify --strict --verbose=2 "$mount/pokerlab"
POKERLAB_BIN="$mount/pokerlab" python3 tests/rooms.py -v
hdiutil detach -quiet "$mount"
trap - EXIT
shasum -a 256 "$image"
if [[ -n "$profile" ]]; then
    printf 'PASS  Signed and notarized DMG\n'
else
    printf 'PASS  Signed DMG without notarization\n'
fi
