import {
  type CustomModelSetting,
  MODEL_SLUG_ALIASES_BY_PROVIDER,
  ModelCapabilities,
  type ModelSelection,
  type ServerProvider,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const DEFAULT_PROVIDER_DRIVER_KIND = ProviderDriverKind.make("codex");

export const isFable = (model: string) => /fable/i.test(model);

// Claude Pro lists Fable in SDK initialization, but reports no Fable window and rejected all 12 observed starts.
export function claudePlanExcludesFable(
  account:
    | { driver: string; plan?: string | null | undefined }
    | Pick<ServerProvider, "auth" | "driver">
    | undefined,
) {
  if (account?.driver !== "claudeAgent") return false;
  const plan = "auth" in account ? (account.auth.tier ?? account.auth.label) : account.plan;
  return plan === "Pro" || plan === "Claude Pro Subscription";
}

/** The custom build permits DeepSeek V4.1 Flash only, across its harnesses. */
export function isDeepseekModel(driver: string, instanceId: string, model?: string): boolean {
  return (
    driver === "deepseekHarness" ||
    instanceId.startsWith("deepseek") ||
    /(^|\/)deepseek(?:[-/]|$)/i.test(model ?? "")
  );
}

export function isAllowedDeepseekModel(
  driver: string,
  instanceId: string,
  model?: string,
): boolean {
  if (!isDeepseekModel(driver, instanceId, model)) return true;
  const slug = model?.split("/").at(-1);
  return (
    slug === undefined ||
    slug === "deepseek-flash" ||
    slug === "deepseek-v4-flash" ||
    (driver === "deepseekHarness" && slug === "deepseek-harness-default")
  );
}

export const deepseekReasoningOptionId = (driver: string) =>
  driver === "deepseekHarness"
    ? "reasoning_effort"
    : driver === "opencode"
      ? "variant"
      : "reasoningEffort";

/** Pin omitted or previously saved reasoning settings when starting the next turn. */
export function pinDeepseekModelSelection(
  driver: string,
  instanceId: ProviderInstanceId,
  selection: ModelSelection | undefined,
): ModelSelection | undefined {
  if (!isDeepseekModel(driver, instanceId, selection?.model)) return selection;
  const model = selection?.model?.replace(/deepseek-v4-flash$/, "deepseek-flash");
  return {
    instanceId,
    model: !model || model === "deepseek-harness-default" ? "deepseek-flash" : model,
    options: [
      ...(selection?.options ?? []).filter(
        (option) =>
          !["reasoningEffort", "reasoning_effort", "thought_level", "effort", "variant"].includes(
            option.id,
          ),
      ),
      { id: deepseekReasoningOptionId(driver), value: "max" },
    ],
  };
}

export interface SelectableModelOption {
  slug: string;
  name: string;
  aliases?: ReadonlyArray<string> | undefined;
}

export function createModelCapabilities(input: {
  optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
}): ModelCapabilities {
  return {
    optionDescriptors: input.optionDescriptors.map(cloneDescriptor),
  };
}

function getRawSelectionValueById(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  const selection = selections?.find((candidate) => candidate.id === id);
  return selection?.value;
}

function getProviderOptionSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  return getRawSelectionValueById(selections, id);
}

export function getProviderOptionStringSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "string" ? value : undefined;
}

export function getProviderOptionBooleanSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): boolean | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "boolean" ? value : undefined;
}

export function getModelSelectionStringOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): string | undefined {
  return getProviderOptionStringSelectionValue(modelSelection?.options, id);
}

export function getModelSelectionBooleanOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): boolean | undefined {
  return getProviderOptionBooleanSelectionValue(modelSelection?.options, id);
}

function resolveDescriptorChoiceValue(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
  raw: string | null | undefined,
): string | undefined {
  const trimmed = trimOrNull(raw);
  if (!trimmed) {
    return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.length === 0) {
    return trimmed;
  }
  if (
    descriptor.promptInjectedValues?.includes(trimmed) &&
    descriptor.options.some((option) => option.id === trimmed)
  ) {
    return descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.some((option) => option.id === trimmed)) {
    return trimmed;
  }
  return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
}

function cloneDescriptor(descriptor: ProviderOptionDescriptor): ProviderOptionDescriptor {
  return descriptor.type === "select"
    ? {
        ...descriptor,
        options: [...descriptor.options],
        ...(descriptor.promptInjectedValues
          ? { promptInjectedValues: [...descriptor.promptInjectedValues] }
          : {}),
      }
    : { ...descriptor };
}

function cloneSelection(selection: ProviderOptionSelection): ProviderOptionSelection {
  return { ...selection };
}

