/**
 * Severity of a load finding. Only errors are produced while loading; the
 * other levels exist so this shape stays compatible with `Finding` in
 * `@cutwright/core` without importing that package (the dependency rule in
 * `plan/architecture.md` section 2 forbids `schema` importing `core`).
 */
export type LoadFindingSeverity = 'error' | 'warning' | 'info';

/**
 * Where a load finding happened: a place in a YAML file, with the key
 * path written in the style of `plan/architecture.md` section 4, for
 * example `cues[3].at.word`.
 */
export interface LoadFindingLocation {
  file?: string;
  /** 1-based line in the file; loader findings always carry one. */
  line: number;
  /** 1-based column in the file; loader findings always carry one. */
  column: number;
  keyPath?: string;
}

/**
 * One problem found while loading a YAML file, shaped exactly like the
 * `Finding` interface in `@cutwright/core` so callers can use it there
 * without any conversion. `location` always carries the line and column
 * when the parser or the CST could supply them.
 */
export interface LoadFinding {
  code: string;
  severity: LoadFindingSeverity;
  message: string;
  hint: string;
  location: LoadFindingLocation;
  data?: Record<string, unknown>;
}

/**
 * Options for {@link loadYaml} and {@link loadYamlWithSchema}.
 */
export interface LoadYamlOptions {
  /** File name recorded in finding locations. */
  file?: string;
  /**
   * Environment used for `${VAR}` expansion. Defaults to `process.env`.
   * Values are read by name only and never copied into a finding.
   */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Key paths at or below which `${VAR}` expansion is allowed. The
   * default is `fixtures` and `paths`, the only places
   * `plan/architecture.md` section 3.1 allows expansion (in
   * `cutwright.workspace.yaml`). Pass an empty list to allow it nowhere.
   */
  envAllowedKeyPaths?: readonly string[];
}

/**
 * One value position in a YAML document, both 1-based. Successful loads
 * record these by key path so callers can lint individual authored
 * values (for example caption override text) at their real file line.
 */
export interface YamlSourceLocation {
  /** 1-based line in the file. */
  line: number;
  /** 1-based column in the file. */
  column: number;
}

/**
 * Result of {@link loadYamlWithSchema}: either the validated, expanded
 * data with the value location of every key path, or every finding
 * that stopped the load, sorted by line, then column, then key path,
 * then code.
 */
export type LoadYamlResult<T> =
  | {
      ok: true;
      data: T;
      findings: LoadFinding[];
      /** Value position per key path, in `cues[3].at.word` style. */
      locations: Readonly<Record<string, YamlSourceLocation>>;
    }
  | { ok: false; findings: LoadFinding[] };

/**
 * Result of {@link loadYaml}: the parsed, expanded document value (or
 * `undefined` when the document has a syntax error) and its findings.
 */
export interface LoadYamlParseResult {
  data: unknown;
  findings: LoadFinding[];
}
