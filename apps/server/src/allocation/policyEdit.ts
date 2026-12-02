import {
  AllocationError,
  allocationFableMode,
  allocationPreferenceKey,
  DEFAULT_CLOSE_MARGIN_POINTS,
  DEFAULT_CREDITS_PER_DOLLAR,
  DEFAULT_LONG_WAIT_HOURS,
  modelFallback,
  modelLadder,
  type AllocationLearned,
  type AllocationPolicy,
  type AllocationPolicyEdit,
  type AllocationPolicyView,
  type AllocationSnapshot,
  type ModelRoutingPolicy,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { accountGoal } from "./decision.ts";
import { placementValues } from "./placement.ts";
import { span } from "./runway.ts";

const invalid = (detail: string) => new AllocationError({ code: "invalid", detail });

/**
 * One entry per account identity, however many computers and aliases reach it. An account with
 * no known login is one identity per driver and label, holding each computer's key.
 */
function identities(snapshot: AllocationSnapshot) {
  const byKey = new Map<
    string,
    {
      keys: Set<string>;
      driver: AllocationPolicyView["accounts"][number]["driver"];
      labels: Set<string>;
      instanceIds: Set<AllocationPolicyView["accounts"][number]["instanceIds"][number]>;
    }
  >();
  for (const account of snapshot.inventories.flatMap((i) => i.accounts)) {
    const key =
      account.accountKey === null
        ? JSON.stringify([account.driver, "label", account.label])
        : allocationPreferenceKey(account);
    const identity = byKey.get(key) ?? {
      keys: new Set<string>(),
      driver: account.driver,
      labels: new Set(),
      instanceIds: new Set(),
    };
    identity.keys.add(allocationPreferenceKey(account));
    identity.labels.add(account.label);
    identity.instanceIds.add(account.instanceId);
    byKey.set(key, identity);
  }
  return [...byKey.values()].map((identity) => ({
    ...identity,
    label: [...identity.labels].sort().join(" / "),
  }));
}

/** An account's entry on each computer reads back as one. */
const once = <T>(entries: readonly T[]) => [
  ...new Map(entries.map((entry) => [JSON.stringify(entry), entry])).values(),
];
const profile = ({ model, effort }: { model: string; effort: string }) => `${model} / ${effort}`;

/** Both policies with every account named by its label. */
export function allocationPolicyView(
  snapshot: AllocationSnapshot,
  model: ModelRoutingPolicy,
  options?: {
    readonly showTable?: AllocationPolicyEdit["showTable"];
    readonly warnings?: readonly string[];
    readonly learned?: AllocationLearned | undefined;
  },
): AllocationPolicyView {
  const { policy } = snapshot;
  const known = identities(snapshot);
  const label = (key: string) => known.find((i) => i.keys.has(key))?.label ?? key;
  const fallback = modelFallback(model);
  return {
    version: policy.version,
    modelVersion: model.version,
    accountOrder: once((policy.accountOrder ?? []).map(label)),
    closeMarginPoints: policy.closeMarginPoints ?? DEFAULT_CLOSE_MARGIN_POINTS,
    longWaitHours: policy.longWaitHours ?? DEFAULT_LONG_WAIT_HOURS,
    ...placementValues(policy),
    creditsPerDollar: policy.creditsPerDollar ?? DEFAULT_CREDITS_PER_DOLLAR,
    caps: once(
      (policy.accountCaps ?? []).map(({ key, ...cap }) => ({ account: label(key), ...cap })),
    ),
    goals: once(
      snapshot.inventories
        .flatMap((i) => i.accounts)
        .flatMap((account) => {
          const goal = accountGoal(policy, account);
          return goal
            ? [
                {
                  account: label(allocationPreferenceKey(account)),
                  percentPerDay: goal.percentPerDay,
                  from: goal.from,
                },
              ]
            : [];
        }),
    ),
    fableGoals: once(
      (policy.fableGoals ?? []).map(({ key, percentPerDay }) => ({
        account: label(key),
        percentPerDay,
      })),
    ),
    fableWorkers: policy.fableWorkers !== false,
    fableInStep: policy.fableInStep === true,
    workersOffAccounts: once((policy.workersOffAccounts ?? []).map(label)),
    fableAccounts: policy.fableAccounts
      ? once(policy.fableAccounts.map(label))
      : once(
          snapshot.inventories
            .flatMap((i) => i.accounts)
            .filter((account) => allocationFableMode(policy, account))
            .map((account) => label(allocationPreferenceKey(account))),
        ),
    ...(options?.learned ? { learned: learnedLines(options.learned) } : {}),
    ladder: modelLadder(model).map(profile),
    fallback: fallback
      ? `${profile(fallback)} when the wanted rung is below ${profile(fallback.below)}`
      : null,
    ...(options?.showTable
      ? { table: model[options.showTable].cells.map((row) => row.map(profile)) }
      : {}),
    accounts: known.map(({ label, driver, instanceIds }) => ({
      label,
      driver,
      instanceIds: [...instanceIds],
    })),
    warnings: [...(options?.warnings ?? [])],
  };
}

const money = (dollars: number) =>
  dollars >= 100 ? `$${Math.round(dollars).toLocaleString("en-US")}` : `$${dollars.toFixed(2)}`;
/** The learned numbers, one line each, as agents and the settings page read them. */
export function learnedLines(learned: AllocationLearned) {
  const source = (entry: {
    source: string;
    basis?: string | undefined;
    measuredShare?: number | undefined;
  }) =>
    entry.source !== "measured"
      ? `estimated from ${entry.basis ?? "plan size"}`
      : entry.measuredShare !== undefined
        ? `thin: ${entry.basis}`
        : "measured";
  return {
    at: learned.learnedAt,
    costs: learned.costs.map(
      (c) =>
        `${c.model} / ${c.effort ?? "default"} ${c.kind}: ${money(c.dollarsPerHour)} an hour at ${Math.round(c.contextTokens / 1000)}k context${
          c.perHundredK > 0 ? `, ${money(c.perHundredK)} more per 100k` : ""
        }; ${c.samples} turns over ${span(c.hours)}, ${source(c)}`,
    ),
    limits: learned.limits.map(
      (l) =>
        `${l.label} ${l.windowLabel}: holds about ${money(100 / l.percentPerDollar)} of use; outside use ${l.backgroundPercentPerHour.toFixed(2)}% an hour; ${l.samples} reading pairs, ${source(l)}`,
    ),
  };
}

/**
 * The allocation policy after `edit`. A label or instance ID names its shared login; when the
 * login is unknown, every account carrying that name.
 */
export const editAllocationPolicy = Effect.fn("editAllocationPolicy")(function* (
  snapshot: AllocationSnapshot,
  edit: AllocationPolicyEdit,
) {
  const known = identities(snapshot);
  const resolve = Effect.fn(function* (account: string) {
    const name = account.toLowerCase();
    const matches = known.filter(
      (i) =>
        i.keys.has(account) ||
        [...i.labels, ...i.instanceIds].some((value) => value.toLowerCase() === name),
    );
    if (matches.length) return matches.flatMap((i) => [...i.keys]);
    return yield* invalid(
      `No account matches "${account}". Use a label or instance ID of: ${known.map((i) => `${i.label} (${[...i.instanceIds].join(", ")})`).join("; ")}.`,
    );
  });
  const { policy } = snapshot;
  let caps = policy.accountCaps ?? [];
  for (const account of edit.clearCaps ?? []) {
    const keys = new Set(yield* resolve(account));
    caps = caps.filter((cap) => !keys.has(cap.key));
  }
  for (const { account, ...cap } of edit.setCaps ?? []) {
    const keys = yield* resolve(account);
    caps = [...caps.filter((c) => !keys.includes(c.key)), ...keys.map((key) => ({ key, ...cap }))];
  }
  let goals = policy.accountGoals ?? [];
  for (const account of edit.clearGoals ?? []) {
    const keys = new Set(yield* resolve(account));
    goals = goals.filter((goal) => !keys.has(goal.key));
  }
  for (const { account, percentPerDay } of edit.setGoals ?? []) {
    const keys = yield* resolve(account);
    goals = [
      ...goals.filter((g) => !keys.includes(g.key)),
      ...keys.map((key) => ({ key, percentPerDay })),
    ];
  }
  // Only Claude runs Fable: a label shared with a Codex login names the Claude one.
  const claudeKeys = Effect.fn(function* (account: string) {
    const named = yield* resolve(account);
    const claude = known.filter(
      (i) => i.driver === "claudeAgent" && named.some((key) => i.keys.has(key)),
    );
    if (!claude.length)
      return yield* invalid(`${account} is not a Claude account; only Claude runs Fable.`);
    return claude.flatMap((i) => [...i.keys]);
  });
  let fableGoals = policy.fableGoals ?? [];
  for (const account of edit.clearFableGoals ?? []) {
    const keys = new Set(yield* resolve(account));
    fableGoals = fableGoals.filter((goal) => !keys.has(goal.key));
  }
  for (const { account, percentPerDay } of edit.setFableGoals ?? []) {
    const keys = yield* claudeKeys(account);
    fableGoals = [
      ...fableGoals.filter((g) => !keys.includes(g.key)),
      ...keys.map((key) => ({ key, percentPerDay })),
    ];
  }
  let accountOrder = policy.accountOrder;
  if (edit.accountOrder) {
    const keys: string[] = [];
    for (const account of edit.accountOrder) keys.push(...(yield* resolve(account)));
    accountOrder = [...new Set(keys)];
  }
  let fableAccounts = policy.fableAccounts;
  if (edit.fableAccounts) {
    const keys: string[] = [];
    for (const account of edit.fableAccounts) keys.push(...(yield* claudeKeys(account)));
    fableAccounts = [...new Set(keys)];
  }
  let workersOffAccounts = policy.workersOffAccounts;
  if (edit.workersOffAccounts) {
    const keys: string[] = [];
    for (const account of edit.workersOffAccounts) keys.push(...(yield* resolve(account)));
    workersOffAccounts = [...new Set(keys)];
  }
  return {
    ...policy,
    accountCaps: caps,
    ...(policy.accountGoals || edit.setGoals || edit.clearGoals ? { accountGoals: goals } : {}),
    ...(policy.fableGoals || edit.setFableGoals || edit.clearFableGoals ? { fableGoals } : {}),
    ...(edit.fableWorkers === undefined ? {} : { fableWorkers: edit.fableWorkers }),
    ...(edit.fableInStep === undefined ? {} : { fableInStep: edit.fableInStep }),
    ...(fableAccounts ? { fableAccounts } : {}),
    ...(workersOffAccounts ? { workersOffAccounts } : {}),
    ...(accountOrder ? { accountOrder } : {}),
    ...(edit.closeMarginPoints === undefined ? {} : { closeMarginPoints: edit.closeMarginPoints }),
    ...(edit.longWaitHours === undefined ? {} : { longWaitHours: edit.longWaitHours }),
    ...(edit.workerMemoryGiB === undefined ? {} : { workerMemoryGiB: edit.workerMemoryGiB }),
    ...(edit.minFreeMemoryGiB === undefined ? {} : { minFreeMemoryGiB: edit.minFreeMemoryGiB }),
    ...(edit.startSettleMinutes === undefined
      ? {}
      : { startSettleMinutes: edit.startSettleMinutes }),
    ...(edit.sessionReserveGiB === undefined ? {} : { sessionReserveGiB: edit.sessionReserveGiB }),
    ...(edit.memoryKillHoldMinutes === undefined
      ? {}
      : { memoryKillHoldMinutes: edit.memoryKillHoldMinutes }),
    ...(edit.creditsPerDollar === undefined ? {} : { creditsPerDollar: edit.creditsPerDollar }),
  } satisfies AllocationPolicy;
});

/**
 * Fable mode and Fable workers never contradict: turning an account's Fable mode on turns Fable
 * workers on, and turning Fable workers off turns every account's Fable mode off; a save that
 * does both keeps Fable mode. A list of accounts replaces the single switch stored before Fable
 * mode was per account. Every save of the policy, from an agent's edit or a settings page,
 * passes through here.
 */
export function withFableSwitches(
  stored: AllocationPolicy,
  next: AllocationPolicy,
): AllocationPolicy {
  const { fableOnly: _everyAccount, ...listed } = next;
  const policy = next.fableAccounts ? listed : next;
  const on = next.fableAccounts ? next.fableAccounts.length > 0 : next.fableOnly === true;
  if (!on || next.fableWorkers !== false) return policy;
  const wasOn = (key: string) => stored.fableAccounts?.includes(key) ?? stored.fableOnly === true;
  const turnedOn = next.fableAccounts
    ? next.fableAccounts.some((key) => !wasOn(key))
    : stored.fableAccounts !== undefined || stored.fableOnly !== true;
  return turnedOn ? { ...policy, fableWorkers: true } : { ...listed, fableAccounts: [] };
}

/** The model policy after `edit`; a cell's model joins its table's model list. */
export function editModelPolicy(
  policy: ModelRoutingPolicy,
  edit: AllocationPolicyEdit,
): ModelRoutingPolicy {
  const tables = { claudeAgent: policy.claudeAgent, codex: policy.codex };
  for (const cell of edit.setCells ?? []) {
    const name = cell.table ?? "claudeAgent";
    const table = tables[name];
    const within = (score: number, from: number, to: number | undefined) =>
      score >= Math.min(from, to ?? from) && score <= Math.max(from, to ?? from);
    tables[name] = {
      allowedModels: table.allowedModels.includes(cell.model)
        ? table.allowedModels
        : [...table.allowedModels, cell.model],
      cells: table.cells.map((row, difficulty) =>
        row.map((old, stakes) =>
          within(difficulty, cell.difficulty, cell.difficultyTo) &&
          within(stakes, cell.stakes, cell.stakesTo)
            ? { model: cell.model, effort: cell.effort }
            : old,
        ),
      ),
    };
  }
  return {
    ...policy,
    ...tables,
    ...(edit.ladder === undefined ? {} : { ladder: edit.ladder }),
    ...(edit.fallback === undefined ? {} : { fallback: edit.fallback }),
  };
}
