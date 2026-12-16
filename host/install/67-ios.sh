#!/bin/bash
# The host's part of the iOS Simulator: /dev/udmabuf for agents under Sysbox, and NVIDIA's CDI spec when there is a GPU.
# Apple's software and the big downloads need a person: `agentctl ios install`.
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
[ -n "${AGENTLAB_IOS:-}" ] || { ok "iOS off"; exit 0; }
rule=/etc/udev/rules.d/99-agentlab-udmabuf.rules
if [ "${AGENTLAB_ISOLATION}" = sysbox ] && [ -e /dev/udmabuf ] && [ ! -f "${rule}" ]; then
  echo 'KERNEL=="udmabuf", MODE="0666", OPTIONS+="static_node=udmabuf"' > "${rule}"
  udevadm control --reload-rules && udevadm trigger --name-match=udmabuf
  changed "/dev/udmabuf usable by every agent"
fi
if have lspci && lspci -d 10de: 2>/dev/null | grep -qiE 'vga|3d|display'; then
  if have nvidia-ctk; then
    mkdir -p /etc/cdi
    nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml >/dev/null 2>&1 ||
      { echo "NOTE: nvidia-ctk cdi generate failed: is the NVIDIA driver loaded? Agents use the CPU or another GPU meanwhile"; exit 0; }
    changed "NVIDIA CDI spec in /etc/cdi/nvidia.yaml"
  else
    echo "NOTE: NVIDIA GPU without nvidia-ctk: install nvidia-container-toolkit (Arch: pacman -S nvidia-container-toolkit; Debian/Ubuntu: NVIDIA's apt repo, https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html), then run agentctl install --only ios. Until then agents use the CPU or another GPU"
  fi
fi
ok "iOS host ready"
