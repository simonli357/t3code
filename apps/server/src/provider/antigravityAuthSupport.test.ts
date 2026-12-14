import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as AcpErrors from "effect-acp/errors";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import {
  ANTIGRAVITY_CODE_REDIRECT_URI,
  ANTIGRAVITY_PERSONAL_AUTH,
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  type AntigravityAuthConfig,
  antigravityAuthConfigIssue,
  antigravityLoginResponse,
  type AntigravityProfile,
  antigravityProfileSettings,
  buildAntigravityAcpSpawnInput,
  buildAntigravityLoginSpawnInput,
  isAntigravitySignInRequiredError,
  parseAntigravityAuthorizationUrl,
  prepareAntigravityProfile,
  resolveAntigravityInstanceDirectories,
} from "./antigravityAuthSupport.ts";

const authorizationUrl =
  "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=test-client" +
  "&code_challenge=test-challenge&code_challenge_method=S256" +
  `&redirect_uri=${encodeURIComponent(ANTIGRAVITY_CODE_REDIRECT_URI)}` +
  "&response_type=code&scope=openid&state=test-opaque-state";
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

describe("Antigravity process environment", () => {
  const profile: AntigravityProfile = {
    platform: "linux",
    geminiHome: "/t3/userdata/providers/antigravity/profile",
    acpDirectory: "/t3/userdata/providers/antigravity/profile/antigravity-acp",
  };

  it("isolates the profile and keeps the CLI headless without changing the base environment", () => {
    const baseEnv = {
      HOME: "/home/developer",
      PATH: "/usr/bin",
      DISPLAY: ":0",
      GEMINI_API_KEY: "do-not-use-api-billing",
      google_api_key: "case-insensitive-api-key",
      GOOGLE_CLOUD_PROJECT: "do-not-use-project",
      GOOGLE_APPLICATION_CREDENTIALS: "/credentials.json",
      GEMINI_HOME: "/shared-gemini-home",
      ANTIGRAVITY_GEMINI_DIR: "/shared-gemini-dir",
      antigravity_app_data_dir: "shared",
      AGY_CLI_DISABLE_AUTO_UPDATE: "0",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
      CUSTOM_SETTING: "keep-this",
    };
    const original = { ...baseEnv };
    const spawn = buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/release/agy" },
      profile,
      cwd: "/project",
      baseEnv,
    });

    expect(baseEnv).toEqual(original);
    expect(spawn).toEqual({
      command: "/release/agy",
      args: ["acp", "--gemini-dir", profile.geminiHome, "--app-data-dir", "antigravity-acp"],
      cwd: "/project",
      extendEnv: false,
      env: {
        HOME: "/home/developer",
        PATH: "/usr/bin",
        DISPLAY: ":0",
        CUSTOM_SETTING: "keep-this",
        SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      },
    });
    expect(
      buildAntigravityAcpSpawnInput({
        installation: { executablePath: "/release/agy" },
        profile,
        cwd: "/project",
        baseEnv: { SSH_CONNECTION: "10.0.0.2 5000 10.0.0.1 22" },
      }).env?.SSH_CONNECTION,
    ).toBe("10.0.0.2 5000 10.0.0.1 22");
  });

  it("signs in through --login without a display, so no browser opens on the server", () => {
    const spawn = buildAntigravityLoginSpawnInput({
      installation: { executablePath: "/release/agy" },
      profile,
      cwd: "/tmp/login",
      baseEnv: { PATH: "/usr/bin", DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" },
    });
    expect(spawn.args).toEqual([
      "acp",
      "--gemini-dir",
      profile.geminiHome,
      "--app-data-dir",
      "antigravity-acp",
      "--login",
    ]);
    expect(spawn.env?.DISPLAY).toBeUndefined();
    expect(spawn.env?.WAYLAND_DISPLAY).toBeUndefined();
    expect(spawn.env?.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
  });

  it("passes only the configured method's credential and keeps the GCP pair out of the environment", () => {
    const baseEnv = { PATH: "/usr/bin", GOOGLE_API_KEY: "ambient-key" };
    const spawnFor = (auth: AntigravityAuthConfig) =>
      buildAntigravityAcpSpawnInput({
        installation: { executablePath: "/release/agy" },
        profile,
        cwd: "/project",
        baseEnv,
        auth,
      }).env ?? {};

    const geminiKey = spawnFor({
      authMethod: "gemini-api-key",
      apiKey: "gemini-secret",
      gcpProject: "proj",
      gcpLocation: "us-central1",
    });
    expect(geminiKey.GEMINI_API_KEY).toBe("gemini-secret");
    expect(geminiKey.GOOGLE_API_KEY).toBeUndefined();
    expect(geminiKey.GOOGLE_CLOUD_PROJECT).toBeUndefined();

    const vertexKey = spawnFor({
      authMethod: "agent-platform",
      apiKey: "vertex-secret",
      gcpProject: "",
      gcpLocation: "",
    });
    expect(vertexKey.GOOGLE_API_KEY).toBe("vertex-secret");
    expect(vertexKey.GEMINI_API_KEY).toBeUndefined();

    const business = spawnFor({
      authMethod: "oauth-business",
      apiKey: "ignored",
      gcpProject: "proj",
      gcpLocation: "us-central1",
    });
    expect(business.GEMINI_API_KEY).toBeUndefined();
    expect(business.GOOGLE_API_KEY).toBeUndefined();
  });

  it("writes the auth method and GCP block into the agent's settings.json", () => {
    expect(
      decodeJson(
        antigravityProfileSettings({
          authMethod: "oauth-business",
          apiKey: "never-written",
          gcpProject: "proj",
          gcpLocation: "us-central1",
        }),
      ),
    ).toEqual({
      auth: { type: "oauth-business" },
      gcp: { project: "proj", location: "us-central1" },
    });
    // The agent's logout reads auth.type to clear only that method's token.
    expect(decodeJson(antigravityProfileSettings(ANTIGRAVITY_PERSONAL_AUTH))).toEqual({
      auth: { type: "oauth-personal" },
    });
  });

  it("names the missing credential for each method", () => {
    expect(antigravityAuthConfigIssue(ANTIGRAVITY_PERSONAL_AUTH)).toBeNull();
    expect(
      antigravityAuthConfigIssue({ ...ANTIGRAVITY_PERSONAL_AUTH, authMethod: "gemini-api-key" }),
    ).toContain("API key");
    expect(
      antigravityAuthConfigIssue({
        ...ANTIGRAVITY_PERSONAL_AUTH,
        authMethod: "oauth-business",
        gcpProject: "proj",
      }),
    ).toContain("location");
    expect(
      antigravityAuthConfigIssue({
        ...ANTIGRAVITY_PERSONAL_AUTH,
        authMethod: "agent-platform",
        gcpProject: "proj",
        gcpLocation: "us-central1",
      }),
    ).toBeNull();
  });

  it("writes the auth method and GCP block into the agent's settings.json", () => {
    expect(
      decodeJson(
        antigravityProfileSettings({
          authMethod: "oauth-business",
          apiKey: "never-written",
          gcpProject: "proj",
          gcpLocation: "us-central1",
        }),
      ),
    ).toEqual({
      auth: { type: "oauth-business" },
      gcp: { project: "proj", location: "us-central1" },
    });
    expect(decodeJson(antigravityProfileSettings(ANTIGRAVITY_PERSONAL_AUTH))).toEqual({
      auth: { type: "oauth-personal" },
    });
  });

  it("names the missing credential for each method", () => {
    expect(antigravityAuthConfigIssue(ANTIGRAVITY_PERSONAL_AUTH)).toBeNull();
    expect(
      antigravityAuthConfigIssue({ ...ANTIGRAVITY_PERSONAL_AUTH, authMethod: "gemini-api-key" }),
    ).toContain("API key");
    expect(
      antigravityAuthConfigIssue({
        ...ANTIGRAVITY_PERSONAL_AUTH,
        authMethod: "oauth-business",
        gcpProject: "proj",
      }),
    ).toContain("location");
    expect(
      antigravityAuthConfigIssue({
        ...ANTIGRAVITY_PERSONAL_AUTH,
        authMethod: "agent-platform",
        gcpProject: "proj",
        gcpLocation: "us-central1",
      }),
    ).toBeNull();
  });

  it.effect("keeps accounts separate even when instance IDs differ only by case", () =>
    Effect.gen(function* () {
      const first = yield* resolveAntigravityInstanceDirectories(
        "/userdata",
        ProviderInstanceId.make("antigravity"),
      );
      const second = yield* resolveAntigravityInstanceDirectories(
        "/userdata",
        ProviderInstanceId.make("Antigravity"),
      );
      // Existing sign-ins live at this path; it must not move.
      expect(first.profile).toBe(
        "/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32",
      );
      expect(first.profile.toLowerCase()).not.toBe(second.profile.toLowerCase());
      expect(first.runtimeTemp.toLowerCase()).not.toBe(second.runtimeTemp.toLowerCase());
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodePath.layerPosix))),
  );
});

