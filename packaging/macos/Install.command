#!/bin/sh
# Double-click to install the MeshCore virtual companion. Terminal opens and asks
# for your password; the settings page opens in your browser when it is done.
cd "$(dirname "$0")" || exit 1
sudo ./install.sh
echo
echo "You can close this window."
