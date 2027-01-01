#!/usr/bin/env bash
set -euo pipefail
umask 077

# Consume the optional secret before running any child processes.
signing_key=${APK_SIGNING_KEY_PEM:-}
unset APK_SIGNING_KEY_PEM
apk_tool=${APK:-apk}
version=$(<VERSION)
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
cd "${1:-dist}"
package="luci-app-netdiag-$version-r1.apk"
pubkey="netdiag-$version.pem"
sha256sum -c SHA256SUMS

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
private_key="$work/private.pem"
if [[ -n $signing_key ]]; then
  printf '%s\n' "$signing_key" > "$private_key"
  key_kind='project signing key'
else
  openssl genpkey -quiet -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$private_key"
  key_kind='one-time release signing key'
fi
unset signing_key

if ! openssl rsa -in "$private_key" -check -passin pass: -noout >/dev/null 2>&1; then
  echo 'APK_SIGNING_KEY_PEM must contain an unencrypted RSA private key in PEM format.' >&2
  exit 1
fi
mkdir "$work/trusted" "$work/untrusted"
openssl pkey -in "$private_key" -passin pass: -pubout -out "$work/trusted/$pubkey"
key_bits=$(openssl rsa -pubin -in "$work/trusted/$pubkey" -text -noout |
  sed -n 's/^Public-Key: (\([0-9][0-9]*\) bit)$/\1/p')
if [[ ! $key_bits =~ ^[0-9]+$ ]] || (( key_bits < 2048 )); then
  echo 'APK signing requires an RSA key of at least 2048 bits.' >&2
  exit 1
fi

cp "$package" "$work/$package"
"$apk_tool" --allow-untrusted adbsign --compression deflate --reset-signatures \
  --sign-key "$private_key" "$work/$package"
rm -f "$private_key"
"$apk_tool" --keys-dir "$work/trusted" verify "$work/$package"
if "$apk_tool" --keys-dir "$work/untrusted" verify "$work/$package" >/dev/null 2>&1; then
  echo 'APK verification unexpectedly succeeded without the release key.' >&2
  exit 1
fi
fingerprint=$(openssl pkey -pubin -in "$work/trusted/$pubkey" -outform DER | sha256sum)
install -m 0644 "$work/$package" "$package"
install -m 0644 "$work/trusted/$pubkey" "$pubkey"
sha256sum "$package" "$pubkey" > SHA256SUMS
sha256sum -c SHA256SUMS

if [[ -n ${GITHUB_OUTPUT:-} ]]; then
  {
    printf 'fingerprint=%s\n' "${fingerprint%% *}"
    printf 'key_kind=%s\n' "$key_kind"
  } >> "$GITHUB_OUTPUT"
fi