function withDescriptorCurrentValue(
  descriptor: ProviderOptionDescriptor,
  rawCurrentValue: string | boolean | undefined,
): ProviderOptionDescriptor {
  if (descriptor.type === "boolean") {
    if (typeof rawCurrentValue === "boolean") {
      return {
        ...descriptor,
        currentValue: rawCurrentValue,
      };
    }
    return descriptor;
  }
  const currentValue =
    typeof rawCurrentValue === "string"
      ? resolveDescriptorChoiceValue(descriptor, rawCurrentValue)
      : resolveDescriptorChoiceValue(descriptor, descriptor.currentValue);
  if (!currentValue) {
    const { currentValue: _unusedCurrentValue, ...rest } = descriptor;
    return rest;
  }
  return {
    ...descriptor,
    currentValue,
  };
}

export function getProviderOptionDescriptors(input: {
  caps: ModelCapabilities;
  selections?: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): ReadonlyArray<ProviderOptionDescriptor> {
  const { caps, selections } = input;
  const baseDescriptors = (caps.optionDescriptors ?? []).map(cloneDescriptor);

  return baseDescriptors.map((descriptor) =>
    withDescriptorCurrentValue(
      descriptor,
      getRawSelectionValueById(selections, descriptor.id) ?? descriptor.currentValue,
    ),
  );
}

export function getProviderOptionCurrentValue(
  descriptor: ProviderOptionDescriptor | null | undefined,
): string | boolean | undefined {
  if (!descriptor) {
    return undefined;
  }
  if (descriptor.type === "boolean") {
    return descriptor.currentValue;
  }
  if (descriptor.currentValue) {
    return descriptor.currentValue;
  }
  return descriptor.options.find((option) => option.isDefault)?.id;
}

export function getProviderOptionCurrentLabel(
  descriptor: ProviderOptionDescriptor | null | undefined,
): string | undefined {
  if (!descriptor) {
    return undefined;
  }
  if (descriptor.type === "boolean") {
    return typeof descriptor.currentValue === "boolean"
      ? descriptor.currentValue
        ? "On"
        : "Off"
      : undefined;
  }
  const currentValue = getProviderOptionCurrentValue(descriptor);
  if (typeof currentValue !== "string") {
    return undefined;
  }
  return descriptor.options.find((option) => option.id === currentValue)?.label;
}

export function buildProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!descriptors || descriptors.length === 0) {
    return undefined;
  }

  const nextSelections: Array<ProviderOptionSelection> = [];

  for (const descriptor of descriptors) {
    const value = getProviderOptionCurrentValue(descriptor);
    if (typeof value === "string" || typeof value === "boolean") {
      nextSelections.push({ id: descriptor.id, value });
    }
  }

  return nextSelections.length > 0 ? nextSelections : undefined;
}

export function buildExplicitProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!selections || selections.length === 0) {
    return undefined;
  }
  const explicitIds = new Set(selections.map((selection) => selection.id));
  const normalized = buildProviderOptionSelectionsFromDescriptors(descriptors)?.filter(
    (selection) => explicitIds.has(selection.id),
  );
  return normalized && normalized.length > 0 ? normalized : undefined;
}

export function isClaudeUltrathinkPrompt(text: string | null | undefined): boolean {
  return typeof text === "string" && /\bultrathink\b/i.test(text);
}

/** Compare Codex model families without changing provider-owned dispatch identifiers. */
export function codexModelFamily(slug: string): string {
  return slug.startsWith("openai.gpt-") ? slug.slice("openai.".length) : slug;
}

/** Every generation of Codex's Astra model: "gpt-6-astra", "gpt-6.2-astra". */
export function isCodexAstraModel(slug: string): boolean {
  return /^gpt-\d+(\.\d+)?-astra$/.test(codexModelFamily(slug));
}

/** "claude-fable-5-2" is version 5.2 of "claude-fable"; "gpt-6.2-sol" is version 6.2 of "gpt-sol". */
function splitModelVersion(slug: string) {
  const parts = codexModelFamily(slug).split("-");
  const isVersion = (part: string) => /^\d+(\.\d+)*$/.test(part);
  return {
    family: parts.filter((part) => !isVersion(part)).join("-"),
    version: parts.filter(isVersion).flatMap((part) => part.split(".").map(Number)),
  };
}

function compareModelVersions(left: ReadonlyArray<number>, right: ReadonlyArray<number>): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Drivers whose accounts offer only the newest model of each family. */
const offersNewestModelsOnly = (driver: string) => driver === "claudeAgent" || driver === "codex";

