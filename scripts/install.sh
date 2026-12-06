#!/bin/sh
# Build rotide, install it to /Applications, and link the `rotide` command into ~/.local/bin.
set -e
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
npx tauri build
app="src-tauri/target/release/bundle/macos/rotide.app"
osascript -e 'quit app "rotide"' 2>/dev/null || true
rm -rf /Applications/rotide.app
cp -R "$app" /Applications/
# Make Finder's "Open With" menu pick up the new build right away.
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f /Applications/rotide.app
# Finder Quick Action: right-click → "rotide로 열기", or ⌥⌘R on a selection.
mkdir -p "$HOME/Library/Services"
rm -rf "$HOME/Library/Services/Open in rotide.workflow"
cp -R "finder/Open in rotide.workflow" "$HOME/Library/Services/"
/System/Library/CoreServices/pbs -update
mkdir -p "$HOME/.local/bin"
ln -sf "$PWD/bin/rotide" "$HOME/.local/bin/rotide"
echo "installed: /Applications/rotide.app, ~/.local/bin/rotide, Finder Quick Action (⌥⌘R)"
