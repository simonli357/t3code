import { PeerRequestError } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse, HttpServerResponse } from "effect/unstable/http";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { PEER_SECRET, PeerLinks, layer } from "./PeerLinks.ts";

// The peer answers with the contract's own 409 encoding.
const peerAnswering = (refusal: PeerRequestError) =>
  layer.pipe(
    Layer.provide(
      Layer.mock(ServerSecretStore)({
        get: (name) =>
          Effect.succeed(
            name === PEER_SECRET
              ? Option.some(
                  new TextEncoder().encode(
                    JSON.stringify({
                      peers: [
                        {
                          environmentId: "env-b",
                          label: "beta",
                          url: "https://b.test",
                          token: "t",
                        },
                      ],
                    }),
                  ),
                )
              : Option.none(),
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(ServerEnvironment)({
        getDescriptor: Effect.succeed({ environmentId: "env-a", label: "alpha" } as never),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          HttpServerResponse.schemaJson(PeerRequestError)(refusal, { status: 409 }).pipe(
            Effect.orDie,
            Effect.map((response) =>
              HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response)),
            ),
          ),
        ),
      ),
    ),
  );

describe("PeerLinks", () => {
  it.effect("keeps a refusal's message, code and deleted thread", () =>
    Effect.gen(function* () {
      const refused = (refusal: PeerRequestError) =>
        PeerLinks.pipe(
          Effect.flatMap((peers) => peers.call("env-b", {})),
          Effect.asVoid,
          Effect.flip,
          Effect.provide(peerAnswering(refusal)),
        );
      // Absent fields arrive as null.
      expect(
        yield* refused(
          new PeerRequestError({ message: "Thread t no longer exists or is archived." }),
        ),
      ).toMatchObject({
        _tag: "PeerRejected",
        message: "beta: Thread t no longer exists or is archived.",
        code: undefined,
        deletedThreadId: undefined,
      });
      expect(
        yield* refused(
          new PeerRequestError({
            message: "The project no longer exists.",
            code: "allocation_start_rejected",
            deletedThreadId: "t",
          }),
        ),
      ).toMatchObject({
        message: "beta: The project no longer exists.",
        code: "allocation_start_rejected",
        deletedThreadId: "t",
      });
    }),
  );
});
