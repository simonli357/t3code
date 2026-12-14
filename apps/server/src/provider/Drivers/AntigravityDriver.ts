import { withAgentDeviceEnvironment } from "../../mcp/McpProviderSession.ts";
import { AntigravitySettings, ProviderDriverKind, ProviderSetupError } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import type { AcpError } from "effect-acp/errors";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  isAntigravityTextGenerationAvailable,
  makeAntigravityTextGeneration,
} from "../../textGeneration/AntigravityTextGeneration.ts";
import { makeAntigravityAuth, type AntigravityAuth } from "../AntigravityAuth.ts";
import { AntigravityInstallation } from "../AntigravityInstallation.ts";
import {
  antigravityAuthConfigIssue,
  antigravityAuthLabel,
  antigravityAuthUsesBrowser,
  buildAntigravityAcpSpawnInput,
  buildAntigravityLoginSpawnInput,
  isAntigravitySignInRequiredError,
  prepareAntigravityProfile,
  readAntigravitySavedSignIn,
  resolveAntigravityInstanceDirectories,
  type AntigravityAuthConfig,
} from "../antigravityAuthSupport.ts";
import {
  makeAntigravityAcpRuntime,
  type AntigravityAcpRuntimeInput,
} from "../acp/AntigravityAcpSupport.ts";
import type { AcpSessionRuntime, AcpSessionRuntimeStartResult } from "../acp/AcpSessionRuntime.ts";
import type { ServerProviderDraft } from "../providerSnapshot.ts";
import {
  removeAntigravityRuntimeTempDirs,
  removeAntigravitySessionFiles,
} from "../acp/AntigravitySessionFiles.ts";
import { ProviderDriverError } from "../Errors.ts";
import { makeAntigravityAdapter } from "../Layers/AntigravityAdapter.ts";
import { makeAntigravityProvider } from "../Layers/AntigravityProvider.ts";
import { ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import * as ModelManifest from "../ModelManifest.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "../ProviderDriver.ts";
import { mergeProviderInstanceEnvironment } from "../ProviderInstanceEnvironment.ts";
import { withInstanceIdentity } from "./instanceIdentity.ts";
import { discoverAntigravitySkills, resolveAntigravityUserHome } from "./AntigravitySkills.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const decodeSettings = Schema.decodeSync(AntigravitySettings);

export type AntigravityDriverEnv =
  | AntigravityInstallation
  | BackgroundPolicy.BackgroundPolicy
  | ChildProcessSpawner.ChildProcessSpawner
  | Crypto.Crypto
  | FileSystem.FileSystem
  | ModelManifest.ModelManifest
  | Path.Path
  | ProviderEventLoggers
  | ServerConfig
  | ServerSettingsService;

/** Each instance owns its Google profile. Executable releases are shared by the environment. */
export const AntigravityDriver: ProviderDriver<AntigravitySettings, AntigravityDriverEnv> = {
  driverKind: DRIVER,
  metadata: { displayName: "Antigravity", supportsMultipleInstances: true },
  configSchema: AntigravitySettings,
  defaultConfig: () => decodeSettings({}),
  create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
    Effect.gen(function* () {
      const crypto = yield* Crypto.Crypto;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const serverConfig = yield* ServerConfig;
      const installation = yield* AntigravityInstallation;
      const loggers = yield* ProviderEventLoggers;
      const modelManifest = yield* ModelManifest.ModelManifest;
      const settings = { ...config, enabled } satisfies AntigravitySettings;
      const auth: AntigravityAuthConfig = {
        authMethod: settings.authMethod,
        apiKey: settings.apiKey,
        gcpProject: settings.gcpProject,
        gcpLocation: settings.gcpLocation,
      };
      const authConfigIssue = antigravityAuthConfigIssue(auth);
      const processEnvironment = mergeProviderInstanceEnvironment(environment);
      const userHome = resolveAntigravityUserHome(yield* HostProcessPlatform, processEnvironment);
      const directories = yield* resolveAntigravityInstanceDirectories(
        serverConfig.stateDir,
        instanceId,
      ).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: "Could not resolve the Antigravity profile directory.",
              cause,
            }),
        ),
      );
      const profileDirectory = directories.profile;
      // No process of this instance exists yet. Runtimes before 1.5 unpacked
      // about 1 GB per launch into these directories, and a killed server
      // left them behind.
      for (const directory of [
        directories.runtimeTemp,
        path.join(profileDirectory, "antigravity-acp", "tmp"),
      ]) {
        yield* removeAntigravityRuntimeTempDirs(directory).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        );
      }
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: DRIVER,
        instanceId,
      });
      const stampIdentity = withInstanceIdentity({
        instanceId,
        driverKind: DRIVER,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      });
      // Google lists the models each account can use and ships new ones before
      // any manifest names them, so only a model the manifest marks legacy folds
      // under the picker's legacy section. Its current-model list is ignored.
      const classifyModels = (draft: ServerProviderDraft) =>
        modelManifest.current.pipe(
          Effect.map(({ currentModels: { [DRIVER]: _listed, ...currentModels }, ...manifest }) =>
            stampIdentity(
              ModelManifest.applyModelManifest(draft, { ...manifest, currentModels }, DRIVER),
            ),
          ),
        );

      const prepareProfile = prepareAntigravityProfile({
        profileDirectory,
        baseEnv: processEnvironment,
        auth,
        userHome,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );

      const makeRuntime = Effect.fn("AntigravityDriver.makeRuntime")(function* (
        input: Omit<AntigravityAcpRuntimeInput, "spawn" | "childProcessSpawner">,
      ): Effect.fn.Return<
        AcpSessionRuntime["Service"],
        AcpError | ProviderSetupError,
        Scope.Scope
      > {
        if (authConfigIssue !== null) {
          return yield* new ProviderSetupError({
            instanceId,
            operation: "configure",
            detail: authConfigIssue,
          });
        }
        const executable = yield* installation
          .acquire(settings.binaryPath, processEnvironment)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSetupError({
                  instanceId,
                  operation: "resolve",
                  detail: cause.detail,
                  cause,
                }),
            ),
          );
        const profile = yield* prepareProfile;
        const runtime = yield* makeAntigravityAcpRuntime({
          ...input,
          authMethod: auth.authMethod,
          childProcessSpawner: spawner,
          spawn: buildAntigravityAcpSpawnInput({
            installation: executable,
            profile,
            cwd: input.cwd,
            baseEnv: {
              ...withAgentDeviceEnvironment(processEnvironment, input),
              ...input.workspaceEnvironment,
            },
            auth,
          }),
        }).pipe(Effect.provideService(Crypto.Crypto, crypto));
        return {
          ...runtime,
          start: () =>
            runtime
              .start()
              .pipe(
                Effect.tapError((cause): Effect.Effect<void> =>
                  isAntigravitySignInRequiredError(cause) ? provider.onAuthRequired : Effect.void,
                ),
              ),
        };
      });

      const makeDisposableRuntime = Effect.fn("AntigravityDriver.makeDisposableRuntime")(
        function* () {
          const cwd = yield* fileSystem
            .makeTempDirectoryScoped({ prefix: "t3-antigravity-setup-" })
            .pipe(
              Effect.mapError(
                () =>
                  new ProviderSetupError({
                    instanceId,
                    operation: "start",
                    detail: "Could not create an Antigravity setup workspace.",
                  }),
              ),
            );
          let sessionId: string | undefined;
          yield* Effect.addFinalizer(() =>
            removeAntigravitySessionFiles({
              profileDirectory,
              sessionId,
              cwd,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            ),
          );
          const runtime = yield* makeRuntime({
            cwd,
            clientInfo: { name: "t3-code-provider-setup", version: "0.0.0" },
            mcpServers: [],
          });
          return {
            ...runtime,
            start: () =>
              runtime.start().pipe(
                Effect.tap((started) =>
                  Effect.sync(() => {
                    sessionId = started.sessionId;
                  }),
                ),
              ),
          };
        },
      );

      const publishCatalog = (
        started: AcpSessionRuntimeStartResult,
        runtime: Pick<AcpSessionRuntime["Service"], "getEvents" | "drainEvents">,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* provider.onSessionStarted(started);
          yield* Stream.runForEach(runtime.getEvents(), (event) => {
            if (event._tag === "EventStreamBarrier") {
              return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
            }
            if (event._tag === "ConfigOptionsUpdated") {
              return provider.onConfigOptionsUpdated(event.configOptions);
            }
            return event._tag === "AvailableCommandsUpdated"
              ? provider.onAvailableCommands(event.availableCommands)
              : Effect.void;
          }).pipe(Effect.forkScoped);
          yield* runtime.drainEvents;
        }).pipe(Effect.scoped);

      // ACP `authenticate` would open a browser on this machine, so Google sign-in runs
      // `acp --login`, which prints a link and stores the sign-in where the ACP process reads it.
      const codeLogin = Effect.fn("AntigravityDriver.codeLogin")(function* (input: {
        readonly onAuthorizationUrl: (url: string) => Effect.Effect<void, AcpError>;
      }) {
        if (!antigravityAuthUsesBrowser(auth.authMethod)) return undefined;
        const failed = (detail: string, cause?: unknown) =>
          new ProviderSetupError({ instanceId, operation: "start", detail, cause });
        if (authConfigIssue !== null) {
          return yield* new ProviderSetupError({
            instanceId,
            operation: "configure",
            detail: authConfigIssue,
          });
        }
        const cwd = yield* fileSystem
          .makeTempDirectoryScoped({ prefix: "t3-antigravity-login-" })
          .pipe(
            Effect.mapError((cause) =>
              failed("Could not create an Antigravity setup workspace.", cause),
            ),
          );
        const executable = yield* installation
          .acquire(settings.binaryPath, processEnvironment)
          .pipe(Effect.mapError((cause) => failed(cause.detail, cause)));
        const profile = yield* prepareProfile;
        const spawn = buildAntigravityLoginSpawnInput({
          installation: executable,
          profile,
          cwd,
          baseEnv: processEnvironment,
          auth,
        });
        const child = yield* spawner
          .spawn(
            ChildProcess.make(spawn.command, [...spawn.args], {
              cwd,
              env: spawn.env,
              extendEnv: false,
              shell: false,
            }),
          )
          .pipe(Effect.mapError((cause) => failed("Could not start Antigravity sign-in.", cause)));
        const code = yield* Deferred.make<string>();
        yield* Stream.fromEffect(Deferred.await(code)).pipe(
          Stream.map((response) => `${response}\n`),
          Stream.encodeText,
          Stream.run(child.stdin),
          Effect.ignore,
          Effect.forkScoped,
        );
        const output = yield* child.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.map((line) => line.trim()),
          Stream.runForEach((line) =>
            line.startsWith("https://accounts.google.com/")
              ? input.onAuthorizationUrl(line)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);
        return {
          submit: (response: string) => Deferred.succeed(code, response).pipe(Effect.asVoid),
          completed: Effect.gen(function* () {
            // Stdout closes when the process exits, or this fails first on an unusable link.
            yield* Fiber.join(output).pipe(
              Effect.mapError((cause) =>
                failed("Antigravity returned an invalid Google sign-in link.", cause),
              ),
            );
            const exitCode = yield* child.exitCode.pipe(
              Effect.mapError((cause) =>
                failed("Antigravity sign-in stopped unexpectedly.", cause),
              ),
            );
            if (Number(exitCode) !== 0) {
              return yield* failed(
                "Antigravity could not finish Google sign-in. Start sign-in again.",
              );
            }
          }),
        };
      });

      const authFlow: AntigravityAuth = yield* makeAntigravityAuth({
        instanceId,
        makeRuntime: makeDisposableRuntime,
        codeLogin,
        onAuthenticated: publishCatalog,
        onSignedOut: Effect.suspend(() => provider.onSignedOut),
        usesBrowser: antigravityAuthUsesBrowser(auth.authMethod),
      });

      // The saved Google sign-in the health check last read; undefined until it reads one.
      const savedSignIn = yield* SubscriptionRef.make<Option.Option<string> | undefined>(undefined);

      // Kick the TTL-gated manifest refresh alongside the health check, as
      // Codex and Claude do. Without it an environment that only runs
      // Antigravity would keep classifying against a stale disk cache.
      // The probe must not spawn: a session start can run MCP servers and
      // hooks, and the health check runs every minute. Resolving the install
      // on disk is enough to report installed and version. The response below
      // is synthetic: only agentInfo.version is read from it. Sessions, manual
      // refreshes and a newly read sign-in (below) still spawn.
      const probe = Effect.gen(function* () {
        yield* modelManifest.refreshInBackground;
        if (authConfigIssue !== null) {
          return yield* new ProviderSetupError({
            instanceId,
            operation: "configure",
            detail: authConfigIssue,
          });
        }
        const executable = yield* installation
          .resolve(settings.binaryPath, processEnvironment)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSetupError({
                  instanceId,
                  operation: "resolve",
                  detail: cause.detail,
                  cause,
                }),
            ),
          );
        if (antigravityAuthUsesBrowser(auth.authMethod)) {
          yield* readAntigravitySavedSignIn(profileDirectory).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.flatMap((signIn) => SubscriptionRef.set(savedSignIn, signIn)),
          );
        }
        return {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: true, embeddedContext: true },
            sessionCapabilities: { list: {}, resume: {} },
          },
          authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
          agentInfo: {
            name: "antigravity-acp",
            title: "Google Antigravity",
            version: executable.version ?? "unknown",
          },
        };
      });

      const provider = yield* makeAntigravityProvider(settings, {
        stampIdentity: classifyModels,
        probe,
        auth: { type: auth.authMethod, label: antigravityAuthLabel(auth.authMethod) },
        supportsTextGeneration: isAntigravityTextGenerationAvailable(profileDirectory).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.orElseSucceed(() => false),
        ),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: "Could not prepare the Antigravity provider status.",
              cause,
            }),
        ),
      );
      const defaultModel = modelManifest.current.pipe(
        Effect.map((manifest) => ModelManifest.manifestDefaultModel(manifest, DRIVER)),
      );
      const adapter = yield* makeAntigravityAdapter(settings, {
        instanceId,
        makeRuntime,
        withProcess: authFlow.withProcess,
        defaultModel,
        onSessionStarted: provider.onSessionStarted,
        onConfigOptionsUpdated: provider.onConfigOptionsUpdated,
        onAvailableCommands: provider.onAvailableCommands,
        onAuthRequired: provider.onAuthRequired,
        ...(loggers.native ? { nativeEventLogger: loggers.native } : {}),
      });
      const textGeneration = yield* makeAntigravityTextGeneration({
        profileDirectory,
        defaultModel,
        withProcess: authFlow.withProcess,
        makeRuntime: (cwd) =>
          makeRuntime({
            cwd,
            clientInfo: { name: "t3-code-text", version: "0.0.0" },
            mcpServers: [],
          }),
      });

      const refreshModels = Effect.fn("AntigravityDriver.refreshModels")(
        function* () {
          const processScope = yield* Scope.make();
          yield* Effect.addFinalizer((exit) => Scope.close(processScope, exit));
          yield* authFlow
            .withProcess(
              Scope.close(processScope, Exit.void),
              Effect.gen(function* () {
                const runtime = yield* makeDisposableRuntime();
                const started = yield* runtime.start();
                yield* publishCatalog(started, runtime);
              }),
            )
            .pipe(Effect.provideService(Scope.Scope, processScope));
        },
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: "90 seconds",
          orElse: () =>
            Effect.fail(
              new ProviderDriverError({
                driver: DRIVER,
                instanceId,
                detail: "Antigravity model refresh timed out. Try again or check Google sign-in.",
              }),
            ),
        }),
        Effect.tapError((cause) =>
          isAntigravitySignInRequiredError(cause) ? provider.onAuthRequired : Effect.void,
        ),
        Effect.mapError((cause) =>
          cause._tag === "ProviderDriverError"
            ? cause
            : new ProviderDriverError({
                driver: DRIVER,
                instanceId,
                detail: isAntigravitySignInRequiredError(cause)
                  ? "Sign in to Antigravity in provider settings before refreshing models."
                  : cause._tag === "ProviderSetupError" &&
                      (cause.operation === "configure" || cause.operation === "start")
                    ? cause.detail
                    : "Could not refresh Antigravity models. The previous model list is unchanged.",
                cause,
              }),
        ),
      );

      // A sign-in carried over from an earlier server, made in a terminal or made
      // here publishes its catalog once, from the first health check that reads
      // it. Without one the account reads as signed out, not as a cached one. A
      // failed refresh keeps the previous list until the sign-in changes, the
      // server restarts or the user refreshes.
      yield* SubscriptionRef.changes(savedSignIn).pipe(
        Stream.filter((signIn): signIn is Option.Option<string> => signIn !== undefined),
        Stream.changes,
        Stream.runForEach((signIn) =>
          Option.isSome(signIn)
            ? refreshModels().pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Antigravity could not publish its model list.", {
                    instanceId,
                    detail: cause.detail,
                  }),
                ),
              )
            : provider.onSignedOut,
        ),
        Effect.forkScoped,
      );

      return {
        instanceId,
        driverKind: DRIVER,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot: provider.snapshot,
        snapshotForCwd: (cwd) =>
          !enabled
            ? provider.snapshot.getSnapshot
            : discoverAntigravitySkills({ cwd, userHome }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.flatMap((skills) => provider.snapshotForCwd(cwd, skills)),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: DRIVER,
                      instanceId,
                      detail: "Could not read Antigravity workspace skills.",
                      cause,
                    }),
                ),
              ),
        adapter,
        textGeneration,
        auth: authFlow.controller,
        refreshModels,
      } satisfies ProviderInstance;
    }),
};