describe("Antigravity sign-in link and code", () => {
  it.effect("returns the official Google URL that sends the code to the Antigravity page", () =>
    Effect.gen(function* () {
      expect(yield* parseAntigravityAuthorizationUrl(authorizationUrl)).toEqual({
        authorizationUrl,
        redirectUri: ANTIGRAVITY_CODE_REDIRECT_URI,
        state: "test-opaque-state",
      });
    }),
  );

  it.effect(
    "rejects other origins, paths, redirects and ambiguous state without retaining them",
    () =>
      Effect.gen(function* () {
        const invalidUrls = [
          authorizationUrl.replace("https:", "http:"),
          authorizationUrl.replace("accounts.google.com", "accounts.google.com.example.invalid"),
          authorizationUrl.replace("accounts.google.com", "secret@accounts.google.com"),
          authorizationUrl.replace("/o/oauth2/auth", "/another-path"),
          `${authorizationUrl}#secret-fragment`,
          `${authorizationUrl}&state=another-state`,
          authorizationUrl.replace("test-opaque-state", ""),
          authorizationUrl.replace("antigravity.google", "example.invalid"),
          authorizationUrl.replace("response_type=code", "response_type=token"),
          "not a URL containing secret-code",
        ];
        for (const invalidUrl of invalidUrls) {
          const result = yield* parseAntigravityAuthorizationUrl(invalidUrl).pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          if (Result.isSuccess(result)) continue;
          expect(result.failure._tag).toBe("AcpTransportError");
          expect(encodeUnknownJson(result.failure)).not.toContain("test-opaque-state");
          expect(encodeUnknownJson(result.failure)).not.toContain("secret-code");
        }
      }),
  );

  it("accepts the pasted code, or the Antigravity page URL for this sign-in only", () => {
    const pending = {
      authorizationUrl,
      redirectUri: ANTIGRAVITY_CODE_REDIRECT_URI,
      state: "test-opaque-state",
    };
    expect(antigravityLoginResponse(pending, "  4/0Ab-test_code.x~y  ")).toBe(
      "4/0Ab-test_code.x~y",
    );
    const page = `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=test-opaque-state&code=4%2F0Ab-test`;
    expect(antigravityLoginResponse(pending, page)).toBe(page);
    for (const response of [
      "",
      "code\nsecond line",
      "two words",
      `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=another-state&code=4%2F0Ab-test`,
      `${ANTIGRAVITY_CODE_REDIRECT_URI}?state=test-opaque-state`,
      "https://example.invalid/oauth-callback?state=test-opaque-state&code=4%2F0Ab-test",
    ]) {
      expect(antigravityLoginResponse(pending, response)).toBeUndefined();
    }
  });
});