/**
 * Keep the newest built-in model of each family, so an older version cannot be chosen anywhere.
 * What remains is current by definition, whatever the manifest last said. Custom models are the
 * user's own and stay.
 */
export function keepNewestModels<
  T extends {
    readonly slug: string;
    readonly isCustom: boolean;
    readonly isDefault?: boolean | undefined;
    readonly isLegacy?: boolean | undefined;
  },
>(driver: string, models: ReadonlyArray<T>): ReadonlyArray<T> {
  if (!offersNewestModelsOnly(driver)) return models;
  const newest = new Map<string, ReadonlyArray<number>>();
  const defaultFamilies = new Set<string>();
  for (const model of models) {
    if (model.isCustom) continue;
    const { family, version } = splitModelVersion(model.slug);
    if (model.isDefault) defaultFamilies.add(family);
    const known = newest.get(family);
    if (!known || compareModelVersions(version, known) > 0) newest.set(family, version);
  }
  const kept = models.flatMap((model) => {
    if (model.isCustom) return [model];
    const { family, version } = splitModelVersion(model.slug);
    if (compareModelVersions(version, newest.get(family) ?? []) < 0) return [];
    const { isLegacy: _isLegacy, ...current } = model;
    // The default moves with its family when the default itself was an older version.
    return [(defaultFamilies.has(family) ? { ...current, isDefault: true } : current) as T];
  });
  return kept.length === models.length && !models.some((model) => !model.isCustom && model.isLegacy)
    ? models
    : kept;
}

/**
 * The model an account offers in place of `slug`: itself when listed, otherwise the listed
 * version of the same family, so a selection made before a newer version replaced it moves to
 * that version instead of to an unrelated default.
 */
export function resolveNewestModel(
  driver: string,
  slug: string,
  models: ReadonlyArray<{ readonly slug: string }>,
): string | null {
  if (models.some((model) => model.slug === slug)) return slug;
  if (!offersNewestModelsOnly(driver)) return null;
  const { family, version } = splitModelVersion(slug);
  if (version.length === 0) return null;
  return models.find((model) => splitModelVersion(model.slug).family === family)?.slug ?? null;
}

/**
 * The newest version of `slug`'s family among `models`, never an older one: what accounts that
 * offer only the newest model of each family run in place of `slug`. Unchanged when none of
 * `models` is a newer version.
 */
export function newestModelVersion(
  driver: string,
  slug: string,
  models: ReadonlyArray<{ readonly slug: string }>,
): string {
  if (!offersNewestModelsOnly(driver)) return slug;
  const { family, version } = splitModelVersion(slug);
  if (version.length === 0) return slug;
  let newest = { slug, version };
  for (const model of models) {
    const candidate = splitModelVersion(model.slug);
    if (candidate.family === family && compareModelVersions(candidate.version, newest.version) > 0)
      newest = { slug: model.slug, version: candidate.version };
  }
  return newest.slug;
}

export function normalizeModelSlug(
  model: string | null | undefined,
  provider: ProviderDriverKind = DEFAULT_PROVIDER_DRIVER_KIND,
): string | null {
  const trimmed = normalizeCustomModelSlug(model);
  if (!trimmed) {
    return null;
  }

  const aliases = MODEL_SLUG_ALIASES_BY_PROVIDER[provider] ?? {};
  const aliased = Object.prototype.hasOwnProperty.call(aliases, trimmed)
    ? aliases[trimmed]
    : undefined;
  return typeof aliased === "string" ? aliased : trimmed;
}

/** Custom model identifiers are provider-owned, so only trim them; never expand aliases. */
export function normalizeCustomModelSlug(model: string | null | undefined): string | null {
  if (typeof model !== "string") {
    return null;
  }

  return model.trim() || null;
}

/** A custom model setting with its optional fields resolved. */
export interface CustomModelDefinition {
  readonly slug: string;
  readonly name: string;
  readonly capabilities: ModelCapabilities | null;
}

const decodeCustomModelCapabilities = Schema.decodeUnknownOption(ModelCapabilities);

/**
 * Read a `customModels` setting into resolved definitions. Accepts the typed
 * union as well as the opaque `providerInstances[id].config` blob clients see,
 * so it tolerates bare slugs, malformed rows, and unparseable capabilities
 * (dropped rather than failing the whole list). Slugs are trimmed and
 * deduplicated, first occurrence wins; `name` falls back to the slug.
 */
