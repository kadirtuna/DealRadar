#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

APP_DIR="DealRadar.app"
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

cat > "$APP_DIR/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>DealRadar</string>
  <key>CFBundleDisplayName</key>
  <string>DealRadar</string>
  <key>CFBundleIdentifier</key>
  <string>com.kadirtuna.dealradar</string>
  <key>CFBundleVersion</key>
  <string>1.0</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleExecutable</key>
  <string>DealRadar</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
EOF

swiftc -O -framework Cocoa -framework WebKit main.swift -o "$APP_DIR/Contents/MacOS/DealRadar"
echo "✅ Derlendi: $(pwd)/$APP_DIR"