describe("Antigravity sign-in errors", () => {
  it("recognizes a missing sign-in from session requests, authenticate and the blocked login", () => {
    expect(isAntigravitySignInRequiredError(AcpErrors.AcpRequestError.authRequired())).toBe(true);
    expect(
      isAntigravitySignInRequiredError(
        new AcpErrors.AcpRequestError({
          code: -32603,
          method: "authenticate",
          errorMessage: "No browser is available here. Run `agy acp --login` in a terminal.",
        }),
      ),
    ).toBe(true);
    expect(
      isAntigravitySignInRequiredError(
        new AcpErrors.AcpTransportError({
          detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
          cause: undefined,
        }),
      ),
    ).toBe(true);
  });

  it("does not treat other failures or arbitrary text as missing authentication", () => {
    const otherErrors = [
      new AcpErrors.AcpTransportError({ detail: "The process stopped.", cause: undefined }),
      AcpErrors.AcpRequestError.internalError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE),
      new AcpErrors.AcpRequestError({
        code: -32603,
        method: "session/prompt",
        errorMessage: "Run `agy acp --login`",
      }),
      new Error(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE),
      { detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE },
      ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
      undefined,
    ];
    for (const error of otherErrors) expect(isAntigravitySignInRequiredError(error)).toBe(false);
  });
});

