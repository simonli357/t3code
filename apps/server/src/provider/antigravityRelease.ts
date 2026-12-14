const ANTIGRAVITY_RELEASE_VERSION = "1.5.29";
const BASE = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${ANTIGRAVITY_RELEASE_VERSION}-4984632496750592`;

/** The oldest Antigravity CLI whose `acp` T3 drives. Older executables are refused. */
export const ANTIGRAVITY_MINIMUM_VERSION = "1.5.1";

export interface AntigravityReleaseAsset {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly archiveBytes: number;
  /** A gzipped tar holding only the executable, or the executable itself. */
  readonly format: "tar.gz" | "executable";
  readonly executable: {
    readonly name: string;
    readonly bytes: number;
  };
}

// Google's Antigravity CLI, which serves ACP through `antigravity acp`. URLs and hashes come
// from the official registry; sizes were measured on 2026-12-14.
// https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json
const releaseAssets = new Map<string, AntigravityReleaseAsset>([
  [
    "darwin-arm64",
    {
      version: ANTIGRAVITY_RELEASE_VERSION,
      url: `${BASE}/darwin-arm/cli_mac_arm64.tar.gz`,
      sha256: "66fd36a9d337ab7328d1c5fc617724c2bc1e4cd42918c4cb59dcaa8e4c26e664",
      archiveBytes: 97_139_070,
      format: "tar.gz",
      executable: { name: "antigravity", bytes: 275_538_896 },
    },
  ],
  [
    "darwin-x64",
    {
      version: ANTIGRAVITY_RELEASE_VERSION,
      url: `${BASE}/darwin-x64/cli_mac_x64.tar.gz`,
      sha256: "3a7daf4897fca675e52cba96a81a94feb8f62d78812b22c27d80621f3acecf5d",
      archiveBytes: 103_991_761,
      format: "tar.gz",
      executable: { name: "antigravity", bytes: 288_820_160 },
    },
  ],
  [
    "linux-x64",
    {
      version: ANTIGRAVITY_RELEASE_VERSION,
      url: `${BASE}/linux-x64/cli_linux_x64.tar.gz`,
      sha256: "617ab53be8c77ad6c496ca9d3d108f569612b82785d639c69c45b0075b263555",
      archiveBytes: 117_410_993,
      format: "tar.gz",
      executable: { name: "antigravity", bytes: 338_625_512 },
    },
  ],
  [
    "linux-arm64",
    {
      version: ANTIGRAVITY_RELEASE_VERSION,
      url: `${BASE}/linux-arm/cli_linux_arm64.tar.gz`,
      sha256: "b9669b72775e0fe604ae71389b2b4fd34bf4a0dc8ed4edae7806349a677a6a20",
      archiveBytes: 107_400_959,
      format: "tar.gz",
      executable: { name: "antigravity", bytes: 318_395_368 },
    },
  ],
  [
    "win32-x64",
    {
      version: ANTIGRAVITY_RELEASE_VERSION,
      url: `${BASE}/windows-x64/cli_windows_x64.exe`,
      sha256: "1e6bc614f11310a6c6e9c6d643d3309f071d7d9f099e7e24c9007f0fea59e88c",
      archiveBytes: 297_797_400,
      format: "executable",
      executable: { name: "agy.exe", bytes: 297_797_400 },
    },
  ],
  [
    "win32-arm64",
    {
      version: ANTIGRAVITY_RELEASE_VERSION,
      url: `${BASE}/windows-arm/cli_windows_arm64.exe`,
      sha256: "be5ea15ffb58c82f7f59ee028b0d59bde28e9ef18287671c6325810d4573fb59",
      archiveBytes: 279_774_016,
      format: "executable",
      executable: { name: "agy.exe", bytes: 279_774_016 },
    },
  ],
]);

export function resolveAntigravityReleaseAsset(
  platform: NodeJS.Platform,
  arch: string,
): AntigravityReleaseAsset | null {
  return releaseAssets.get(`${platform}-${arch}`) ?? null;
}