export function readCustomModelEntries(value: unknown): CustomModelDefinition[] {
  if (!Array.isArray(value)) return [];
  const entries: CustomModelDefinition[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const record =
      typeof raw === "string"
        ? { slug: raw }
        : raw !== null && typeof raw === "object"
          ? (raw as { slug?: unknown; name?: unknown; capabilities?: unknown })
          : null;
    if (!record) continue;
    const slug = normalizeCustomModelSlug(typeof record.slug === "string" ? record.slug : null);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const name =
      (typeof record.name === "string" ? normalizeCustomModelSlug(record.name) : null) ?? slug;
    const capabilities =
      record.capabilities === undefined || record.capabilities === null
        ? null
        : Option.getOrNull(decodeCustomModelCapabilities(record.capabilities));
    entries.push({
      slug,
      name,
      capabilities: capabilities
        ? createModelCapabilities({ optionDescriptors: capabilities.optionDescriptors ?? [] })
        : null,
    });
  }
  return entries;
}

/**
 * Write a definition back to the compact stored shape: a bare slug when it
 * carries nothing custom, otherwise an entry with only the set fields.
 */
export function toCustomModelSetting(entry: CustomModelDefinition): CustomModelSetting {
  const descriptors = entry.capabilities?.optionDescriptors ?? [];
  const name = entry.name !== entry.slug ? entry.name : undefined;
  if (!name && descriptors.length === 0) return entry.slug;
  return {
    slug: entry.slug,
    ...(name ? { name } : {}),
    ...(descriptors.length > 0
      ? { capabilities: createModelCapabilities({ optionDescriptors: descriptors }) }
      : {}),
  };
}

export function resolveSelectableModel(
  provider: ProviderDriverKind,
  value: string | null | undefined,
  options: ReadonlyArray<SelectableModelOption>,
): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const direct = options.find((option) => option.slug === trimmed);
  if (direct) {
    return direct.slug;
  }

  const byName = options.find((option) => option.name.toLowerCase() === trimmed.toLowerCase());
  if (byName) {
    return byName.slug;
  }

  const byAlias = options.find((option) =>
    option.aliases?.some((alias) => alias.toLowerCase() === trimmed.toLowerCase()),
  );
  if (byAlias) {
    return byAlias.slug;
  }

  const normalized = normalizeModelSlug(trimmed, provider);
  if (!normalized) {
    return null;
  }

  return resolveNewestModel(provider, normalized, options);
}

/**
 * Find a catalog model by exact slug, or by the short name of a provider-qualified
 * slug ("deepseek-flash" for "deepseek-official/deepseek-flash") when only one matches.
 */
export function findCatalogModel<T extends { readonly slug: string }>(
  models: ReadonlyArray<T>,
  requested: string,
): T | undefined {
  const exact = models.find((model) => model.slug === requested);
  if (exact) return exact;
  const matches = models.filter((model) => model.slug.endsWith(`/${requested}`));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Trim a string, returning null for empty/missing values. */
function trimOrNull<T extends string>(value: T | null | undefined): T | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim() as T;
  return trimmed || null;
}

function cloneSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
): Array<ProviderOptionSelection> {
  return selections.map(cloneSelection);
}

export function createModelSelection(
  instanceId: ProviderInstanceId,
  model: string,
  options?: ReadonlyArray<ProviderOptionSelection> | null,
): ModelSelection {
  const selections = options ? cloneSelections(options) : [];
  const base: ModelSelection = {
    instanceId,
    model,
  };
  return selections.length > 0 ? { ...base, options: selections } : base;
}

/**
 * Returns the effort value if it is a prompt-injected value according to
 * any select descriptor in the given capabilities, or null otherwise.
 *
 * Unlike a single `find`, this checks every descriptor so that the
 * correct descriptor's `promptInjectedValues` list is consulted even when
 * multiple select descriptors exist.
 */
export function resolvePromptInjectedEffort(
  caps: ModelCapabilities,
  rawEffort: string | null | undefined,
): string | null {
  const trimmed = trimOrNull(rawEffort);
  if (!trimmed) return null;
  const descriptors = getProviderOptionDescriptors({ caps });
  for (const descriptor of descriptors) {
    if (descriptor.type === "select" && descriptor.promptInjectedValues?.includes(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

export function applyClaudePromptEffortPrefix(
  text: string,
  effort: string | null | undefined,
): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return trimmed;
  }
  // Prefixing a slash command turns it into plain prose, so Claude never
  // runs it. Command names come from arbitrary file names ("/deploy.prod",
  // "/plugin:skill"), so accept any first token without a second slash;
  // absolute paths like "/home/theo/app.ts" keep the prefix.
  if (effort !== "ultrathink" || /^\/[^\s/]+(?:\s|$)/u.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("Ultrathink:")) {
    return trimmed;
  }
  return `Ultrathink:\n${trimmed}`;
}
