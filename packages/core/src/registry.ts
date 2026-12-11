import { CutroomError, finding } from './findings.js';
import { GRAPH_PLAN_INVALID_CODE, unknownNodeKindError } from './graph.js';
import type { AnyNodeKind, NodeKind, NodeKindLookup, PortType } from './graph.js';

/**
 * Compares two strings by UTF-16 code unit, the order
 * {@link NodeKindRegistry.list} sorts kind names by.
 *
 * @param first - First string.
 * @param second - Second string.
 * @returns Negative when `first` sorts first, positive when it sorts
 *   last, and zero when they are equal.
 */
function compareStrings(first: string, second: string): number {
  if (first < second) {
    return -1;
  }
  return first > second ? 1 : 0;
}

/**
 * Builds the CR-E4203 error for a kind that cannot be registered: an
 * empty name, an empty version, or a name already registered. A kind
 * registered twice would make plan building depend on registration
 * order, so it is refused instead of silently replaced.
 *
 * @param message - What is wrong with the kind, in plain words.
 * @param hint - The exact fix.
 * @param kindName - Name of the offending kind.
 * @returns The error to throw.
 */
function kindRegistrationError(message: string, hint: string, kindName: string): CutroomError {
  return new CutroomError(
    finding(GRAPH_PLAN_INVALID_CODE, { message, hint, data: { kind: kindName } }),
  );
}

/**
 * The registry of node kinds a plan can be built from (task P1.09):
 * each kind name maps to the one contract that declares its ports,
 * params schema, version and determinism. Registration is explicit
 * and one-shot, so a compiler or test that registers a kind twice
 * fails at startup instead of building plans against a surprise.
 *
 * Kinds are stored with their generics erased ({@link AnyNodeKind}):
 * the graph builder only reads ports, versions and determinism.
 * {@link NodeKindRegistry.register} accepts a fully typed kind and
 * erases it at this boundary.
 */
export class NodeKindRegistry implements NodeKindLookup {
  /** Registered kinds by name, erased at registration. */
  readonly #kindsByName = new Map<string, AnyNodeKind>();

  /**
   * Creates a registry, registering every given kind in order.
   *
   * @param kinds - Kinds to register up front.
   * @throws {CutroomError} CR-E4203 when a kind is malformed or repeats.
   */
  constructor(kinds: Iterable<AnyNodeKind> = []) {
    for (const kind of kinds) {
      this.register(kind);
    }
  }

  /** Number of registered kinds. */
  get size(): number {
    return this.#kindsByName.size;
  }

  /**
   * Registers one kind under its name and returns the registry, so
   * registrations chain.
   *
   * @param kind - The kind contract to register.
   * @returns This registry, for chaining.
   * @throws {CutroomError} CR-E4203 when the kind name or version is
   *   empty, the name is already registered, or one port is declared
   *   in both `inputs` and `optionalInputs`.
   */
  register<P, O extends Record<string, PortType>>(kind: NodeKind<P, O>): this {
    if (kind.kind.trim() === '') {
      throw kindRegistrationError(
        'A node kind has an empty name.',
        'Give every node kind a non-empty name.',
        kind.kind,
      );
    }
    if (kind.version.trim() === '') {
      throw kindRegistrationError(
        `Node kind "${kind.kind}" has an empty version.`,
        'Give every node kind a non-empty version.',
        kind.kind,
      );
    }
    // A port declared both required and optional would hash twice in
    // explainPlan's cache key but once in the executor's, so the two
    // would disagree about what is cached. Refusing the overlap at
    // registration keeps every lookup (registry or custom) honest.
    const optionalPorts = Object.keys(kind.optionalInputs ?? {});
    const overlappingPort = optionalPorts.find((portName) => portName in kind.inputs);
    if (overlappingPort !== undefined) {
      throw kindRegistrationError(
        `Node kind "${kind.kind}" declares input port "${overlappingPort}" as both required and optional.`,
        `Declare "${overlappingPort}" in inputs or in optionalInputs of kind "${kind.kind}", not both.`,
        kind.kind,
      );
    }
    if (this.#kindsByName.has(kind.kind)) {
      throw kindRegistrationError(
        `Node kind "${kind.kind}" is already registered.`,
        'Register each kind once; remove the duplicate registration.',
        kind.kind,
      );
    }
    this.#kindsByName.set(kind.kind, kind);
    return this;
  }

  /**
   * Returns the kind registered under a name, when there is one.
   *
   * @param kindName - Kind name to look up.
   * @returns The erased kind, or undefined when unregistered.
   */
  get(kindName: string): AnyNodeKind | undefined {
    return this.#kindsByName.get(kindName);
  }

  /**
   * Returns the kind registered under a name, or throws the shared
   * CR-E4401 unknown-kind error naming the closest registered kind.
   *
   * @param kindName - Kind name to look up.
   * @returns The erased kind.
   * @throws {CutroomError} CR-E4401 when the name is not registered.
   */
  require(kindName: string): AnyNodeKind {
    const kind = this.#kindsByName.get(kindName);
    if (kind === undefined) {
      throw unknownNodeKindError(kindName, [...this.#kindsByName.keys()]);
    }
    return kind;
  }

  /**
   * Tests whether a kind name is registered.
   *
   * @param kindName - Kind name to test.
   * @returns True when the kind is registered.
   */
  has(kindName: string): boolean {
    return this.#kindsByName.has(kindName);
  }

  /**
   * Lists every registered kind sorted by name, so callers iterating a
   * registry get the same order on every machine.
   *
   * @returns A new sorted array of the registered kinds.
   */
  list(): readonly AnyNodeKind[] {
    return [...this.#kindsByName.values()].sort((firstKind, secondKind) =>
      compareStrings(firstKind.kind, secondKind.kind),
    );
  }
}