it.layer(NodeServices.layer)("Antigravity profile preparation", (it) => {
  it.effect("creates private profile directories and keeps an existing sign-in", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: path.join(temporaryDirectory, "profile"),
      });

      expect(profile.geminiHome).toBe(path.join(temporaryDirectory, "profile"));
      expect(profile.acpDirectory).toBe(path.join(profile.geminiHome, "antigravity-acp"));
      expect(yield* fs.exists(profile.acpDirectory)).toBe(true);
      if ((yield* HostProcessPlatform) !== "win32") {
        expect((yield* fs.stat(profile.geminiHome)).mode & 0o777).toBe(0o700);
        expect((yield* fs.stat(profile.acpDirectory)).mode & 0o777).toBe(0o700);
      }

      const token = path.join(profile.acpDirectory, "antigravity-oauth-token");
      yield* fs.writeFileString(token, "synthetic-token-fixture");
      yield* prepareAntigravityProfile({ profileDirectory: profile.geminiHome });
      expect(yield* fs.readFileString(token)).toBe("synthetic-token-fixture");
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "links the user's global skill directories into the profile without touching real content",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const configSkills = path.join(userHome, ".gemini", "config", "skills");
        const cliSkills = path.join(userHome, ".gemini", "antigravity-cli", "skills");
        yield* fs.makeDirectory(path.join(configSkills, "review"), { recursive: true });

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        const configLink = path.join(profileDirectory, "config", "skills");
        const cliLink = path.join(profileDirectory, "antigravity-cli", "skills");
        expect(yield* fs.readLink(configLink)).toBe(configSkills);
        expect(yield* fs.readLink(cliLink)).toBe(cliSkills);
        expect(yield* fs.exists(path.join(configLink, "review"))).toBe(true);
        // Only the skill directories are shared; the rest of the profile stays private.
        expect(yield* fs.exists(path.join(profileDirectory, "config", "mcp_config.json"))).toBe(
          false,
        );

        // A stale link is repointed; a real directory the user placed there is kept.
        yield* fs.remove(cliLink);
        yield* fs.symlink(path.join(temporaryDirectory, "elsewhere"), cliLink);
        yield* fs.remove(configLink);
        yield* fs.makeDirectory(path.join(configLink, "own-skill"), { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(cliLink)).toBe(cliSkills);
        expect(yield* fs.exists(path.join(configLink, "own-skill"))).toBe(true);
        expect((yield* fs.stat(configLink)).type).toBe("Directory");
      }),
  );

  it.effect("rewrites the GCP block on every launch and never stores the API key", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: temporaryDirectory,
        auth: {
          authMethod: "agent-platform",
          apiKey: "vertex-secret",
          gcpProject: "proj",
          gcpLocation: "us-central1",
        },
      });
      const settingsPath = path.join(profile.acpDirectory, "settings.json");
      const first = yield* fs.readFileString(settingsPath);
      expect(decodeJson(first)).toEqual({
        auth: { type: "agent-platform" },
        gcp: { project: "proj", location: "us-central1" },
      });
      expect(first).not.toContain("vertex-secret");

      yield* prepareAntigravityProfile({ profileDirectory: temporaryDirectory });
      expect(decodeJson(yield* fs.readFileString(settingsPath))).toEqual({
        auth: { type: "oauth-personal" },
      });
    }),
  );
});
