#!/usr/bin/env bash
# Build DeviceChecks.swift into a UI test that xcodebuild can run without an
# Xcode project: Apple's empty test runner app with the test bundle inside.
# Usage: build.sh <output directory>; writes DeviceChecks.xctestrun there.
set -euo pipefail

source_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="$1"
id=org.besedy.device-checks
platform="$(xcrun --sdk iphonesimulator --show-sdk-platform-path)/Developer"
app="$out/DeviceChecks-Runner.app"
bundle="$app/PlugIns/DeviceChecks.xctest"

mkdir -p "$out"
cp -R "$platform/Library/Xcode/Agents/XCTRunner.app" "$app"
mv "$app/XCTRunner" "$app/DeviceChecks-Runner"
plutil -replace CFBundleExecutable -string DeviceChecks-Runner "$app/Info.plist"
plutil -replace CFBundleName -string DeviceChecks-Runner "$app/Info.plist"
plutil -replace CFBundleIdentifier -string "$id.runner" "$app/Info.plist"

mkdir -p "$app/Frameworks" "$bundle"
cp -R "$platform"/Library/Frameworks/{XCTest,XCUIAutomation,Testing,_Testing_*}.framework \
  "$platform"/Library/PrivateFrameworks/XCT*.framework \
  "$platform"/usr/lib/{libXCTestSwiftSupport,lib_TestingInterop}.dylib \
  "$app/Frameworks/"

xcrun --sdk iphonesimulator swiftc "$source_dir/DeviceChecks.swift" -o "$bundle/DeviceChecks" \
  -module-name DeviceChecks -swift-version 5 -target "$(uname -m)-apple-ios17.0-simulator" \
  -emit-library -Xlinker -bundle -Xlinker -rpath -Xlinker @loader_path/../../Frameworks \
  -F "$platform/Library/Frameworks" -I "$platform/usr/lib" -L "$platform/usr/lib" \
  -framework XCTest -framework XCUIAutomation
plutil -create xml1 "$bundle/Info.plist"
plutil -insert CFBundleExecutable -string DeviceChecks "$bundle/Info.plist"
plutil -insert CFBundleIdentifier -string "$id" "$bundle/Info.plist"
plutil -insert CFBundlePackageType -string BNDL "$bundle/Info.plist"
codesign --force --sign - "$bundle"
codesign --force --sign - "$app"

run="$out/DeviceChecks.xctestrun"
plutil -create xml1 "$run"
plutil -insert DeviceChecks -dictionary "$run"
set_key() { plutil -insert "DeviceChecks.$1" "$2" "$3" "$run"; }
set_key TestHostPath -string "__TESTROOT__/DeviceChecks-Runner.app"
set_key TestBundlePath -string "__TESTHOST__/PlugIns/DeviceChecks.xctest"
set_key TestHostBundleIdentifier -string "$id.runner"
# xcodebuild wants an app under test; Safari is opened by the test itself.
set_key UITargetAppPath -string "__TESTROOT__/DeviceChecks-Runner.app"
set_key IsUITestBundle -bool true
set_key IsXCTRunnerHostedTestBundle -bool true
